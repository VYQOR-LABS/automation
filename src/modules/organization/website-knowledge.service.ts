import { createHash } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import {
  websiteKnowledgeFacts,
  websiteKnowledgeIgnoredContent,
  websiteKnowledgePages,
} from '../../db/schema.js';
import type {
  WebsiteCrawlResult,
  WebsiteFactStatus,
  WebsiteKnowledgeFact,
} from './website-knowledge.js';

export type WebsiteKnowledgeServiceContract = Pick<
  WebsiteKnowledgeService,
  'saveCrawl' | 'listFacts'
>;

export type WebsiteKnowledgeStoredFact = Pick<
  WebsiteKnowledgeFact,
  'id' | 'sourceType' | 'sourceUrl' | 'sourceTitle' | 'category' | 'content' | 'status' | 'lastReadAt'
>;

export type WebsiteKnowledgeSaveResult = {
  pagesRead: number;
  factsStored: number;
  instructionsIgnored: number;
};

function stableHash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function validateFactStatus(status: string): WebsiteFactStatus {
  if (status === 'shareable' || status === 'needs_review') return status;
  throw new Error(`Unexpected website knowledge fact status: ${status}`);
}

export class WebsiteKnowledgeService {
  async saveCrawl(result: WebsiteCrawlResult): Promise<WebsiteKnowledgeSaveResult> {
    return db.transaction(async (transaction) => {
      let factsStored = 0;
      for (const page of result.pages) {
        await transaction.delete(websiteKnowledgeFacts)
          .where(eq(websiteKnowledgeFacts.sourceUrl, page.url));
        await transaction.insert(websiteKnowledgePages)
          .values({
            url: page.url,
            title: page.title,
            contentHash: page.contentHash,
            lastReadAt: page.lastReadAt,
          })
          .onConflictDoUpdate({
            target: websiteKnowledgePages.url,
            set: {
              title: page.title,
              contentHash: page.contentHash,
              lastReadAt: page.lastReadAt,
            },
          });
        for (const fact of page.facts) {
          const inserted = await transaction.insert(websiteKnowledgeFacts)
            .values({
              id: fact.id,
              sourceType: fact.sourceType,
              sourceUrl: fact.sourceUrl,
              sourceTitle: fact.sourceTitle,
              category: fact.category,
              content: fact.content,
              status: fact.status,
              contentHash: fact.contentHash,
              lastReadAt: fact.lastReadAt,
            })
            .onConflictDoNothing()
            .returning({ id: websiteKnowledgeFacts.id });
          if (inserted.length) {
            factsStored += 1;
          } else {
            await transaction.update(websiteKnowledgeFacts)
              .set({
                sourceUrl: fact.sourceUrl,
                sourceTitle: fact.sourceTitle,
                category: fact.category,
                content: fact.content,
                status: fact.status,
                lastReadAt: fact.lastReadAt,
              })
              .where(eq(websiteKnowledgeFacts.contentHash, fact.contentHash));
          }
        }
      }

      for (const ignored of result.ignoredContent) {
        const id = stableHash(`${ignored.sourceUrl}\n${ignored.contentHash}`);
        await transaction.insert(websiteKnowledgeIgnoredContent)
          .values({
            id,
            sourceUrl: ignored.sourceUrl,
            reason: ignored.reason,
            contentHash: ignored.contentHash,
            lastSeenAt: result.readAt,
          })
          .onConflictDoUpdate({
            target: websiteKnowledgeIgnoredContent.id,
            set: { lastSeenAt: result.readAt },
          });
      }

      return {
        pagesRead: result.pages.length,
        factsStored,
        instructionsIgnored: result.ignoredContent
          .filter(({ reason }) => reason === 'ai_instruction').length,
      };
    });
  }

  async listFacts(): Promise<WebsiteKnowledgeStoredFact[]> {
    const facts = await db.select({
      id: websiteKnowledgeFacts.id,
      sourceUrl: websiteKnowledgeFacts.sourceUrl,
      sourceTitle: websiteKnowledgeFacts.sourceTitle,
      category: websiteKnowledgeFacts.category,
      content: websiteKnowledgeFacts.content,
      status: websiteKnowledgeFacts.status,
      lastReadAt: websiteKnowledgeFacts.lastReadAt,
    })
      .from(websiteKnowledgeFacts)
    .orderBy(desc(websiteKnowledgeFacts.lastReadAt));
    return facts.map((fact) => ({
      ...fact,
      sourceType: 'website',
      status: validateFactStatus(fact.status),
    }));
  }
}
