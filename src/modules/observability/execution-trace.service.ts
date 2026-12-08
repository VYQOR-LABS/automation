import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, gte, ilike, lte, or, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { executionTraceEvents, executionTraces } from '../../db/schema.js';
import { redactProviderSecrets } from '../ai/provider.js';
import { VERIFIED_ORGANIZATION_CONTACT_EMAIL } from '../organization/organizational-knowledge.js';

export type ExecutionStageEvent = {
  stage: string;
  status: 'started' | 'completed' | 'failed' | 'skipped';
  durationMs?: number;
  input?: unknown;
  output?: unknown;
  error?: string;
  metadata?: unknown;
};

export type ExecutionTraceRecorder = {
  record(executionId: string, event: ExecutionStageEvent): Promise<unknown>;
};

export type ExecutionTraceEvent = {
  sequence: number;
  executionId: string;
  stage: string;
  status: string;
  timestamp: Date;
  durationMs: string | null;
  input: unknown;
  output: unknown;
  error: string | null;
  metadata: unknown;
};

const SECRET_KEY = /access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passphrase|private[_-]?key|credential|authorization/i;
const PRIVATE_CONTENT_KEY = /^(?:body|bodyText|rawBody|emailBody|snippet|message|originalQuestion|normalizedMessage|requestText|preferenceText)$/i;
const TRACE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const userReferenceKey = randomBytes(32);

export function createUserReference(userId: string) {
  return createHmac('sha256', userReferenceKey).update(userId).digest('hex').slice(0, 16);
}

function safeTraceValue(value: unknown, key = '', depth = 0): unknown {
  if (SECRET_KEY.test(key)) return '[REDACTED]';
  if (PRIVATE_CONTENT_KEY.test(key)) return '[OMITTED]';
  if (depth > 8) return '[MAX_DEPTH]';
  if (typeof value === 'string') {
    const redacted = redactProviderSecrets(value)
      .replace(/("(?:body|bodyText|rawBody|emailBody|snippet)"\s*:\s*")(?:(?:\\.)|[^"\\])*(")/gi, '$1[OMITTED]$2')
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, (email) =>
        email.toLowerCase() === VERIFIED_ORGANIZATION_CONTACT_EMAIL
          ? email
          : '[EMAIL_REDACTED]');
    return redacted.length > 100_000
      ? `${redacted.slice(0, 100_000)}[TRUNCATED: trace string exceeds 100KB]`
      : redacted;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => safeTraceValue(item, '', depth + 1));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).slice(0, 200).map(([childKey, childValue]) => [
        childKey,
        safeTraceValue(childValue, childKey, depth + 1),
      ]),
    );
  }
  return value;
}

function safeTraceText(value: string) {
  return String(safeTraceValue(value));
}

export function sanitizeTracePayload(value: unknown) {
  return safeTraceValue(value);
}

export class ExecutionTraceService {
  private traceCount = 0;

  async start(input: {
    executionId: string;
    flowId: string;
    message: string;
    userId?: string;
  }) {
    await db.insert(executionTraces).values({
      id: input.executionId,
      flowId: input.flowId,
      requestText: `[OMITTED: incoming message length=${input.message.length}]`,
    });
    await this.record(input.executionId, {
      stage: 'request_received',
      status: 'completed',
      input: { message: input.message },
      metadata: {
        flowId: input.flowId,
        turnId: input.executionId,
        ...(input.userId ? { userRef: createUserReference(input.userId) } : {}),
      },
    });
    this.traceCount += 1;
    if (this.traceCount % 100 === 0) {
      await db.delete(executionTraces)
        .where(sql`${executionTraces.startedAt} < ${new Date(Date.now() - TRACE_RETENTION_MS)}`);
    }
  }

  async record(executionId: string, event: ExecutionStageEvent) {
    const [saved] = await db.insert(executionTraceEvents).values({
      executionId,
      stage: event.stage,
      status: event.status,
      ...(event.durationMs !== undefined ? { durationMs: String(event.durationMs) } : {}),
      ...(event.input !== undefined ? { input: safeTraceValue(event.input) } : {}),
      ...(event.output !== undefined ? { output: safeTraceValue(event.output) } : {}),
      ...(event.error ? { error: safeTraceText(event.error) } : {}),
      ...(event.metadata !== undefined ? { metadata: safeTraceValue(event.metadata) } : {}),
    }).returning();
    return saved;
  }

