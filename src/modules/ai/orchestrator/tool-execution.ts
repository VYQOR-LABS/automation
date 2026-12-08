import { logger } from '../../../lib/logger.js';
import { config } from '../../../config.js';
import { isPendingMeetingTimeProposal } from '../booking-fields.js';
import {
  getRelativeCalendarDateRange,
  resolveWeekdayCalendarDate,
} from '../../google/calendar/time-range.js';
import { randomUUID } from 'node:crypto';
import type { ApprovalService } from '../../tools/approval.service.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { AiPlannedTool } from '../provider.js';
import type { OrchestratorRequest, OrchestratorTimings, ProviderToolResult } from './types.js';
import {
  summarizeToolArguments,
  validateToolPlan,
  type ToolPlanFailure,
} from './tool-plan-validation.js';
import { elapsedMs, isStructuredToolResult } from './utils.js';
import type { ExecutionTraceRecorder } from '../../observability/execution-trace.service.js';

type ToolExecutionOptions = {
  request: OrchestratorRequest;
  flowId: string;
  timings: OrchestratorTimings;
  toolList: ReturnType<ToolRegistry['list']>;
  toolRegistry: ToolRegistry;
  approvalService: ApprovalService;
  selectedTools: AiPlannedTool[];
  executionId: string;
  resolveUserTimeZone?: (userId: string) => Promise<string | undefined>;
  executionTrace?: ExecutionTraceRecorder;
};

