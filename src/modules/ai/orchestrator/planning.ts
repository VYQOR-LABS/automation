import { logger } from '../../../lib/logger.js';
import type { IntelligenceService } from '../../intelligence/intelligence.service.js';
import type { MemoryService } from '../../memory/memory.service.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import {
  AiProviderError,
  PlanningJsonError,
  PlanningSchemaError,
  type AiPlanningDecision,
  type AiProvider,
} from '../provider.js';
import type {
  OrchestratorRequest,
  OrchestratorTimings,
} from './types.js';
import type { ExecutionTraceService } from '../../observability/execution-trace.service.js';
import { elapsedMs } from './utils.js';

type PlanningOptions = {
  aiProvider: AiProvider;
  intelligence: IntelligenceService;
  request: OrchestratorRequest;
  flowId: string;
  memoryMatches: Awaited<ReturnType<MemoryService['search']>>;
  toolList: ReturnType<ToolRegistry['list']>;
  context: string[];
  flowStartedAt: bigint;
  timings: OrchestratorTimings;
  executionId: string;
  executionTrace?: ExecutionTraceService;
};

export async function planRequest(options: PlanningOptions): Promise<AiPlanningDecision> {
  const {
    aiProvider,
    intelligence: intelligenceService,
    request,
    flowId,
    memoryMatches,
    toolList,
    context,
    flowStartedAt,
    timings,
    executionId,
    executionTrace,
  } = options;
  const planningStartedAt = process.hrtime.bigint();
  const intelligence = intelligenceService.understand(request.message, memoryMatches);
  await executionTrace?.record(executionId, {
    stage: 'intent_entity_extraction',
    status: 'completed',
    durationMs: elapsedMs(planningStartedAt),
    input: { message: request.message },
    output: intelligence,
  });
  const lookupTools = toolList.filter(({ name }) =>
    name === 'calendar_lookup' || name === 'calendar_scheduling_lookup' || name === 'gmail_search');
  logger.info({
    flowId,
    userId: request.userId,
    normalizedMessageLength: intelligence.normalizedMessage.length,
    intent: intelligence.intent,
    entityCount: intelligence.entities.length,
    entityConfidence: intelligence.entities.map((entity) => entity.confidence),
    searchTermCount: intelligence.searchTerms.length,
    confidence: intelligence.confidence,
    clarificationRequired: intelligence.clarificationRequired,
  }, 'ai.intelligence.completed');
  logger.info({ flowId, userId: request.userId, provider: aiProvider.constructor.name, contextItemCount: context.length, availableToolCount: lookupTools.length, intent: intelligence.intent }, 'ai.planning.started');

  let planningRaw = '';
  let planningDecision: AiPlanningDecision;
  const providerStartedAt = process.hrtime.bigint();
  await executionTrace?.record(executionId, {
    stage: 'request_planning',
    status: 'started',
    input: {
      message: request.message,
      context,
      availableTools: lookupTools,
    },
  });
  try {
    const planned = await aiProvider.planRequest({
      flowId,
      userId: request.userId,
      message: request.message,
      trace: async (event) => {
        await executionTrace?.record(executionId, {
          stage: event.stage,
          status: 'completed',
          durationMs: event.durationMs,
          input: event.input,
          output: event.output,
          metadata: {
            provider: aiProvider.constructor.name,
            model: event.model,
            phase: 'planning',
            ...event.metadata,
          },
        });
      },
      context,
      planningHints: [
        `Non-binding intelligence hint: ${intelligence.reasoning}`,
        `Possible information sources (non-binding): ${intelligence.tools.join(', ') || 'none'}.`,
        `Possible named entities (non-binding): ${intelligence.entities.map(({ original }) => original).join(', ') || 'none'}.`,
        `Possible time expressions (non-binding): ${intelligence.timeExpressions.join(', ') || 'none'}.`,
        `Possible search terms (non-binding): ${intelligence.searchTerms.join(', ')}.`,
      ],
      availableTools: lookupTools,
    });
    planningRaw = planned.raw;
    planningDecision = planned.decision;
    await executionTrace?.record(executionId, {
      stage: 'request_planning',
      status: 'completed',
      durationMs: elapsedMs(providerStartedAt),
      output: {
        provider: planned.provider,
        model: planned.model,
        selectedModel: planned.model,
        decision: planned.decision,
      },
    });
  } catch (error) {
    const errorCode = error instanceof AiProviderError
      ? error.code
      : error instanceof PlanningJsonError
        ? 'PLANNING_INVALID_JSON'
        : error instanceof PlanningSchemaError
          ? 'PLANNING_INVALID_SCHEMA'
          : 'PLANNING_FAILED';
    await executionTrace?.record(executionId, {
      stage: 'request_planning',
      status: 'failed',
      durationMs: elapsedMs(providerStartedAt),
      error: error instanceof Error ? error.name : 'UnknownError',
      output: {
        provider: aiProvider.constructor.name,
        code: errorCode,
        message: error instanceof Error
          ? error.message
          : 'The planning stage failed with an unknown error.',
      },
    });
    const fallback = error instanceof PlanningJsonError || error instanceof PlanningSchemaError
      ? createPhraseFallback(request.message)
      : undefined;
    if (fallback) {
      planningDecision = fallback;
      planningRaw = '';
      timings.planningMs = elapsedMs(planningStartedAt);
      logger.warn({
        flowId,
        userId: request.userId,
        reason: 'invalid_planner_response',
        fallbackAction: fallback.action,
        fallbackTool: fallback.tool,
      }, 'ai.planning.fallback');
    } else {
      timings.planningMs = elapsedMs(planningStartedAt);
      timings.totalMs = elapsedMs(flowStartedAt);
      logger.error({
        flowId,
        userId: request.userId,
        durationMs: timings.planningMs,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }, 'ai.planning.failed');
      logger.error({
        flowId,
        userId: request.userId,
        failedStage: 'planning',
        totalMs: timings.totalMs,
        timings,
      }, 'ai.request.failed');
      throw error;
    }
  }

  if (
    planningDecision.action === 'respond_directly' &&
    intelligence.intent !== 'memory_search'
  ) {
    const fallback = createPhraseFallback(request.message);
    if (fallback) {
      planningDecision = fallback;
      logger.warn({
        flowId,
        userId: request.userId,
        reason: 'planner_selected_no_lookup',
        fallbackAction: fallback.action,
        fallbackTool: fallback.tool,
      }, 'ai.planning.fallback');
    }
  }

  timings.planningMs = elapsedMs(planningStartedAt);
  logger.info({
    flowId,
    userId: request.userId,
    durationMs: timings.planningMs,
    plannerResponseLength: planningRaw.length,
    parsedDecision: planningDecision.action,
    selectedTools: planningDecision.tools?.map(({ name, priority }) => ({ name, priority })) ??
      (planningDecision.tool ? [{ name: planningDecision.tool, priority: 1 }] : []),
    objectiveLength: planningDecision.objective?.length,
    selectionExplanationLength: planningDecision.reason?.length,
    confidence: planningDecision.confidence,
    argumentKeys: planningDecision.tools?.map((tool) => Object.keys(tool.arguments)) ??
      Object.keys(planningDecision.parameters ?? {}),
    clarificationRequired: planningDecision.action === 'request_clarification',
    approvalRequired: planningDecision.action === 'require_approval',
  }, 'ai.planning.completed');
  logger.info({
    flowId,
    userId: request.userId,
    action: planningDecision.action,
    confidence: planningDecision.confidence ?? null,
    selectedTools: planningDecision.tools?.map(({ name }) => name) ??
      (planningDecision.tool ? [planningDecision.tool] : []),
  }, 'ai.planner.decision.received');
  await executionTrace?.record(executionId, {
    stage: 'tool_selection',
    status: 'completed',
    output: {
      action: planningDecision.action,
      tools: planningDecision.tools?.map(({ name, arguments: args, priority }) => ({
        name,
        arguments: args,
        priority,
      })) ?? (planningDecision.tool
        ? [{ name: planningDecision.tool, arguments: planningDecision.parameters ?? {} }]
        : []),
    },
  });
  return planningDecision;
}