  async update(executionId: string, update: {
    status?: 'running' | 'completed' | 'failed';
    intent?: string;
    tools?: string[];
    model?: string;
    fallbackUsed?: boolean;
    finalResponse?: string;
    durationMs?: number;
  }) {
    await db.update(executionTraces)
      .set({
        ...(update.status ? { status: update.status } : {}),
        ...(update.intent ? { intent: update.intent } : {}),
        ...(update.tools ? { tools: update.tools } : {}),
        ...(update.model ? { model: update.model } : {}),
        ...(update.fallbackUsed !== undefined ? { fallbackUsed: update.fallbackUsed } : {}),
        ...(update.finalResponse !== undefined
          ? { finalResponse: safeTraceText(update.finalResponse) }
          : {}),
        ...(update.durationMs !== undefined ? { durationMs: String(update.durationMs) } : {}),
        ...(update.status === 'completed' || update.status === 'failed'
          ? { completedAt: new Date() }
          : {}),
      })
      .where(eq(executionTraces.id, executionId));
  }

  async list(options: {
    limit: number;
    offset: number;
    status?: string;
    tool?: string;
    q?: string;
    intent?: string;
    model?: string;
    fallbackUsed?: boolean;
    since?: Date;
    until?: Date;
  }) {
    const conditions = [
      ...(options.status ? [eq(executionTraces.status, options.status)] : []),
      ...(options.intent ? [eq(executionTraces.intent, options.intent)] : []),
      ...(options.model ? [eq(executionTraces.model, options.model)] : []),
      ...(options.fallbackUsed !== undefined
        ? [eq(executionTraces.fallbackUsed, options.fallbackUsed)]
        : []),
      ...(options.since ? [gte(executionTraces.startedAt, options.since)] : []),
      ...(options.until ? [lte(executionTraces.startedAt, options.until)] : []),
      ...(options.tool
        ? [sql`${executionTraces.tools} @> ${JSON.stringify([options.tool])}::jsonb`]
        : []),
      ...(options.q
        ? [or(
            ilike(executionTraces.requestText, `%${options.q}%`),
            ilike(executionTraces.finalResponse, `%${options.q}%`),
            ilike(executionTraces.intent, `%${options.q}%`),
            ilike(executionTraces.model, `%${options.q}%`),
          )!]
        : []),
    ];
    const where = conditions.length ? and(...conditions) : undefined;
    return db.select()
      .from(executionTraces)
      .where(where)
      .orderBy(desc(executionTraces.startedAt))
      .limit(options.limit)
      .offset(options.offset);
  }

  async get(executionId: string) {
    const [execution] = await db.select()
      .from(executionTraces)
      .where(eq(executionTraces.id, executionId))
      .limit(1);
    if (!execution) return undefined;
    const events = await this.getEventsAfter(executionId, 0);
    return { ...execution, events };
  }

  async getEventsAfter(executionId: string, sequence: number) {
    return db.select()
      .from(executionTraceEvents)
      .where(and(
        eq(executionTraceEvents.executionId, executionId),
        gt(executionTraceEvents.sequence, sequence),
      ))
      .orderBy(executionTraceEvents.sequence);
  }

  async getStatus(executionId: string) {
    const [execution] = await db.select({
      status: executionTraces.status,
    })
      .from(executionTraces)
      .where(eq(executionTraces.id, executionId))
      .limit(1);
    return execution?.status;
  }

  async getLatestEvent(executionId: string) {
    const [event] = await db.select({
      stage: executionTraceEvents.stage,
      status: executionTraceEvents.status,
    })
      .from(executionTraceEvents)
      .where(eq(executionTraceEvents.executionId, executionId))
      .orderBy(desc(executionTraceEvents.sequence))
      .limit(1);
    return event;
  }

  static tokenMatches(configuredToken: string, authorizationHeader: string | undefined) {
    if (!configuredToken || !authorizationHeader?.startsWith('Bearer ')) return false;
    const providedToken = authorizationHeader.slice('Bearer '.length);
    const expected = Buffer.from(configuredToken);
    const provided = Buffer.from(providedToken);
    return expected.length === provided.length && timingSafeEqual(expected, provided);
  }
}
