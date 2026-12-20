import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { businessKnowledgeBases, businessKnowledgeGaps } from '../../db/schema.js';
import {
  validateBusinessKnowledge,
  type BusinessKnowledgeStatus,
} from './business-knowledge.js';

const KNOWLEDGE_BASE_ID = 'default';

export type BusinessKnowledgeGap = {
  id: string;
  question: string;
  occurrences: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
};

export type BusinessKnowledgeServiceContract = Pick<
  BusinessKnowledgeService,
  'getContent' | 'saveContent' | 'recordGap' | 'listOpenGaps' | 'saveFactForGap'
>;

function sanitizeGapQuestion(question: string) {
  return question
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, '[phone]')
    .replace(/\b(?:KES|KSh|USD|EUR|GBP)\s*[\d,.]+|\b(?:KSh|KES)\s*[\d,.]+/gi, '[amount]')
    .replace(/\b\d{7,}\b/g, '[number]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 2000);
}

function normalizeQuestion(question: string) {
  return question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 512);
}

export class BusinessKnowledgeService {
  async getContent() {
    const [knowledgeBase] = await db.select({ content: businessKnowledgeBases.content })
      .from(businessKnowledgeBases)
      .where(eq(businessKnowledgeBases.id, KNOWLEDGE_BASE_ID))
      .limit(1);
    return knowledgeBase?.content ?? '';
  }

  async saveContent(content: string) {
    validateBusinessKnowledge(content);
    await db.insert(businessKnowledgeBases)
      .values({ id: KNOWLEDGE_BASE_ID, content, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: businessKnowledgeBases.id,
        set: { content, updatedAt: new Date() },
      });
  }

  async recordGap(customerQuestion: string) {
    const question = sanitizeGapQuestion(customerQuestion);
    const normalizedQuestion = normalizeQuestion(question);
    if (!normalizedQuestion) return;

    await db.insert(businessKnowledgeGaps)
      .values({ question, normalizedQuestion })
      .onConflictDoUpdate({
        target: businessKnowledgeGaps.normalizedQuestion,
        set: {
          question,
          occurrences: sql`${businessKnowledgeGaps.occurrences} + 1`,
          lastSeenAt: new Date(),
          resolvedAt: null,
        },
      });
  }

  async listOpenGaps(): Promise<BusinessKnowledgeGap[]> {
    return db.select({
      id: businessKnowledgeGaps.id,
      question: businessKnowledgeGaps.question,
      occurrences: businessKnowledgeGaps.occurrences,
      firstSeenAt: businessKnowledgeGaps.firstSeenAt,
      lastSeenAt: businessKnowledgeGaps.lastSeenAt,
    })
      .from(businessKnowledgeGaps)
      .where(isNull(businessKnowledgeGaps.resolvedAt))
      .orderBy(desc(businessKnowledgeGaps.occurrences), desc(businessKnowledgeGaps.lastSeenAt));
  }

  async saveFactForGap(input: {
    gapId: string;
    section: string;
    status: BusinessKnowledgeStatus;
    content: string;
  }) {
    return db.transaction(async (transaction) => {
      const [gap] = await transaction.select({ id: businessKnowledgeGaps.id })
        .from(businessKnowledgeGaps)
        .where(and(
          eq(businessKnowledgeGaps.id, input.gapId),
          isNull(businessKnowledgeGaps.resolvedAt),
        ))
        .for('update')
        .limit(1);
      if (!gap) return false;

      await transaction.insert(businessKnowledgeBases)
        .values({ id: KNOWLEDGE_BASE_ID, content: '' })
        .onConflictDoNothing();
      const [knowledgeBase] = await transaction.select({
        content: businessKnowledgeBases.content,
      })
        .from(businessKnowledgeBases)
        .where(eq(businessKnowledgeBases.id, KNOWLEDGE_BASE_ID))
        .for('update')
        .limit(1);
      if (!knowledgeBase) throw new Error('Business knowledge base could not be loaded.');

      const addition = `## ${input.section}\n[${input.status.replace('_', ' ').toUpperCase()}] ${input.content}`;
      const base = knowledgeBase.content.trim() || '## What we offer';
      const withOfferSection = /^##\s+What we offer\s*$/im.test(base)
        ? base
        : `## What we offer\n\n${base}`;
      const content = `${withOfferSection.trimEnd()}\n\n${addition}`;
      validateBusinessKnowledge(content);
      await transaction.update(businessKnowledgeBases)
        .set({ content, updatedAt: new Date() })
        .where(eq(businessKnowledgeBases.id, KNOWLEDGE_BASE_ID));
      await transaction.update(businessKnowledgeGaps)
        .set({ resolvedAt: new Date() })
        .where(eq(businessKnowledgeGaps.id, input.gapId));
      return { content };
    });
  }
}
