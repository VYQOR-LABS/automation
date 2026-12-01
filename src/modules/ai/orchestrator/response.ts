import { logger } from '../../../lib/logger.js';
import { config } from '../../../config.js';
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
import { IntelligenceService } from '../../intelligence/intelligence.service.js';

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

function createCalendarFallback(
  rawToolResults: unknown[] | undefined,
  rawToolResult: unknown,
  message = '',
) {
  const results = rawToolResults ?? [rawToolResult];
  if (results.length !== 1) return undefined;
  for (const result of results) {
    if (!isRecord(result) || result.tool !== 'calendar_lookup' || result.success !== true) continue;
    if (!isRecord(result.data) || !Array.isArray(result.data.events)) continue;
    const events = result.data.events.filter(isRecord) as CalendarFallbackEvent[];
    const query = isRecord(result.data.query) ? result.data.query : {};
    const timeZone = typeof query.timeZone === 'string' ? query.timeZone : config.appTimeZone;
    const requestedPerson = new IntelligenceService().understand(message).requestedPerson;
    const personAvailabilityLimitation = requestedPerson
      ? ` I checked only the connected primary calendar, not a calendar verified as ${requestedPerson}'s, so this does not establish ${requestedPerson}'s availability.`
      : '';
    const period = typeof query.startDate === 'string'
      ? `date range ${query.startDate}${typeof query.endDate === 'string' && query.endDate !== query.startDate ? ` to ${query.endDate}` : ''}`
      : typeof query.period === 'string'
        ? query.period.replaceAll('_', ' ')
        : 'requested period';
    if (events.length === 0) {
      return `I couldn't find any calendar events in the requested period${period === 'requested period' ? '' : ` (${period})`}.${personAvailabilityLimitation}`;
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
    return `Here ${events.length === 1 ? 'is' : 'are'} your calendar event${events.length === 1 ? '' : 's'} for ${period}:\n${lines.join('\n')}${remaining > 0 ? `\n...and ${remaining} more.` : ''}${personAvailabilityLimitation}`;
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
  analysis: ReturnType<typeof createContextualAnalysis>,
) {
  if (
    results.length > 1 &&
    results.every((result) => isRecord(result) && result.success === false) &&
    states.length === results.length
  ) {
    const failures = states.map((state) => {
      const failedResult = results.find((result) =>
        isRecord(result) && result.tool === state.tool);
      const error = isRecord(failedResult) && isRecord(failedResult.error)
        ? failedResult.error
        : {};
      const stateErrorCode = 'errorCode' in state ? state.errorCode : undefined;
      const errorCode = typeof error.code === 'string' ? error.code : stateErrorCode;
      const errorMessage = typeof error.message === 'string' ? error.message : undefined;
      const source = state.tool === 'gmail_search'
        ? 'Gmail'
        : state.tool === 'calendar_lookup'
          ? 'Calendar'
          : state.tool.replaceAll('_', ' ');
      const reason = state.status === 'authentication_required'
        ? state.tool.startsWith('gmail')
          ? 'the Google connection needs attention; reconnect your Google account to search email'
          : 'the Google connection needs attention; reconnect your Google account'
        : state.status === 'unauthorized'
          ? 'the connected account does not have the permission needed for this lookup'
          : errorCode === 'DEPENDENCY_FAILED'
            ? errorMessage ?? 'a required lookup did not complete successfully'
            : errorCode === 'INVALID_ARGUMENTS' || errorCode === 'UNKNOWN_TOOL'
              ? errorMessage ?? 'the tool plan did not pass validation'
              : 'the lookup could not be completed';
      return `- ${source}: ${reason}.`;
    });
    return `I couldn't complete any of the requested lookups:\n${failures.join('\n')}`;
  }
  if (results.length !== 1 || states.length !== 1) return undefined;
  const result = results[0];
  const state = states[0];
  if (!state || !isRecord(result)) return undefined;

  if (
    state.tool === 'calendar_scheduling_lookup'
    && (result.success !== true || state.status === 'success_empty')
  ) {
    return createContextualFallback(analysis);
  }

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
      const retrieval = isRecord(result.data) && isRecord(result.data.retrieval)
        ? result.data.retrieval
        : {};
      const candidateCount = typeof retrieval.candidateCount === 'number'
        ? retrieval.candidateCount
        : 0;
      const rejectedCount = typeof retrieval.rejectedCount === 'number'
        ? retrieval.rejectedCount
        : 0;
      if (candidateCount > 0 && rejectedCount > 0) {
        return `I reviewed ${candidateCount} Gmail candidate${candidateCount === 1 ? '' : 's'}, but none were sufficiently relevant to the topics in your request.`;
      }
      const recent = /\b(?:recent|recently|lately|last\s+\d+\s+days?)\b/i.test(message)
        ? 'recent '
        : '';
      const sender = getRequestedSender(message);
      return `I couldn't find any ${recent}emails${sender ? ` from ${sender}` : ''} in your connected Gmail account.`;
    }
    if (state.tool === 'calendar_lookup') {
      return createCalendarFallback([result], undefined, message);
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

function dateKey(value: string) {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  const textualDate = /^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/.exec(value.trim()) ??
    /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(value.trim());
  const monthNames = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december',
  ];
  if (dateOnly) {
    const [, yearText, monthText, dayText] = dateOnly;
    const year = Number(yearText);
    const month = Number(monthText) - 1;
    const day = Number(dayText);
    const parsed = new Date(Date.UTC(year, month, day));
    if (
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month &&
      parsed.getUTCDate() === day
    ) {
      return parsed.toISOString().slice(0, 10);
    }
    return undefined;
  }
  if (textualDate) {
    const dayFirst = /^\d{1,2}/.test(value.trim());
    const day = Number(dayFirst ? textualDate[1] : textualDate[2]);
    const monthName = (dayFirst ? textualDate[2] : textualDate[1]).toLowerCase();
    const year = Number(textualDate[3]);
    const month = monthNames.findIndex((name) => name.startsWith(monthName));
    const parsed = new Date(Date.UTC(year, month, day));
    if (
      month >= 0 &&
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month &&
      parsed.getUTCDate() === day
    ) {
      return parsed.toISOString().slice(0, 10);
    }
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : undefined;
}

function validateSynthesisResponse(
  response: string,
  originalQuestion: string,
  analysis: ReturnType<typeof createContextualAnalysis>,
) {
  const nonEmpty = response.trim().length > 0;
  const citationRequested = /\b(?:cite|citation|citations)\b/i.test(originalQuestion);
  const emailFindings = analysis.findings.filter(({ tool }) => tool === 'gmail_search');
  const responseDates = [
    ...response.matchAll(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})\b/g),
  ].map(([value]) => dateKey(value)).filter((value): value is string => Boolean(value));
  const uncitedSubjects = citationRequested
    ? emailFindings
      .filter(({ subject }) => subject && !response.toLowerCase().includes(subject.toLowerCase()))
      .map(({ subject }) => subject!)
    : [];
  const uncitedDates = citationRequested
    ? emailFindings
      .filter(({ subject, receivedAtIso, receivedAt }) => {
        if (!subject || !response.toLowerCase().includes(subject.toLowerCase())) return false;
        const sourceDate = receivedAtIso
          ? dateKey(receivedAtIso)
          : receivedAt
            ? dateKey(receivedAt)
            : undefined;
        return sourceDate !== undefined && !responseDates.includes(sourceDate);
      })
      .map(({ subject }) => subject!)
    : [];
  const crossSourceRequest = analysis.retrievalScope.some(({ tool }) => tool === 'gmail_search') &&
    analysis.retrievalScope.some(({ tool }) => tool === 'calendar_lookup');
  const crossSourceConclusionSupported = !crossSourceRequest ||
    (analysis.relationships.length > 0
      ? analysis.relationships.some(({ emailSubject, calendarEventSubject }) =>
          response.toLowerCase().includes(emailSubject.toLowerCase()) &&
          response.toLowerCase().includes(calendarEventSubject.toLowerCase()) &&
          /\b(?:because|evidence|match|related|connection|linked|connected)\b/i.test(response))
      : /\b(?:no clear (?:email[- ]calendar )?connection|could(?: not|n't) (?:complete|establish|determine|find)|unable to (?:establish|confirm|find|determine)|no matching (?:event|email)|not enough evidence)\b/i.test(response));
  const schedulingData = analysis.scheduling;
  const schedulingConclusionSupported = !schedulingData ||
    isSchedulingConclusionSupported(response, schedulingData);
  return {
    valid: nonEmpty && uncitedSubjects.length === 0 && uncitedDates.length === 0 &&
      crossSourceConclusionSupported && schedulingConclusionSupported,
    checks: {
      nonEmpty,
      originalQuestionPreserved: true,
      unrelatedMessagesExcluded: emailFindings.every(({ relevanceClassification }) =>
        relevanceClassification !== 'unrelated'),
      citationRequested,
      uncitedSubjects,
      uncitedDates,
      crossSourceConclusionSupported,
      schedulingConclusionSupported,
    },
  };
}

function isSchedulingConclusionSupported(
  response: string,
  scheduling: Record<string, unknown>,
) {
  const retrieval = isRecord(scheduling.retrieval) ? scheduling.retrieval : {};
  if (retrieval.historicalStatus === 'failed' || retrieval.availabilityStatus === 'failed') {
    return /\b(?:failed|could(?: not|n't)|unable to|can't|cannot)\b/i.test(response);
  }
  const slots = Array.isArray(scheduling.candidateSlots)
    ? scheduling.candidateSlots.filter(isRecord)
    : [];
  if (slots.length > 0) {
    return slots.some((slot) => {
      if (typeof slot.date !== 'string' || typeof slot.time !== 'string') return false;
      const [hour, minute] = slot.time.split(':').map(Number);
      const date = new Date(`${slot.date}T12:00:00.000Z`);
      const formattedDate = new Intl.DateTimeFormat('en', {
        weekday: 'long',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(date);
      const hour12 = hour! % 12 || 12;
      const suffix = hour! < 12 ? 'AM' : 'PM';
      const formattedTime = `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
      const dateAndTimeIncluded = response.includes(formattedDate) &&
        response.includes(formattedTime) ||
        response.includes(slot.date) &&
        (response.includes(slot.time) || response.includes(formattedTime));
      return dateAndTimeIncluded && /\b(?:available|free|slot|clear|conflict-free)\b/i.test(response);
    });
  }
  if (typeof scheduling.observedDurationMinutes !== 'number') {
    return /\b(?:duration|how long)\b/i.test(response);
  }
  return /\b(?:no|couldn't find|could not find|unable to find)\b.{0,80}\b(?:available|free|conflict-free)\b/i.test(response);
}

function createGroundedDataFallback(
  results: unknown[],
  states: ToolExecutionState[],
  memoryMatches: OrchestratorState['memoryMatches'],
  analysis: ReturnType<typeof createContextualAnalysis>,
) {
  if (results.some((result) =>
    isRecord(result) &&
    (result.tool === 'gmail_search' ||
      result.tool === 'calendar_lookup' ||
      result.tool === 'calendar_scheduling_lookup') &&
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
      stage: 'retrieval_result_analysis',
      status: 'completed',
      input: { toolResults: rawToolResults ?? (rawToolResult === undefined ? [] : [rawToolResult]) },
      output: analysis,
      metadata: {
        findingCount: analysis.findings.length,
        originalQuestion: request.message,
      },
    });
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
      :       createDeterministicToolResponse(
        toolResultsForResponse,
        executionStates,
        request.message,
        analysis,
      );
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
            metadata: {
              provider: dependencies.aiProvider.constructor.name,
              model: event.model,
              phase: 'synthesis',
            },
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
    timings.synthesisMs = elapsedMs(synthesisStartedAt);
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
  if (!aiResponse) {
    throw new Error('Synthesis completed without a response.');
  }
  const initialResponseValidation = validateSynthesisResponse(
    aiResponse.content,
    request.message,
    analysis,
  );
  let responseValidation = initialResponseValidation;
  let responseReplaced = false;
  if (!responseValidation.valid) {
    const groundedResponse = createContextualFallback(analysis);
    responseValidation = validateSynthesisResponse(
      groundedResponse,
      request.message,
      analysis,
    );
    if (!responseValidation.valid) {
      throw new Error(`The generated response did not pass source and content validation: ${JSON.stringify(responseValidation.checks)}`);
    }
    aiResponse = {
      provider: executionStates.some(({ tool }) => tool === 'gmail_search')
        ? 'gmail-fallback'
        : 'tool-fallback',
      model: 'validated-contextual-fallback',
      content: groundedResponse,
    };
    responseReplaced = true;
    logger.warn({
      flowId,
      userId: request.userId,
      validationChecks: initialResponseValidation.checks,
    }, 'ai.synthesis.response_replaced_after_validation');
  }
  timings.synthesisMs = elapsedMs(synthesisStartedAt);
  if (executionId) {
    await executionTrace?.record(executionId, {
      stage: 'response_validation',
      status: 'completed',
      input: { generatedResponse: aiResponse.content },
      output: {
        ...responseValidation,
        replaced: responseReplaced,
        initialValidation: initialResponseValidation,
        provider: aiResponse.provider,
        model: aiResponse.model,
        fallbackUsed: aiResponse.provider.includes('fallback'),
      },
      metadata: { responseLength: aiResponse.content.length },
    });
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