function configuredModel() {
  return config.aiProvider === 'ollama'
    ? config.ollamaModel
    : config.aiProvider === 'groq'
      ? config.groqAiModel
      : config.openAiModel;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type ToolExecutionResult =
  | { valid: false; reason: 'plan' | 'dependencies' }
  | {
      valid: true;
      providerToolResults: ProviderToolResult[];
      rawToolResults: unknown[];
      pendingApproval?: string;
    };

type ExecutionOutcome = {
  provider: ProviderToolResult;
  raw: unknown;
};

function validIanaTimeZone(value: string | undefined): value is string {
  if (!value?.trim()) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format(new Date());
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

function localDateString(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function isValidCalendarDate(value: string | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function getRelativeCalendarDate(message: string, timeZone: string, now = new Date()) {
  const weekdayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const nextWeekday = /\bnext\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.exec(message);
  if (nextWeekday?.[1]) {
    const currentDate = localDateString(now, timeZone);
    const [year, month, day] = currentDate.split('-').map(Number);
    const currentWeekday = new Date(Date.UTC(year!, month! - 1, day!)).getUTCDay();
    const targetWeekday = weekdayNames.indexOf(nextWeekday[1].toLowerCase());
    const daysAhead = (targetWeekday - currentWeekday + 7) % 7 || 7;
    const target = new Date(Date.UTC(year!, month! - 1, day! + daysAhead));
    return target.toISOString().slice(0, 10);
  }

  const relativeHours = /\bin\s+(two|three|four|five|six|seven|eight|nine|ten|\d+)\s+hours?\b/i.exec(message);
  if (relativeHours?.[1]) {
    const words: Record<string, number> = {
      one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    };
    const hours = words[relativeHours[1].toLowerCase()] ?? Number(relativeHours[1]);
    if (Number.isSafeInteger(hours) && hours > 0) {
      return localDateString(new Date(now.getTime() + hours * 60 * 60 * 1000), timeZone);
    }
  }

  if (
    /\b(?:today|tomorrow|yesterday|this weekend|this week|next week|last week|this month|next month|last month)\b/i.test(message)
  ) {
    return undefined;
  }

  if (
    /\b(?:at|around|about|by)\s+\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b/i.test(message) ||
    /\b(?:noon|midday|midnight)\b/i.test(message) ||
    /\bbetween\s+(?:\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?|noon|midnight)\s+and\s+(?:\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?|noon|midnight)\b/i.test(message)
  ) {
    return localDateString(now, timeZone);
  }
  return undefined;
}

export function resolveCalendarScope(
  message: string,
  arguments_: Record<string, unknown>,
  timeZone: string,
  now = new Date(),
  contextDate?: string,
) {
  const resolved = { ...arguments_ };
  const adjustments: string[] = [];
  const validPeriods = new Set([
    'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight', 'tomorrow',
    'this_week', 'this_weekend', 'next_week', 'last_week', 'this_month', 'last_month',
    'next_month', 'upcoming',
  ]);
  const isoDates = [...message.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)]
    .map(([date]) => date);
  const mentionedDates = isoDates.length > 0 ? isoDates : extractNamedCalendarDates(message);

  if ('requiresFullContent' in resolved) {
    delete resolved.requiresFullContent;
    adjustments.push('removed_tool_metadata:requiresFullContent');
  }
  if ('maxResults' in resolved) {
    delete resolved.maxResults;
    adjustments.push('removed_gmail_only_argument:maxResults');
  }

  const weekdayDate = resolveWeekdayCalendarDate(message, timeZone, now);
  const relativeRange = getRelativeCalendarDateRange(message, timeZone, now);
  if (mentionedDates.length > 0) {
    if (resolved.startDate !== mentionedDates[0] || resolved.endDate !== mentionedDates[1]) {
      adjustments.push('replaced_planner_dates_with_user_dates');
    }
    resolved.startDate = mentionedDates[0];
    if (mentionedDates[1]) resolved.endDate = mentionedDates[1];
    else delete resolved.endDate;
    delete resolved.period;
  } else if (weekdayDate) {
    if (resolved.startDate !== weekdayDate || resolved.endDate !== weekdayDate) {
      adjustments.push('resolved_weekday_in_requested_week_to_exact_date');
    }
    resolved.startDate = weekdayDate;
    resolved.endDate = weekdayDate;
    delete resolved.period;
  } else if (relativeRange) {
    resolved.startDate = relativeRange.startDate;
    resolved.endDate = relativeRange.endDate;
    delete resolved.period;
    adjustments.push('resolved_relative_time_to_local_date_range');
  } else {
    if ('startDate' in resolved || 'endDate' in resolved) {
      delete resolved.startDate;
      delete resolved.endDate;
      adjustments.push('removed_unrequested_date_range');
    }

    const relativeDate = getRelativeCalendarDate(message, timeZone);
    const requestedPeriod = /\bthis weekend\b/i.test(message) ? 'this_weekend'
      : /\bthis morning\b/i.test(message) ? 'this_morning'
        : /\bthis afternoon\b/i.test(message) ? 'this_afternoon'
          : /\btonight\b/i.test(message) ? 'tonight'
            : /\byesterday\b/i.test(message) ? 'yesterday'
              : /\btomorrow\b/i.test(message) ? 'tomorrow'
                : /\bnext week\b/i.test(message) ? 'next_week'
                  : /\blast week\b/i.test(message) ? 'last_week'
                    : /\bthis week\b/i.test(message) ? 'this_week'
                      : /\bnext month\b/i.test(message) ? 'next_month'
                        : /\blast month\b/i.test(message) ? 'last_month'
                          : /\bthis month\b/i.test(message) ? 'this_month'
                            : /\btoday\b/i.test(message) ? 'today'
                              : /\b(?:closest|nearest|upcoming)\b/i.test(message) ? 'upcoming'
                                : undefined;
    const hasNewDateReference =
      /\b(?:today|tomorrow|yesterday|this weekend|this week|next week|last week|this month|next month|last month)\b/i
        .test(message);
    if (isValidCalendarDate(contextDate) && !hasNewDateReference && !requestedPeriod) {
      resolved.startDate = contextDate;
      resolved.endDate = contextDate;
      delete resolved.period;
      adjustments.push('used_pending_booking_date');
    } else if (relativeDate) {
      resolved.startDate = relativeDate;
      resolved.endDate = relativeDate;
      delete resolved.period;
      adjustments.push('resolved_relative_time_to_local_date');
    } else if (requestedPeriod) {
      if (resolved.period !== requestedPeriod) {
        adjustments.push(`period:${String(resolved.period ?? 'omitted')}->${requestedPeriod}`);
      }
      resolved.period = requestedPeriod;
    } else if (/\brecent\b|\blast 30 (?:calendar )?days\b/i.test(message)) {
      const end = new Date();
      const start = new Date(`${localDateString(end, timeZone)}T00:00:00.000Z`);
      start.setUTCDate(start.getUTCDate() - 29);
      resolved.startDate = start.toISOString().slice(0, 10);
      resolved.endDate = localDateString(end, timeZone);
      delete resolved.period;
      adjustments.push('mapped_recent_to_last_30_days');
    } else if (typeof resolved.period !== 'string' || !validPeriods.has(resolved.period)) {
      if (resolved.period !== undefined) adjustments.push('removed_unsupported_planner_period');
      delete resolved.period;
    }
  }

  if (typeof resolved.q === 'string') {
    const genericCalendarTerms = new Set([
      'a', 'an', 'and', 'appointment', 'appointments', 'calendar', 'commitment',
      'commitments', 'event', 'events', 'from', 'in', 'is', 'meeting', 'meetings',
      'my', 'of', 'or', 'related', 'scheduled', 'task', 'tasks', 'the', 'to',
      'upcoming',
    ]);
    const queryTerms = resolved.q.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    if (queryTerms.length === 0 || queryTerms.every((term) => genericCalendarTerms.has(term))) {
      adjustments.push(queryTerms.length === 0 ? 'removed_empty_query' : 'removed_non_specific_query');
      delete resolved.q;
    }
  }
  return { arguments: resolved, adjustments };
}

export function resolveSchedulingScope(
  message: string,
  arguments_: Record<string, unknown>,
  timeZone: string,
  now = new Date(),
) {
  const resolved = { ...arguments_ };
  const adjustments: string[] = [];
  const weekdayDate = resolveWeekdayCalendarDate(message, timeZone, now);
  if (weekdayDate) {
    if (resolved.date !== weekdayDate || resolved.period !== undefined) {
      adjustments.push('resolved_weekday_in_requested_week_to_exact_date');
    }
    resolved.date = weekdayDate;
    delete resolved.period;
  }
  return { arguments: resolved, adjustments };
}

function extractNamedCalendarDates(message: string) {
  const monthNumbers: Record<string, number> = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12,
  };
  const matches = [...message.matchAll(
    /\b(january|february|march|april|may|june|july|august|september|sept|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/gi,
  )];
  if (matches.length === 0) return [];
  const sharedYear = matches.find(([, , , year]) => year)?.[3];
  const defaultYear = sharedYear ? Number(sharedYear) : new Date().getFullYear();
  return matches.slice(0, 2).map(([_, monthName, dayText, yearText]) => {
    const month = monthNumbers[monthName!.toLowerCase()];
    const day = Number(dayText);
    const year = Number(yearText ?? defaultYear);
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  });
}

function getExplicitTimeZone(message: string) {
  const labeled = /\b(?:time\s*zone|timezone)\s*(?:is|to|in|:)?\s*([^,.!?;]+)/i.exec(message);
  if (labeled?.[1]) {
    const value = labeled[1].trim().replace(/^["']|["']$/g, '');
    if (/\b(?:my|your|the)?\s*local\b/i.test(value)) return undefined;
    return { value, valid: validIanaTimeZone(value) };
  }
  const identifier = /\b(?:[A-Za-z_+-]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*|UTC)\b/g;
  for (const [value] of message.matchAll(identifier)) {
    if (validIanaTimeZone(value)) return { value, valid: true };
  }
  return undefined;
}

async function resolveCalendarTimeZone(
  userId: string,
  message: string,
  resolver?: (userId: string) => Promise<string | undefined>,
) {
  const explicit = getExplicitTimeZone(message);
  if (explicit) {
    return explicit.valid
      ? { timeZone: explicit.value, source: 'user_request' as const }
      : { error: 'The explicitly requested time zone must be a valid IANA identifier.' };
  }

  let preference: string | undefined;
  let preferenceError: string | undefined;
  if (resolver) {
    try {
      preference = await resolver(userId);
    } catch (error) {
      preferenceError = error instanceof Error ? error.name : 'UnknownError';
      logger.warn({
        userId,
        errorName: preferenceError,
        fallbackTimeZone: config.appTimeZone,
      }, 'ai.calendar.timezone_preference.failed');
    }
  }
  if (validIanaTimeZone(preference) && !(preference === 'UTC' && config.appTimeZone !== 'UTC')) {
    return {
      timeZone: preference,
      source: 'user_preference' as const,
      ...(preferenceError ? { preferenceError } : {}),
    };
  }
  if (preference && !(preference === 'UTC' && config.appTimeZone !== 'UTC')) {
    preferenceError = 'InvalidUserTimeZonePreference';
    logger.warn({
      userId,
      errorCode: preferenceError,
      fallbackTimeZone: config.appTimeZone,
    }, 'ai.calendar.timezone_preference.invalid');
  }
  return {
    timeZone: config.appTimeZone,
    source: 'application_config' as const,
    ...(preferenceError ? { preferenceError } : {}),
  };
}

function filterGmailDebugData(tool: string, data: unknown) {
  if (
    tool !== 'gmail_search' ||
    typeof data !== 'object' ||
    data === null ||
    Array.isArray(data)
  ) return data;
  const providerData = { ...(data as Record<string, unknown>) };
  const messageIds = new Set(
    (Array.isArray(providerData.messages) ? providerData.messages : [])
      .filter((message) =>
        typeof message === 'object' && message !== null && 'id' in message)
      .map((message) => String((message as { id: unknown }).id)),
  );
  if (Array.isArray(providerData.rankedMatches)) {
    providerData.rankedMatches = providerData.rankedMatches.filter((match) =>
      typeof match === 'object' && match !== null && 'id' in match &&
      messageIds.has(String((match as { id: unknown }).id)));
  }
  return providerData;
}

export async function executePlannedTools(options: ToolExecutionOptions): Promise<ToolExecutionResult> {
  const {
    request,
    flowId,
    timings,
    toolList,
    toolRegistry,
    approvalService,
    selectedTools,
    executionId,
    resolveUserTimeZone,
    executionTrace,
  } = options;
  logger.info({
    flowId,
    userId: request.userId,
    provider: config.aiProvider,
    model: configuredModel(),
    selectedToolCount: selectedTools.length,
    selectedToolNames: selectedTools.map(({ name }) => name),
  }, 'ai.tool.plan_validation.started');
  const validationStartedAt = process.hrtime.bigint();
  const toolCallIds = new Map(selectedTools.map(({ name }) => [name, randomUUID()]));
  const crossSourceTools = new Set([
    'calendar_lookup',
    'calendar_scheduling_lookup',
    'gmail_search',
  ]);
  const selectedToolNames = new Set(selectedTools.map(({ name }) => name));
  const removedDependencies: Array<{ tool: string; dependency: string }> = [];
  const calendarArgumentResolutions: Array<{
    input: Record<string, unknown>;
    output: Record<string, unknown>;
  }> = [];
  const explicitTimeZone = getExplicitTimeZone(request.message);
  const pendingBookingDate =
    isPendingMeetingTimeProposal(
      request.message,
      request.bookingState,
      request.conversationHistory,
    )
      ? request.bookingState?.date ?? undefined
      : undefined;
  const calendarTimeZone = selectedTools.some(({ name }) =>
    name === 'calendar_lookup' || name === 'calendar_scheduling_lookup')
    ? await resolveCalendarTimeZone(request.userId, request.message, resolveUserTimeZone)
    : undefined;
  if (calendarTimeZone) {
    await executionTrace?.record(executionId, {
      stage: 'calendar_timezone_resolution',
      status: calendarTimeZone.error ? 'failed' : 'completed',
      output: {
        ...(calendarTimeZone.timeZone ? { timeZone: calendarTimeZone.timeZone } : {}),
        source: calendarTimeZone.source,
        ...(calendarTimeZone.error ? { error: calendarTimeZone.error } : {}),
        ...('preferenceError' in calendarTimeZone && calendarTimeZone.preferenceError
          ? { preferenceError: calendarTimeZone.preferenceError }
          : {}),
        ...(explicitTimeZone ? { explicitRequestValueValid: explicitTimeZone.valid } : {}),
      },
    });
  }
  const independentLookupPlan = selectedTools.map((tool) => {
    const withResolvedTimeZone = (
      tool.name === 'calendar_lookup' || tool.name === 'calendar_scheduling_lookup'
    ) && calendarTimeZone
      ? {
          ...tool,
          arguments: {
            ...tool.arguments,
            ...(calendarTimeZone.timeZone
              ? { timeZone: calendarTimeZone.timeZone }
              : explicitTimeZone
                ? { timeZone: explicitTimeZone.value }
                : {}),
          },
        }
      : tool;
    const calendarScope = withResolvedTimeZone.name === 'calendar_lookup'
      ? resolveCalendarScope(
          request.message,
          withResolvedTimeZone.arguments,
          calendarTimeZone?.timeZone ?? config.appTimeZone,
          new Date(),
          pendingBookingDate,
        )
      : withResolvedTimeZone.name === 'calendar_scheduling_lookup'
        ? resolveSchedulingScope(
            request.message,
            withResolvedTimeZone.arguments,
            calendarTimeZone?.timeZone ?? config.appTimeZone,
          )
      : undefined;
    const withResolvedArguments = calendarScope
      ? { ...withResolvedTimeZone, arguments: calendarScope.arguments }
      : withResolvedTimeZone;
    if (calendarScope?.adjustments.length) {
      calendarArgumentResolutions.push({
        input: { arguments: tool.arguments, originalRequest: request.message },
        output: {
          arguments: calendarScope.arguments,
          adjustments: calendarScope.adjustments,
        },
      });
    }
    if (!crossSourceTools.has(withResolvedArguments.name) || !withResolvedArguments.dependsOn?.length) return withResolvedArguments;
    const dependsOn = withResolvedArguments.dependsOn.filter((dependency) => {
      const isIndependentSourceLookup =
        crossSourceTools.has(dependency) &&
        dependency !== withResolvedArguments.name &&
        selectedToolNames.has(dependency);
      if (isIndependentSourceLookup) {
        removedDependencies.push({ tool: withResolvedArguments.name, dependency });
        return false;
      }
      return true;
    });
    return { ...withResolvedArguments, dependsOn };
  });
  for (const resolution of calendarArgumentResolutions) {
    await executionTrace?.record(executionId, {
      stage: 'calendar_argument_resolution',
      status: 'completed',
      ...resolution,
    });
  }
  if (removedDependencies.length > 0) {
    logger.warn({
      flowId,
      userId: request.userId,
      removedDependencies,
      reason: 'cross_source_lookups_are_independent',
    }, 'ai.tool.plan_dependencies.normalized');
  }
  const validation = validateToolPlan({
    flowId,
    userId: request.userId,
    toolList,
    toolRegistry,
    selectedTools: independentLookupPlan,
  });
  if (!validation.valid) {
    logger.error({
      flowId,
      provider: config.aiProvider,
      model: configuredModel(),
      validationReason: validation.reason,
      validationCode: validation.code,
      failedRule: validation.failedRule,
      invalidToolNames: validation.invalidToolNames,
      toolCalls: validation.failures.map(({ tool, code, argumentIssues }) => ({
        tool,
        toolCallId: tool ? toolCallIds.get(tool) : undefined,
        code,
        ...(tool
          ? summarizeToolArguments(
              independentLookupPlan.find(({ name }) => name === tool)?.arguments ?? {},
            )
          : {}),
        argumentIssues,
      })),
    }, 'ai.tool.plan_validation.failed');
    await executionTrace?.record(executionId, {
      stage: 'tool_plan_validation',
      status: 'failed',
      durationMs: elapsedMs(validationStartedAt),
      input: {
        rejectedPlan: selectedTools.map(({ name, arguments: args, dependsOn }) => ({
          name,
          ...summarizeToolArguments(args),
          ...(dependsOn ? { dependencies: dependsOn } : {}),
        })),
      },
      output: {
        status: 'rejected',
        reason: validation.reason,
        code: validation.code,
        failedRule: validation.failedRule,
        explanation: validation.explanation,
        failures: validation.failures,
        invalidToolNames: validation.invalidToolNames,
      },
    });
    return {
      valid: false,
      reason: validation.reason === 'invalid_dependencies' ||
        validation.reason === 'dependency_cycle'
        ? 'dependencies'
        : 'plan',
    };
  }
  const { executionPlan } = validation;
  const validationFailures = validation.failures;
  const failuresByTool = new Map(
    validationFailures
      .filter((failure): failure is ToolPlanFailure & { tool: string } => Boolean(failure.tool))
      .map((failure) => [failure.tool, failure]),
  );
  const validToolNames = new Set(executionPlan.map(({ name }) => name));
  const toolValidationStates = selectedTools.map((tool) => {
    const failure = failuresByTool.get(tool.name);
    return failure
      ? {
          tool: tool.name,
          validationStatus: 'invalid',
          executionStatus: 'skipped',
          code: failure.code,
          failedRule: failure.failedRule,
          explanation: failure.explanation,
          ...(failure.argumentIssues ? { argumentIssues: failure.argumentIssues } : {}),
        }
      : {
          tool: tool.name,
          validationStatus: validToolNames.has(tool.name) ? 'valid' : 'invalid',
          executionStatus: 'pending',
        };
  });
  logger.info({
    flowId,
    userId: request.userId,
    validatedToolCount: executionPlan.length,
    validatedToolNames: executionPlan.map(({ name }) => name),
    rejectedToolCount: validationFailures.length,
    rejectedTools: validationFailures.map(({ tool, code, explanation }) => ({ tool, code, explanation })),
  }, validationFailures.length > 0
    ? 'ai.tool.plan_validation.partially_succeeded'
    : 'ai.tool.plan_validation.succeeded');
  await executionTrace?.record(executionId, {
    stage: 'tool_plan_validation',
    status: validationFailures.length > 0 ? 'failed' : 'completed',
    durationMs: elapsedMs(validationStartedAt),
    input: {
      proposedPlan: selectedTools.map(({ name, arguments: args, dependsOn }) => ({
        name,
        ...summarizeToolArguments(args),
        ...(dependsOn ? { dependencies: dependsOn } : {}),
      })),
    },
    output: {
      status: validationFailures.length > 0 ? 'partially_validated' : 'validated',
      plan: executionPlan.map(({ name, arguments: args, dependsOn }) => ({
        name,
        ...summarizeToolArguments(args),
        ...(dependsOn ? { dependencies: dependsOn } : {}),
      })),
      toolStatuses: toolValidationStates,
      failures: validationFailures,
      ...(removedDependencies.length > 0 ? { removedDependencies } : {}),
    },
  });

  const outcomes = new Map<string, ExecutionOutcome>();
  let pendingApproval: string | undefined;
  for (const tool of selectedTools) {
    const failure = failuresByTool.get(tool.name);
    if (!failure) {
      await executionTrace?.record(executionId, {
        stage: `tool_validation:${tool.name}`,
        status: 'completed',
        input: { arguments: independentLookupPlan.find(({ name }) => name === tool.name)?.arguments },
        output: { tool: tool.name, validationStatus: 'valid', executionStatus: 'pending' },
      });
      continue;
    }
    const raw = {
      tool: tool.name,
      success: false,
      validationStatus: 'invalid',
      error: { code: failure.code, message: failure.explanation },
    };
    outcomes.set(tool.name, {
      provider: {
        tool: tool.name,
        success: false,
        error: { code: failure.code, message: failure.explanation },
      },
      raw,
    });
    await executionTrace?.record(executionId, {
      stage: `tool_validation:${tool.name}`,
      status: 'failed',
      input: summarizeToolArguments(
        independentLookupPlan.find(({ name }) => name === tool.name)?.arguments ?? {},
      ),
      output: {
        tool: tool.name,
        validationStatus: 'invalid',
        executionStatus: 'skipped',
        code: failure.code,
        failedRule: failure.failedRule,
        explanation: failure.explanation,
        ...(failure.argumentIssues ? { argumentIssues: failure.argumentIssues } : {}),
      },
    });
    await executionTrace?.record(executionId, {
      stage: `tool:${tool.name}`,
      status: 'skipped',
      output: {
        tool: tool.name,
        validationStatus: 'invalid',
        executionStatus: 'skipped',
        code: failure.code,
        explanation: failure.explanation,
      },
    });
  }
  const remaining = new Map(executionPlan.map((tool) => [tool.name, tool]));
  while (remaining.size > 0) {
    const ready = [...remaining.values()]
      .filter((tool) => (tool.dependsOn ?? []).every((dependency) => outcomes.has(dependency)))
      .sort((left, right) => (left.priority ?? Number.MAX_SAFE_INTEGER) - (right.priority ?? Number.MAX_SAFE_INTEGER));
    if (ready.length === 0) {
      logger.error({ flowId, userId: request.userId, remainingTools: [...remaining.keys()] }, 'ai.planning.validation_failed');
      return { valid: false, reason: 'dependencies' };
    }

    const batch = await Promise.all(ready.map(async (plannedTool): Promise<[string, ExecutionOutcome]> => {
      const failedDependency = plannedTool.dependsOn?.find((dependency) =>
        !outcomes.get(dependency)?.provider.success);
      if (failedDependency) {
        const errorMessage = `Required tool ${failedDependency} did not complete successfully.`;
        const failure = {
          tool: plannedTool.name,
          success: false,
          error: { code: 'DEPENDENCY_FAILED', message: errorMessage },
        };
        await executionTrace?.record(executionId, {
          stage: `tool_execution:${plannedTool.name}`,
          status: 'skipped',
          output: {
            tool: plannedTool.name,
            validationStatus: 'valid',
            executionStatus: 'skipped',
            code: 'DEPENDENCY_FAILED',
            explanation: errorMessage,
          },
        });
        return [plannedTool.name, { provider: failure, raw: failure }];
      }

      const approvalStartedAt = process.hrtime.bigint();
      await executionTrace?.record(executionId, {
        stage: 'approval_check',
        status: 'started',
        input: { tool: plannedTool.name, arguments: plannedTool.arguments },
      });
      const evaluation = await approvalService.evaluate({
        userId: request.userId,
        toolName: plannedTool.name,
        payload: plannedTool.arguments,
      });
      timings.approvalMs += elapsedMs(approvalStartedAt);
      logger.info({ flowId, userId: request.userId, tool: plannedTool.name, approvalStatus: evaluation.status, durationMs: timings.approvalMs }, 'ai.approval.completed');
      await executionTrace?.record(executionId, {
        stage: 'approval_check',
        status: 'completed',
        durationMs: elapsedMs(approvalStartedAt),
        output: { tool: plannedTool.name, status: evaluation.status, approved: evaluation.approved },
      });
      if (!evaluation.approved) {
        const approval = {
          tool: plannedTool.name,
          success: false,
          approvalRequired: true,
          approvalStatus: evaluation.status,
          approvalId: 'approvalId' in evaluation ? evaluation.approvalId : undefined,
          message: evaluation.message,
        };
        pendingApproval ??= evaluation.message;
        await executionTrace?.record(executionId, {
          stage: `tool_execution:${plannedTool.name}`,
          status: 'skipped',
          output: {
            tool: plannedTool.name,
            validationStatus: 'valid',
            executionStatus: 'pending_approval',
            code: evaluation.status.toUpperCase(),
            explanation: evaluation.message,
          },
        });
        return [plannedTool.name, {
          provider: {
            tool: plannedTool.name,
            success: false,
            error: evaluation.message ?? 'Approval is required before execution.',
          },
          raw: approval,
        }];
      }

      const toolStartedAt = process.hrtime.bigint();
      const toolCallId = toolCallIds.get(plannedTool.name);
      await executionTrace?.record(executionId, {
        stage: `tool:${plannedTool.name}`,
        status: 'started',
        input: { arguments: plannedTool.arguments, dependencies: plannedTool.dependsOn ?? [] },
        metadata: { toolCallId, provider: config.aiProvider, model: configuredModel() },
      });
      logger.info({
        flowId,
        userId: request.userId,
        provider: config.aiProvider,
        model: configuredModel(),
        tool: plannedTool.name,
        toolCallId,
        registryExecutionStarted: true,
        executionStartTimestamp: new Date().toISOString(),
        argumentKeys: Object.keys(plannedTool.arguments),
        queryLength: typeof plannedTool.arguments.query === 'string'
          ? plannedTool.arguments.query.length
          : undefined,
      }, 'ai.tool.execution.started');
      let raw: unknown;
      let providerResult: ProviderToolResult;
      let executionErrorName: string | undefined;
      try {
        raw = await toolRegistry.execute(plannedTool.name, {
          ...plannedTool.arguments,
          userId: request.userId,
          message: request.message,
          flowId,
          dependencyResults: Object.fromEntries((plannedTool.dependsOn ?? []).map((name) => [
            name,
            outcomes.get(name)?.raw,
          ])),
        });
        providerResult = isStructuredToolResult(raw)
          ? {
              tool: raw.tool,
              success: raw.success,
              ...('data' in raw
                ? { data: filterGmailDebugData(raw.tool, raw.data) }
                : {}),
              ...(raw.error ? { error: raw.error } : {}),
            }
          : { tool: plannedTool.name, success: true, data: raw };
        if (
          providerResult.success &&
          (providerResult.tool === 'calendar_lookup' ||
            providerResult.tool === 'calendar_scheduling_lookup')
        ) {
          const resultData = isRecord(providerResult.data) ? providerResult.data : {};
          const resultQuery = isRecord(resultData.query) ? resultData.query : {};
          providerResult = {
            ...providerResult,
            data: {
              ...resultData,
              query: { ...plannedTool.arguments, ...resultQuery },
            },
          };
        }
      } catch (error) {
        executionErrorName = error instanceof Error ? error.name : 'UnknownError';
        const errorCode = typeof error === 'object' && error !== null &&
          'code' in error && typeof error.code === 'string'
          ? error.code
          : 'TOOL_EXECUTION_FAILED';
        raw = {
          tool: plannedTool.name,
          success: false,
          error: {
            code: errorCode,
            message: 'The requested information could not be retrieved.',
          },
        };
        providerResult = {
          tool: plannedTool.name,
          success: false,
          error: {
            code: errorCode,
            message: 'The requested information could not be retrieved.',
          },
        };
      }
      const durationMs = elapsedMs(toolStartedAt);
      timings.toolMs += durationMs;
      const sizeBytes = Buffer.byteLength(JSON.stringify(raw ?? null));
      const recordCount = countRecords(raw);
      const resultLogFields = {
        flowId,
        userId: request.userId,
        provider: config.aiProvider,
        model: configuredModel(),
        tool: plannedTool.name,
        toolCallId,
        executionEndTimestamp: new Date().toISOString(),
        durationMs,
        success: providerResult.success,
        registryExecutionCompleted: true,
        resultSize: sizeBytes,
        recordCount,
      };
      if (providerResult.success) {
        logger.info(resultLogFields, 'ai.tool.execution.completed');
      } else {
        logger.error({
          ...resultLogFields,
          errorCode: getSafeErrorCode(providerResult),
          errorName: executionErrorName,
        }, 'ai.tool.execution.failed');
      }
      logger.info({
        flowId,
        userId: request.userId,
        tool: plannedTool.name,
        success: providerResult.success,
        resultSize: sizeBytes,
        recordCount,
        errorCode: getSafeErrorCode(providerResult),
      }, 'ai.tool.result');
      await executionTrace?.record(executionId, {
        stage: `tool_feedback_received:${plannedTool.name}`,
        status: providerResult.success ? 'completed' : 'failed',
        durationMs,
        input: { argumentNames: Object.keys(plannedTool.arguments) },
        output: {
          resultCount: recordCount,
          sizeBytes,
          success: providerResult.success,
          ...(getSafeErrorCode(providerResult) ? { errorCode: getSafeErrorCode(providerResult) } : {}),
        },
        ...(executionErrorName ? { error: executionErrorName } : {}),
        metadata: { resultCount: recordCount, sizeBytes },
      });
      await executionTrace?.record(executionId, {
        stage: `tool:${plannedTool.name}`,
        status: providerResult.success ? 'completed' : 'failed',
        durationMs,
        output: {
          resultCount: recordCount,
          sizeBytes,
          success: providerResult.success,
          ...(getSafeErrorCode(providerResult) ? { errorCode: getSafeErrorCode(providerResult) } : {}),
        },
        ...(executionErrorName ? { error: executionErrorName } : {}),
        metadata: {
          resultCount: recordCount,
          sizeBytes,
          validationStatus: 'valid',
          executionStatus: providerResult.success ? 'completed' : 'failed',
          ...(getSafeErrorCode(providerResult) ? { errorCode: getSafeErrorCode(providerResult) } : {}),
        },
      });
      await executionTrace?.record(executionId, {
        stage: `tool_execution:${plannedTool.name}`,
        status: providerResult.success ? 'completed' : 'failed',
        durationMs,
        output: {
          tool: plannedTool.name,
          validationStatus: 'valid',
          executionStatus: providerResult.success ? 'completed' : 'failed',
          ...(getSafeErrorCode(providerResult) ? { errorCode: getSafeErrorCode(providerResult) } : {}),
        },
      });
      return [plannedTool.name, { provider: providerResult, raw }];
    }));
    for (const [name, outcome] of batch) {
      outcomes.set(name, outcome);
      remaining.delete(name);
    }
  }

  return {
    valid: true,
    providerToolResults: selectedTools.map((tool) => outcomes.get(tool.name)!.provider),
    rawToolResults: selectedTools.map((tool) => outcomes.get(tool.name)!.raw),
    pendingApproval,
  };
}

function getSafeErrorCode(result: ProviderToolResult): string | undefined {
  if (!result.error || typeof result.error === 'string') return undefined;
  return result.error.code;
}

function countRecords(value: unknown): number | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = 'data' in value ? (value as { data?: unknown }).data : value;
  if (!data || typeof data !== 'object') return undefined;
  for (const key of ['events', 'messages', 'results', 'items']) {
    if (key in data && Array.isArray((data as Record<string, unknown>)[key])) return ((data as Record<string, unknown>)[key] as unknown[]).length;
  }
  return undefined;
}