function createPhraseFallback(message: string): AiPlanningDecision | undefined {
  const normalized = message.toLowerCase();
  const isLookupRequest = /\b(what|when|where|who|which|find|search|check|look|show|tell me|upcoming|schedule|do i have|is there|any)\b|\?/.test(normalized);
  if (!isLookupRequest) return undefined;

  const asksCalendar = /\b(calendar|schedule|meetings?)\b|\bcalendar\s+events?\b/.test(normalized);
  const asksGmail = /\b(email|gmail|inbox|messages?)\b/.test(normalized);
  if (asksCalendar && asksGmail) {
    return {
      action: 'request_clarification',
      clarification: 'Would you like me to check your calendar or search your email?',
      confidence: 1,
      reason: 'The request mentions both lookup sources.',
    };
  }

  const tool = asksGmail ? 'gmail_search' : 'calendar_lookup';
  const period = /\btomorrow\b/.test(normalized)
    ? 'tomorrow'
    : /\b(this week|week)\b/.test(normalized)
      ? 'this_week'
      : /\btoday\b/.test(normalized)
        ? 'today'
        : 'upcoming';
  const arguments_ = tool === 'gmail_search'
    ? { query: message }
    : { period };
  return {
    action: 'execute_tool',
    tool,
    parameters: arguments_,
    tools: [{ name: tool, arguments: arguments_, priority: 1 }],
    confidence: 0.9,
    reason: asksGmail || asksCalendar
      ? 'Selected from explicit lookup-source wording.'
      : 'Calendar is the default lookup source when none is specified.',
  };
}
