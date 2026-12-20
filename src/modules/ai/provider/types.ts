import type {
  ConversationBookingState,
  ConversationMessage,
} from '../../conversation/types.js';

export type AiProviderSettings = {
  aiProvider: 'ollama' | 'openai' | 'groq';
  backupAiProvider?: 'ollama' | 'openai' | 'groq';
  backupAiApiKey?: string;
  backupAiModel?: string;
  backupAiBaseUrl?: string;
  openAiApiKey: string;
  openAiModel: string;
  groqApiKey: string;
  groqApiKeys?: string[];
  groqAiModel: string;
  ollamaBaseUrl: string;
  ollamaModel: string;
  ollamaNumCtx: number;
  ollamaNumPredict: number;
  ollamaTimeoutMs: number;
  ollamaPlanningTimeoutMs?: number;
  ollamaResponseTimeoutMs?: number;
  ollamaMaxConcurrent?: number;
};

export type AiProviderToolExecutionState =
  | { tool: string; status: 'success'; resultCount: number }
  | { tool: string; status: 'success_empty'; resultCount: 0 }
  | { tool: string; status: 'partial'; resultCount: number; failedResultCount: number }
  | { tool: string; status: 'invalid_arguments'; errorCode?: string }
  | { tool: string; status: 'authentication_required'; errorCode?: string }
  | { tool: string; status: 'unauthorized'; errorCode?: string }
  | { tool: string; status: 'failed'; errorCode?: string };

export type AiProviderInput = {
  flowId?: string;
  userId: string;
  message: string;
  conversationHistory?: ConversationMessage[];
  conversationSummary?: string;
  bookingState?: ConversationBookingState;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  trace?: (event: {
    stage: 'model_input' | 'model_output' | 'model_call';
    model: string;
    input?: unknown;
    output?: unknown;
    durationMs?: number;
    metadata?: Record<string, unknown>;
  }) => Promise<void> | void;
  context?: string[];
  organizationalKnowledge?: string[];
  contextualAnalysis?: string;
  planningHints?: string[];
  availableTools?: Array<{
    name: string;
    description: string;
    risk: string;
    parameters: Record<string, unknown>;
  }>;
  toolResults?: Array<{
    tool: string;
    success: boolean;
    data?: unknown;
    error?: string | { code: string; message: string };
  }>;
  toolExecutionStates?: AiProviderToolExecutionState[];
  toolResult?: {
    tool: string;
    success: boolean;
    data?: unknown;
    error?: string | { code: string; message: string };
  };
};

export type AiProviderResponse = {
  provider: string;
  model: string;
  content: string;
  finishReason?: string;
};

export type AiPlannedTool = {
  name: string;
  arguments: Record<string, unknown>;
  priority?: number;
  dependsOn?: string[];
  requiresFullContent?: boolean;
};

export type AiPlanningDecision = {
  action:
    | 'respond_directly'
    | 'execute_tool'
    | 'execute_multiple_tools'
    | 'request_clarification'
    | 'require_approval';
  objective?: string;
  tools?: AiPlannedTool[];
  tool?: string;
  parameters?: Record<string, unknown>;
  clarification?: string;
  reason?: string;
  confidence?: number;
  entities?: string[];
  searchCriteria?: string[];
};

export type AiPlanningResponse = {
  provider: string;
  model: string;
  raw: string;
  decision: AiPlanningDecision;
  finishReason?: string;
};

export interface AiProvider {
  backupProvider?: AiProvider;
  backupModel?: string;
  backupHost?: string;
  planRequest(input: AiProviderInput): Promise<AiPlanningResponse>;
  generateReply(input: AiProviderInput): Promise<AiProviderResponse>;
}
