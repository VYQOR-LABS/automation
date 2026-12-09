import type { MemoryService } from '../../memory/memory.service.js';
import type { ApprovalService } from '../../tools/approval.service.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { AiProvider, AiProviderInput } from '../provider.js';
import type { ExecutionTraceService } from '../../observability/execution-trace.service.js';
import type {
  ConversationBookingState,
  ConversationMessage,
} from '../../conversation/types.js';
import type { BusinessKnowledgeServiceContract } from '../../organization/business-knowledge.service.js';
import type {
  CompanyFactsServiceContract,
} from '../../organization/company-facts.service.js';
import type { VerifiedCompanyFacts } from '../../organization/company-facts.js';
import type { UrgentConversationServiceContract } from '../../observability/urgent-conversation.service.js';

export type OrchestratorRequest = {
  userId: string;
  message: string;
  executionId?: string;
  executionTraceStarted?: boolean;
  phone?: string;
  flowId?: string;
  conversationKey?: string;
  conversationHistory?: ConversationMessage[];
  conversationSummary?: string;
  bookingState?: ConversationBookingState;
};

export type OrchestratorDependencies = {
  memoryService: MemoryService;
  toolRegistry: ToolRegistry;
  approvalService: ApprovalService;
  aiProvider: AiProvider;
  resolveUserTimeZone?: (userId: string) => Promise<string | undefined>;
  resolveOwnerName?: (userId: string) => Promise<string | undefined>;
  whatsappService?: {
    sendTextMessage(to: string, text: string, conversationKey?: string): Promise<unknown>;
  };
  executionTrace?: ExecutionTraceService;
  businessKnowledgeService?: Pick<
    BusinessKnowledgeServiceContract,
    'getContent' | 'recordGap'
  >;
  companyFactsService?: CompanyFactsServiceContract;
  urgentConversationService?: UrgentConversationServiceContract;
};

export type OrchestratorTimings = {
  memoryMs: number;
  planningMs: number;
  approvalMs: number;
  toolMs: number;
  synthesisMs: number;
  deliveryMs: number;
  totalMs: number;
};

export type OrchestratorState = {
  request: OrchestratorRequest;
  flowId: string;
  wallStartedAt: string;
  flowStartedAt: bigint;
  timings: OrchestratorTimings;
  memoryMatches: Awaited<ReturnType<MemoryService['search']>>;
  memorySearchRequested: boolean;
  toolList: ReturnType<ToolRegistry['list']>;
  context: string[];
  organizationalKnowledge: string[];
  isProjectEnquiry: boolean;
  companyFacts: VerifiedCompanyFacts;
};

export type ProviderToolResult = NonNullable<AiProviderInput['toolResults']>[number];
