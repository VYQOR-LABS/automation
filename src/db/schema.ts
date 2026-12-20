import {
  boolean,
  bigserial,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const userStatusEnum = pgEnum('user_status', ['active', 'inactive', 'suspended']);
export const conversationStatusEnum = pgEnum('conversation_status', ['active', 'archived', 'closed']);
export const approvalStatusEnum = pgEnum('approval_status', ['pending', 'approved', 'rejected', 'expired']);
export const aiRunStatusEnum = pgEnum('ai_run_status', ['started', 'running', 'completed', 'failed']);

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  whatsappPhone: varchar('whatsapp_phone', { length: 32 }),
  email: varchar('email', { length: 255 }),
  fullName: varchar('full_name', { length: 255 }),
  displayName: varchar('display_name', { length: 255 }),
  status: userStatusEnum('status').notNull().default('active'),
  locale: varchar('locale', { length: 16 }).default('en'),
  timezone: varchar('timezone', { length: 64 }).default('Africa/Nairobi'),
  consentVersion: numeric('consent_version', { precision: 8, scale: 0 }).default('1'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  lastActiveAt: timestamp('last_active_at', { withTimezone: true }),
});

export const userProfiles = pgTable('user_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  jobTitle: varchar('job_title', { length: 255 }),
  companyName: varchar('company_name', { length: 255 }),
  personalContext: jsonb('personal_context'),
  workContext: jsonb('work_context'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const userPreferences = pgTable('user_preferences', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  preferenceKey: varchar('preference_key', { length: 128 }).notNull(),
  preferenceValue: jsonb('preference_value').notNull(),
  scope: varchar('scope', { length: 32 }).notNull().default('user'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  conversationType: varchar('conversation_type', { length: 32 }).notNull().default('whatsapp'),
  externalThreadId: varchar('external_thread_id', { length: 255 }),
  title: varchar('title', { length: 255 }),
  status: conversationStatusEnum('status').notNull().default('active'),
  contextSummary: text('context_summary'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
});

export const whatsappBookingConversations = pgTable('whatsapp_booking_conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  senderPhone: varchar('sender_phone', { length: 32 }).notNull(),
  state: jsonb('state').$type<Record<string, unknown> | null>(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('whatsapp_booking_conversations_owner_sender_uidx')
    .on(table.ownerUserId, table.senderPhone),
]);

export const aiConversations = pgTable('ai_conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  conversationKey: varchar('conversation_key', { length: 255 }).notNull(),
  summary: text('summary').notNull().default(''),
  bookingState: jsonb('booking_state').$type<{
    date: string | null;
    time: string | null;
    durationMinutes: number | null;
    meetingType: 'in_person' | 'online' | null;
    status: 'none' | 'proposed' | 'consented' | 'confirmed' | 'cancelled';
  }>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('ai_conversations_owner_key_uidx')
    .on(table.ownerUserId, table.conversationKey),
]);

export const aiConversationMessages = pgTable('ai_conversation_messages', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  conversationId: uuid('conversation_id').notNull()
    .references(() => aiConversations.id, { onDelete: 'cascade' }),
  role: varchar('role', { length: 16 }).notNull(),
  content: text('content').notNull(),
  sentByAi: boolean('sent_by_ai').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const heldCustomerMessages = pgTable('held_customer_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  conversationKey: varchar('conversation_key', { length: 255 }).notNull(),
  customerMessage: text('customer_message').notNull(),
  reason: text('reason').notNull(),
  executionId: uuid('execution_id').notNull(),
  status: varchar('status', { length: 32 }).notNull().default('held_for_human_reply'),
  retryCount: integer('retry_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('held_customer_messages_owner_status_created_idx')
    .on(table.ownerUserId, table.status, table.createdAt),
]);

export const whatsappProcessedMessages = pgTable('whatsapp_processed_messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  ownerUserId: uuid('owner_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  senderPhone: varchar('sender_phone', { length: 32 }).notNull(),
  externalMessageId: varchar('external_message_id', { length: 255 }).notNull(),
  response: text('response').notNull(),
  sentByAi: boolean('sent_by_ai').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('whatsapp_processed_messages_owner_sender_external_uidx')
    .on(table.ownerUserId, table.senderPhone, table.externalMessageId),
]);

export const businessKnowledgeBases = pgTable('business_knowledge_bases', {
  id: varchar('id', { length: 32 }).primaryKey(),
  content: text('content').notNull().default(''),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const businessKnowledgeGaps = pgTable('business_knowledge_gaps', {
  id: uuid('id').primaryKey().defaultRandom(),
  question: text('question').notNull(),
  normalizedQuestion: varchar('normalized_question', { length: 512 }).notNull().unique(),
  occurrences: integer('occurrences').notNull().default(1),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
}, (table) => [
  index('business_knowledge_gaps_open_frequency_idx')
    .on(table.resolvedAt, table.occurrences, table.lastSeenAt),
]);

export const websiteKnowledgePages = pgTable('website_knowledge_pages', {
  url: text('url').primaryKey(),
  title: text('title').notNull(),
  contentHash: varchar('content_hash', { length: 64 }).notNull(),
  lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull().defaultNow(),
});

export const websiteKnowledgeFacts = pgTable('website_knowledge_facts', {
  id: varchar('id', { length: 64 }).primaryKey(),
  sourceType: varchar('source_type', { length: 32 }).notNull().default('website'),
  sourceUrl: text('source_url').notNull().references(() => websiteKnowledgePages.url, {
    onDelete: 'cascade',
  }),
  sourceTitle: text('source_title').notNull(),
  category: varchar('category', { length: 64 }).notNull(),
  content: text('content').notNull(),
  status: varchar('status', { length: 32 }).notNull().default('shareable'),
  contentHash: varchar('content_hash', { length: 64 }).notNull().unique(),
  lastReadAt: timestamp('last_read_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('website_knowledge_facts_status_category_idx').on(table.status, table.category),
  index('website_knowledge_facts_source_url_idx').on(table.sourceUrl),
]);

export const websiteKnowledgeIgnoredContent = pgTable('website_knowledge_ignored_content', {
  id: varchar('id', { length: 64 }).primaryKey(),
  sourceUrl: text('source_url').notNull(),
  reason: varchar('reason', { length: 64 }).notNull(),
  contentHash: varchar('content_hash', { length: 64 }).notNull(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
});

export const verifiedCompanyFacts = pgTable('verified_company_facts', {
  id: varchar('id', { length: 32 }).primaryKey(),
  facts: jsonb('facts').$type<{
    companyName: string;
    website: string;
    businessHours: string;
    timeZone: string;
    contactRoutes: Array<{
      type: 'phone' | 'email' | 'whatsapp' | 'payment';
      label: string;
      value: string;
    }>;
  }>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const urgentConversations = pgTable('urgent_conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  executionId: uuid('execution_id').notNull().unique()
    .references(() => executionTraces.id, { onDelete: 'cascade' }),
  conversationKey: varchar('conversation_key', { length: 255 }).notNull(),
  status: varchar('status', { length: 16 }).notNull().default('open'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
}, (table) => [
  index('urgent_conversations_status_created_idx').on(table.status, table.createdAt),
]);

export const simulatedActions = pgTable('simulated_actions', {
  id: uuid('id').primaryKey(),
  actionType: varchar('action_type', { length: 64 }).notNull(),
  resourceId: varchar('resource_id', { length: 255 }),
  conversationKey: varchar('conversation_key', { length: 255 }),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  simulatedResult: jsonb('simulated_result').$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const messages = pgTable('messages', {
  id: uuid('id').primaryKey().defaultRandom(),
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id),
  senderParticipantId: uuid('sender_participant_id'),
  messageType: varchar('message_type', { length: 32 }).notNull().default('text'),
  content: text('content'),
  contentHash: varchar('content_hash', { length: 128 }),
  externalMessageId: varchar('external_message_id', { length: 255 }),
  direction: varchar('direction', { length: 16 }).notNull().default('inbound'),
  sentByAi: boolean('sent_by_ai').notNull().default(false),
  status: varchar('status', { length: 32 }).notNull().default('received'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp('processed_at', { withTimezone: true }),
});

export const integrationAccounts = pgTable('integration_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').references(() => users.id),
  provider: varchar('provider', { length: 64 }).notNull(),
  providerAccountId: varchar('provider_account_id', { length: 255 }),
  businessAccountId: varchar('business_account_id', { length: 255 }),
  accountEmail: varchar('account_email', { length: 255 }),
  authorizationScope: text('authorization_scope'),
  status: varchar('status', { length: 32 }).notNull().default('active'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('integration_accounts_google_shared_uidx')
    .on(table.provider)
    .where(sql`${table.userId} is null and ${table.provider} = 'google' and ${table.status} = 'active'`),
  uniqueIndex('integration_accounts_whatsapp_owner_uidx')
    .on(table.provider)
    .where(sql`${table.provider} = 'whatsapp' and ${table.status} = 'active'`),
]);

export const oauthTokens = pgTable('oauth_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  integrationAccountId: uuid('integration_account_id').notNull().references(() => integrationAccounts.id),
  accessTokenEncrypted: text('access_token_encrypted').notNull(),
  refreshTokenEncrypted: text('refresh_token_encrypted'),
  tokenType: varchar('token_type', { length: 32 }).default('Bearer'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true }),
  scopes: text('scopes').array(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const memoryRecords = pgTable('memory_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  memoryDomain: varchar('memory_domain', { length: 32 }).notNull().default('personal'),
  factText: text('fact_text').notNull(),
  factType: varchar('fact_type', { length: 32 }).default('fact'),
  confidence: numeric('confidence', { precision: 5, scale: 4 }).default('0.0000'),
  sourceType: varchar('source_type', { length: 32 }).notNull().default('conversation'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  isDeleted: boolean('is_deleted').default(false),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const aiRuns = pgTable('ai_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  conversationId: uuid('conversation_id').references(() => conversations.id),
  runType: varchar('run_type', { length: 32 }).notNull().default('chat'),
  status: aiRunStatusEnum('status').notNull().default('started'),
  modelName: varchar('model_name', { length: 128 }).notNull(),
  promptVersion: varchar('prompt_version', { length: 64 }),
  inputSummary: text('input_summary'),
  outputSummary: text('output_summary'),
  tokenInput: numeric('token_input', { precision: 20, scale: 0 }),
  tokenOutput: numeric('token_output', { precision: 20, scale: 0 }),
  costUsd: numeric('cost_usd', { precision: 12, scale: 6 }),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  errorMessage: text('error_message'),
});

export const executionTraces = pgTable('execution_traces', {
  id: uuid('id').primaryKey(),
  flowId: varchar('flow_id', { length: 255 }).notNull(),
  requestText: text('request_text').notNull(),
  status: varchar('status', { length: 16 }).notNull().default('running'),
  intent: varchar('intent', { length: 128 }),
  tools: jsonb('tools').$type<string[]>().notNull().default([]),
  model: varchar('model', { length: 128 }),
  fallbackUsed: boolean('fallback_used').notNull().default(false),
  finalResponse: text('final_response'),
  durationMs: numeric('duration_ms', { precision: 20, scale: 0 }),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const executionTraceEvents = pgTable('execution_trace_events', {
  sequence: bigserial('sequence', { mode: 'number' }).primaryKey(),
  executionId: uuid('execution_id').notNull().references(() => executionTraces.id, {
    onDelete: 'cascade',
  }),
  stage: varchar('stage', { length: 128 }).notNull(),
  status: varchar('status', { length: 16 }).notNull(),
  timestamp: timestamp('timestamp', { withTimezone: true }).notNull().defaultNow(),
  durationMs: numeric('duration_ms', { precision: 20, scale: 0 }),
  input: jsonb('input'),
  output: jsonb('output'),
  error: text('error'),
  metadata: jsonb('metadata'),
});

export const approvalRequests = pgTable('approval_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  actionType: varchar('action_type', { length: 64 }).notNull(),
  actionTarget: varchar('action_target', { length: 255 }),
  payload: jsonb('payload').notNull(),
  status: approvalStatusEnum('status').notNull().default('pending'),
  createdBy: varchar('created_by', { length: 64 }).notNull().default('ai'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  rejectedAt: timestamp('rejected_at', { withTimezone: true }),
  decisionReason: text('decision_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const auditLogs = pgTable('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').references(() => users.id),
  actorType: varchar('actor_type', { length: 32 }).notNull().default('system'),
  actorId: varchar('actor_id', { length: 255 }),
  actionType: varchar('action_type', { length: 64 }).notNull(),
  resourceType: varchar('resource_type', { length: 64 }),
  resourceId: uuid('resource_id'),
  eventPayload: jsonb('event_payload'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const securityEvents = pgTable('security_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').references(() => users.id),
  eventType: varchar('event_type', { length: 64 }).notNull(),
  severity: varchar('severity', { length: 16 }).notNull().default('medium'),
  metadata: jsonb('metadata'),
  resolved: boolean('resolved').default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
});
