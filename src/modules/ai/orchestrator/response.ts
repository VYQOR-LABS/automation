import { logger } from '../../../lib/logger.js';
import type { AiProvider, AiProviderInput } from '../provider.js';
import type { OrchestratorState } from './types.js';
import {
  deriveToolExecutionStates,
  type ToolExecutionState,
} from './tool-result-state.js';
import {
  createContextualAnalysis,
  createContextualFallback,
} from './contextual-analysis.js';
import { elapsedMs } from './utils.js';
import type { ExecutionTraceService } from '../../observability/execution-trace.service.js';

type ResponseDependencies = {
  aiProvider: AiProvider;
  whatsappService?: { sendTextMessage(to: string, text: string): Promise<unknown> };
  executionTrace?: ExecutionTraceService;
};

type SynthesisOptions = {
  toolResult?: AiProviderInput['toolResult'];
  rawToolResult?: unknown;
  toolResults?: NonNullable<AiProviderInput['toolResults']>;
  rawToolResults?: unknown[];
  executionId?: string;
  executionTrace?: ExecutionTraceService;
};

type CalendarFallbackEvent = {
  summary?: unknown;
  start?: unknown;
  end?: unknown;
  location?: unknown;
  organizer?: unknown;
  status?: unknown;
  myResponseStatus?: unknown;
  interpretation?: { allDay?: unknown };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function formatCalendarDate(value: unknown, timeZone: string, allDay: boolean) {
  if (typeof value !== 'string') return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const parsed = new Date(dateOnly ? `${value}T00:00:00.000Z` : value);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  return new Intl.DateTimeFormat('en', {
    ...(allDay || dateOnly
      ? { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }
      : {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          timeZone,
          timeZoneName: 'short',
        }),
  }).format(parsed);
}

function formatAllDayEnd(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  parsed.setUTCDate(parsed.getUTCDate() - 1);
  return new Intl.DateTimeFormat('en', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}

function createCalendarFallback(rawToolResults: unknown[] | undefined, rawToolResult: unknown) {
  const results = rawToolResults ?? [rawToolResult];
  if (results.length !== 1) return undefined;
  for (const result of results) {
    if (!isRecord(result) || result.tool !== 'calendar_lookup' || result.success !== true) continue;
    if (!isRecord(result.data) || !Array.isArray(result.data.events)) continue;
    const events = result.data.events.filter(isRecord) as CalendarFallbackEvent[];
    const query = isRecord(result.data.query) ? result.data.query : {};
    const timeZone = typeof query.timeZone === 'string' ? query.timeZone : 'Africa/Nairobi';
    const period = typeof query.startDate === 'string'
      ? `date range ${query.startDate}${typeof query.endDate === 'string' && query.endDate !== query.startDate ? ` to ${query.endDate}` : ''}`
      : typeof query.period === 'string'
        ? query.period.replaceAll('_', ' ')
        : 'requested period';
    if (events.length === 0) {
      return `I couldn't find any calendar events in the requested period${period === 'requested period' ? '' : ` (${period})`}.`;
    }

    const lines = events.slice(0, 10).map((event) => {
      const allDay = event.interpretation?.allDay === true;
      const start = formatCalendarDate(event.start, timeZone, allDay);
      const end = allDay
        ? formatAllDayEnd(event.end)
        : formatCalendarDate(event.end, timeZone, false);
      const title = typeof event.summary === 'string' && event.summary.trim()
        ? event.summary.trim().slice(0, 200)
        : 'Untitled event';
      const date = start
        ? `${start}${end && end !== start ? ` - ${end}` : ''}`
        : 'time not specified';
      const location = typeof event.location === 'string' && event.location.trim()
        ? `; ${event.location.trim().slice(0, 120)}`
        : '';
      const organizer = typeof event.organizer === 'string' && event.organizer.trim()
        ? `; organized by ${event.organizer.trim().slice(0, 100)}`
        : '';
      const response = event.myResponseStatus === 'needsAction'
        ? '; response needed'
        : typeof event.myResponseStatus === 'string'
          ? `; RSVP ${event.myResponseStatus}`
          : '';
      const status = event.status === 'cancelled' ? '; cancelled' : '';
      return `- ${title} - ${date}${location}${organizer}${response}${status}`;
    });
    const remaining = events.length - lines.length;
    return `Here ${events.length === 1 ? 'is' : 'are'} your calendar event${events.length === 1 ? '' : 's'} for ${period}:\n${lines.join('\n')}${remaining > 0 ? `\n...and ${remaining} more.` : ''}`;
  }
  return undefined;
}

function getRequestedSender(message: string) {
  const match = /\bfrom\s+(.+?)(?=\s+(?:and\s+tell|tell\s+me|what\s+it|when\s+was|about\b|since\b|after\b|before\b|during\b)|[?.!,]|$)/i.exec(message);
  return match?.[1]?.trim().replace(/\s+/g, ' ');
}

function createDeterministicToolResponse(
  results: unknown[],
  states: ToolExecutionState[],
  message: string,
) {
  if (results.length !== 1 || states.length !== 1) return undefined;
  const result = results[0];
  const state = states[0];
  if (!state || !isRecord(result)) return undefined;

  if (
    state.tool === 'gmail_search' &&
    state.status === 'partial' &&
    isRecord(result.data) &&
    Array.isArray(result.data.messages) &&
    result.data.messages.length === 0 &&
    isRecord(result.data.retrieval)
  ) {
    const retrieval = result.data.retrieval;
    const failedMessages = typeof retrieval.failedMessageCount === 'number'
      ? retrieval.failedMessageCount
      : 0;
    const failedQueries = typeof retrieval.failedQueryCount === 'number'
      ? retrieval.failedQueryCount
      : 0;
    if (failedMessages > 0 || failedQueries > 0) {
      return "I couldn't complete all of the Gmail searches, so I couldn't confirm whether matching emails exist.";
    }
  }

  if (state.status === 'success_empty') {
    if (state.tool === 'gmail_search') {
      const recent = /\brecent\b/i.test(message) ? 'recent ' : '';
      const sender = getRequestedSender(message);
      return `I couldn't find any ${recent}emails${sender ? ` from ${sender}` : ''} in your connected Gmail account.`;
    }
    if (state.tool === 'calendar_lookup') {
      return createCalendarFallback([result], undefined);
    }
    if (state.tool === 'memory_search') {
      return "I couldn't find anything relevant in your saved context.";
    }
    return `I couldn't find any matching records with ${state.tool.replaceAll('_', ' ')}.`;
  }

  if (state.status === 'authentication_required') {
    return state.tool.startsWith('gmail')
      ? 'Your Gmail connection needs attention. Please reconnect your Google account so I can search your emails.'
      : 'Your Google connection needs attention. Please reconnect your Google account and try again.';
  }
  if (state.status === 'unauthorized') {
    return 'Your Google account is connected, but it does not have the permission needed for this lookup. Review the requested Google access and reconnect.';
  }
  if (state.status === 'failed') {
    return state.tool === 'gmail_search'
      ? "I couldn't complete the Gmail search. Please try again; if it continues, check your Google connection."
      : state.tool === 'calendar_lookup'
        ? "I couldn't retrieve your calendar events. Please try again; if it continues, check your Google connection."
        : `I couldn't complete the ${state.tool.replaceAll('_', ' ')} lookup. Please try again.`;
  }
  return undefined;
}

function containsUnsupportedAccessClaim(response: string) {
  return /\b(?:cannot|can't|unable to|don't|do not)(?:\s+have)?\s+(?:access|view|read|inspect|retrieve)\b|\bprivacy (?:concerns?|restrictions?|reasons?)\b/i.test(response);
}

function createGroundedDataFallback(
  results: unknown[],
  states: ToolExecutionState[],
  memoryMatches: OrchestratorState['memoryMatches'],
  analysis: ReturnType<typeof createContextualAnalysis>,
) {
  if (results.some((result) =>
    isRecord(result) &&
    (result.tool === 'gmail_search' || result.tool === 'calendar_lookup') &&
    result.success === true)) {
    return createContextualFallback(analysis);
  }
  if (memoryMatches.length > 0) {
    return `I found ${memoryMatches.length} relevant item${memoryMatches.length === 1 ? '' : 's'} in your saved context.`;
  }
  const successfulState = states.find(({ status }) => status === 'success' || status === 'partial');
  if (successfulState && 'resultCount' in successfulState) {
    return `I retrieved ${successfulState.resultCount} matching record${successfulState.resultCount === 1 ? '' : 's'} from ${successfulState.tool.replaceAll('_', ' ')}, but couldn't reliably summarize the result.`;
  }
  return undefined;
}

export async function generateSynthesis(
  dependencies: ResponseDependencies,
  state: OrchestratorState,
  options: SynthesisOptions = {},
) {
  const { request, flowId, flowStartedAt, timings, context, memoryMatches, toolList } = state;
  const { toolResult, rawToolResult, toolResults, rawToolResults } = options;
  const executionTrace = options.executionTrace ?? dependencies.executionTrace;
  const executionId = options.executionId ?? state.request.executionId;
  const providerResults = toolResults ?? (toolResult ? [toolResult] : []);
  const executionStates = deriveToolExecutionStates(providerResults);
  if (state.memorySearchRequested) {
    executionStates.push(memoryMatches.length === 0
      ? { tool: 'memory_search', status: 'success_empty', resultCount: 0 }
      : { tool: 'memory_search', status: 'success', resultCount: memoryMatches.length });
  }
  const analysis = createContextualAnalysis(request.message, providerResults, executionStates);
  const contextualAnalysis = JSON.stringify(analysis);
  if (executionId) {
    await executionTrace?.record(executionId, {
      stage: 'context_construction',
      status: 'completed',
      input: { memoryMatches: context, originalQuestion: request.message },
      output: {
        structuredAnalysis: analysis,
        toolResults: rawToolResults ?? (rawToolResult === undefined ? [] : [rawToolResult]),
      },
    });
  }
  const toolResultsForResponse = providerResults;
  const synthesisStartedAt = process.hrtime.bigint();
  logger.info({
    flowId,
    userId: request.userId,
    provider: dependencies.aiProvider.constructor.name,
    originalMessageReference: request.message.length,
    contextItemCount: context.length,
    toolResultCount: toolResults?.length ?? (toolResult ? 1 : 0),
    toolStatuses: toolResults?.map((result) => result.success ? 'succeeded' : 'failed') ??
      (toolResult ? [toolResult.success ? 'succeeded' : 'failed'] : []),
    executionStates: executionStates.map((executionState) => ({
      tool: executionState.tool,
      status: executionState.status,
      ...('resultCount' in executionState ? { resultCount: executionState.resultCount } : {}),
    })),
    analyzedFindingCount: analysis.findings.length,
    analysisContextLength: contextualAnalysis.length,
    requestTimestamp: new Date().toISOString(),
  }, 'ai.synthesis.started');
  if (executionId) {
    await executionTrace?.record(executionId, {
      stage: 'model_execution',
      status: 'started',
      input: {
        provider: dependencies.aiProvider.constructor.name,
        originalQuestion: request.message,
        structuredAnalysis: analysis,
      },
    });
  }
  let aiResponse: Awaited<ReturnType<AiProvider['generateReply']>> | undefined;
  try {
    const deterministicResponse = state.memorySearchRequested && memoryMatches.length === 0
      ? "I couldn't find anything relevant in your saved context."
      : createDeterministicToolResponse(toolResultsForResponse, executionStates, request.message);
    if (deterministicResponse) {
      aiResponse = {
        provider: 'tool-result',
        model: 'deterministic-state',
        content: deterministicResponse,
      };
    } else {
      aiResponse = await dependencies.aiProvider.generateReply({
        flowId,
        userId: request.userId,
        message: request.message,
        context,
        contextualAnalysis,
        trace: async (event) => {
          if (!executionId) return;
          await executionTrace?.record(executionId, {
            stage: event.stage,
            status: 'completed',
            input: event.input,
            output: event.output,
            durationMs: event.durationMs,
            metadata: { model: event.model, phase: 'synthesis' },
          });
        },
        ...(toolResult ? { toolResult } : {}),
        ...(toolResults && toolResults.length > 1 ? { toolResults } : {}),
        ...(executionStates.length ? { toolExecutionStates: executionStates } : {}),
      });
      if (containsUnsupportedAccessClaim(aiResponse.content) && executionStates.some(({ status }) =>
        status === 'success' || status === 'partial')) {
        const groundedFallback = createGroundedDataFallback(
          toolResultsForResponse,
          executionStates,
          memoryMatches,
          analysis,
        );
        if (groundedFallback) {
          aiResponse = {
            ...aiResponse,
            content: groundedFallback,
          };
          logger.warn({
            flowId,
            userId: request.userId,
            toolNames: executionStates.map(({ tool }) => tool),
          }, 'ai.synthesis.unsupported_access_claim_replaced');
        }
      }
    }
  } catch (error) {
    if (executionId) {
      await executionTrace?.record(executionId, {
        stage: 'model_execution',
        status: 'failed',
        error: error instanceof Error ? error.name : 'UnknownError',
      });
    }
    if (!aiResponse) throw new Error('Synthesis completed without a response.');
    timings.synthesisMs = elapsedMs(synthesisStartedAt);
    if (executionId) {
      await executionTrace?.record(executionId, {
        stage: 'model_execution',
        status: 'completed',
        durationMs: timings.synthesisMs,
        output: {
          provider: aiResponse.provider,
          model: aiResponse.model,
          response: aiResponse.content,
          fallbackUsed: aiResponse.provider.includes('fallback'),
        },
      });
    }
    logger.error({ flowId, userId: request.userId, durationMs: timings.synthesisMs, errorName: error instanceof Error ? error.name : 'UnknownError' }, 'ai.synthesis.failed');
    const fallbackResponse = createGroundedDataFallback(
      toolResultsForResponse,
      executionStates,
      memoryMatches,
      analysis,
    );
    if (fallbackResponse) {
      aiResponse = {
        provider: executionStates.some(({ tool }) => tool === 'gmail_search')
          ? 'gmail-fallback'
          : executionStates.some(({ tool }) => tool === 'calendar_lookup')
            ? 'calendar-fallback'
            : 'tool-fallback',
        model: 'context-aware-deterministic-summary',
        content: fallbackResponse,
      };
      logger.warn({
        flowId,
        userId: request.userId,
        toolResultCount: rawToolResults?.length ?? (rawToolResult ? 1 : 0),
        responseLength: fallbackResponse.length,
      }, 'ai.synthesis.fallback_used');
    } else {
      timings.totalMs = elapsedMs(flowStartedAt);
      logger.error({
        flowId,
        userId: request.userId,
        failedStage: 'synthesis',
        totalMs: timings.totalMs,
        timings,
      }, 'ai.request.failed');
      throw error;
    }
  }
  timings.synthesisMs = elapsedMs(synthesisStartedAt);
  logger.info({ flowId, userId: request.userId, provider: aiResponse.provider, model: aiResponse.model, durationMs: timings.synthesisMs, responseLength: aiResponse.content.length, succeeded: true, fallback: aiResponse.provider === 'calendar-fallback' }, 'ai.synthesis.completed');

  let deliveryStatus: 'not_requested' | 'accepted' | 'failed' = 'not_requested';
  let deliveryMessageId: string | undefined;
  if (request.phone && dependencies.whatsappService) {
    const deliveryStartedAt = process.hrtime.bigint();
    logger.info({ flowId, userId: request.userId, deliveryTarget: 'whatsapp', responseLength: aiResponse.content.length }, 'ai.delivery.started');
    try {
      const sent = await dependencies.whatsappService.sendTextMessage(request.phone, aiResponse.content) as { messages?: Array<{ id?: string }> };
      timings.deliveryMs = elapsedMs(deliveryStartedAt);
      deliveryMessageId = sent?.messages?.[0]?.id;
      deliveryStatus = 'accepted';
      logger.info({ flowId, userId: request.userId, durationMs: timings.deliveryMs, success: true, apiAcceptance: true, messageId: deliveryMessageId }, 'ai.delivery.completed');
    } catch (error) {
      timings.deliveryMs = elapsedMs(deliveryStartedAt);
      deliveryStatus = 'failed';
      logger.error({ flowId, userId: request.userId, durationMs: timings.deliveryMs, success: false, errorName: error instanceof Error ? error.name : 'UnknownError' }, 'ai.delivery.completed');
    }
  }

  timings.totalMs = elapsedMs(flowStartedAt);
  const executedTools = toolResults?.map((result) => result.tool) ?? (toolResult ? [toolResult.tool] : []);
  logger.info({ flowId, userId: request.userId, provider: aiResponse.provider, model: aiResponse.model, toolsExecuted: executedTools, toolsExecutedCount: executedTools.length, totalMs: timings.totalMs, timings, finalResponseLength: aiResponse.content.length, deliveryStatus, deliveryMessageId, workflowStatus: deliveryStatus === 'failed' ? 'failed' : 'succeeded' }, 'ai.request.completed');

  return {
    flowId,
    userId: request.userId,
    intent: toolResult?.tool ?? 'general-response',
    memoryMatches,
    toolResult: rawToolResults?.length === 1 ? rawToolResults[0] : rawToolResult ?? toolResult ?? null,
    ...(rawToolResults && rawToolResults.length > 1 ? { toolResults: rawToolResults } : {}),
    availableTools: toolList,
    response: aiResponse.content,
    provider: aiResponse.provider,
    model: aiResponse.model,
    generatedAt: new Date().toISOString(),
    timings,
    workflowStatus: deliveryStatus === 'failed' ? 'failed' : 'succeeded',
    deliveryStatus,
    deliveryMessageId,
  };
}

export function finishDirect(
  state: OrchestratorState,
  response: string,
  provider: string,
  model: string,
  toolResult?: unknown,
) {
  const { request, flowId, flowStartedAt, timings, memoryMatches, toolList } = state;
  timings.totalMs = elapsedMs(flowStartedAt);
  logger.info({ flowId, userId: request.userId, provider, model, toolsExecuted: [], toolsExecutedCount: 0, totalMs: timings.totalMs, timings, finalResponseLength: response.length, deliveryStatus: 'not_requested', workflowStatus: 'succeeded' }, 'ai.request.completed');
  return {
    flowId,
    userId: request.userId,
    intent: 'pending-or-clarification',
    memoryMatches,
    toolResult: toolResult ?? null,
    availableTools: toolList,
    response,
    provider,
    model,
    generatedAt: new Date().toISOString(),
    timings,
    workflowStatus: 'succeeded',
    deliveryStatus: 'not_requested',
  };
}
