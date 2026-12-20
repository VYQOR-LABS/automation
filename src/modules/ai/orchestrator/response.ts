import { logger } from '../../../lib/logger.js';
import { getSafeErrorDetails } from '../../../lib/error-details.js';
import { config } from '../../../config.js';
import type { AiProvider, AiProviderInput } from '../provider.js';
import { AI_SYSTEM_PROMPT } from '../provider.js';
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
import {
  hasNonSchedulingCustomerIntent,
  IntelligenceService,
} from '../../intelligence/intelligence.service.js';
import { isPendingMeetingTimeProposal } from '../booking-fields.js';
import {
  convertCalendarTimeZone,
  getCalendarLookupTimeRange,
  resolveCalendarDateExpressions,
  resolveWeekdayCalendarDate,
  type CalendarLookupPeriod,
} from '../../google/calendar/time-range.js';
import { generateReplyWithRetry, ModelCallError } from '../provider/retry.js';
import {
  appendAiDisclosureFooter,
  composeReply,
  CustomerReplyValidationError,
  type ComposeReplySummary,
} from '../../whatsapp/compose-reply.js';
import {
  createCustomerSituationBrief,
  createOutsideChatPromiseSafeReply,
  ensureNairobiTimeZone,
  validateCustomerReply,
} from '../customer-response-rules.js';
import type { ConversationBookingState } from '../../conversation/types.js';
import {
  isUrgentCustomerMessage,
} from '../customer-response-rules.js';
import {
  containsCompanyWebsite,
  findUnapprovedCustomerDetails,
  shouldIncludeCompanyWebsite,
} from '../../organization/company-facts.js';

type ResponseDependencies = {
  aiProvider: AiProvider;
  resolveOwnerName?: (userId: string) => Promise<string | undefined>;
  whatsappService?: {
    sendTextMessage(to: string, text: string, conversationKey?: string): Promise<unknown>;
  };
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

function getCalendarCallDiagnostics(
  results: NonNullable<AiProviderInput['toolResults']>,
  summary: ComposeReplySummary,
) {
  return results.flatMap((result) => {
    if (result.tool !== 'calendar_lookup' &&
      result.tool !== 'calendar_scheduling_lookup') return [];
    const data = isRecord(result.data) ? result.data : {};
    const retrieval = isRecord(data.retrieval) ? data.retrieval : {};
    const returnedEvents = result.tool === 'calendar_scheduling_lookup'
      ? data.availabilityEvents
      : data.events;
    const events = Array.isArray(returnedEvents)
      ? returnedEvents.filter(isRecord)
      : [];
    const historicalEventCount = result.tool === 'calendar_scheduling_lookup'
      ? Array.isArray(data.historicalEvents)
        ? data.historicalEvents.length
        : typeof data.historicalEventCount === 'number'
          ? data.historicalEventCount
          : 0
      : 0;
    const requestedClock = summary.requestedTime
      ? getExplicitRequestedTime(summary.requestedTime)
      : undefined;
    const overlappingEventCount = summary.resolvedDate && requestedClock
      ? events.filter((event) => eventOverlapsRequestedTime(
          event,
          summary.resolvedDate!,
          requestedClock,
          summary.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
          summary.timeZone ?? config.appTimeZone,
        )).length
      : 0;
    const status = !result.success
      ? 'failed'
      : retrieval.partial === true ||
          retrieval.historicalStatus === 'failed' ||
          retrieval.availabilityStatus === 'failed'
        ? 'partial'
        : 'success';
    const search = isRecord(data.search) ? data.search : {};
    return [{
      tool: result.tool,
      status,
      eventsReturned: events.length + historicalEventCount,
      overlappingEventCount,
      finalState: summary.calendarState ?? 'UNKNOWN',
      ...(summary.availabilityRefusalReason
        ? { refusalReason: summary.availabilityRefusalReason }
        : {}),
      ...(search.broaderRetryUsed === true
        ? {
            broaderRetryUsed: true,
            broaderSearchEventCount: search.broaderSearchEventCount,
          }
        : {}),
    }];
  });
}

function getModelCallTraceStatus(event: { stage: string; output?: unknown }) {
  if (event.stage !== 'model_call' || !isRecord(event.output)) return 'completed';
  const status = event.output.status;
  return status === 'retrying' ? 'started'
    : status === 'started' || status === 'completed' || status === 'failed'
      ? status
      : 'completed';
}

function formatReplyTime(date: string, time: string, timeZone: string, timeZoneLabel?: string) {
  const parsedDate = new Date(`${date}T00:00:00.000Z`);
  const [hour, minute] = time.split(':').map(Number);
  if (!Number.isFinite(parsedDate.getTime()) || !Number.isInteger(hour) || !Number.isInteger(minute)) {
    return undefined;
  }
  const weekday = new Intl.DateTimeFormat('en-US', {
    weekday: 'long',
    timeZone: 'UTC',
  }).format(parsedDate);
  const dayMonthYear = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsedDate);
  const localTime = new Date(Date.UTC(2020, 0, 1, hour!, minute!));
  const timeLabel = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'UTC',
  }).format(localTime);
  const zoneLabel = timeZoneLabel ?? (timeZone === config.appTimeZone ? 'Nairobi time' : timeZone);
  return `${weekday}, ${dayMonthYear} at ${timeLabel.replace(':00', '')} ${zoneLabel}`;
}

function getExplicitRequestedTime(message: string) {
  if (/\b(?:noon|midday)\b/i.test(message)) return '12:00';
  if (/\bmidnight\b/i.test(message)) return '00:00';
  const twelveHourTime = /\b(?:at|around|about|by)?\s*(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i.exec(message);
  if (twelveHourTime) {
    let hour = Number(twelveHourTime[1]) % 12;
    if (twelveHourTime[3]!.toLowerCase().startsWith('p')) hour += 12;
    return `${String(hour).padStart(2, '0')}:${twelveHourTime[2] ?? '00'}`;
  }
  const twentyFourHourTime = /\b([01]\d|2[0-3]):([0-5]\d)\b/.exec(message);
  return twentyFourHourTime
    ? `${twentyFourHourTime[1]}:${twentyFourHourTime[2]}`
    : undefined;
}

function requestedTimeHasPassed(date: string, time: string, timeZone: string, now: Date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    return false;
  }
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  if (date < today) return true;
  if (date > today) return false;
  const currentTime = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  return time <= currentTime;
}

export function createComposeReplySummary(
  message: string,
  providerResults: AiProviderInput['toolResults'],
  bookingState?: ConversationBookingState,
  now = new Date(),
  conversationHistory: Array<{ role: string; content: string }> = [],
): ComposeReplySummary {
  const intelligence = new IntelligenceService().understand(message);
  const schedulingResult = providerResults?.find((result) =>
    result.tool === 'calendar_scheduling_lookup' && result.success);
  const data = isRecord(schedulingResult?.data) ? schedulingResult.data : {};
  const query = isRecord(data.query) ? data.query : {};
  const retrieval = isRecord(data.retrieval) ? data.retrieval : {};
  const calendarResult = providerResults?.find((result) =>
    result.tool === 'calendar_lookup' && result.success);
  const calendarData = isRecord(calendarResult?.data) ? calendarResult.data : {};
  const calendarQuery = isRecord(calendarData.query) ? calendarData.query : {};
  const calendarTimeZone = typeof calendarQuery.timeZone === 'string'
    ? calendarQuery.timeZone
    : undefined;
  const timeZone = typeof query.timeZone === 'string'
    ? query.timeZone
    : calendarTimeZone ?? config.appTimeZone;
  const rawDateResolution = resolveCalendarDateExpressions(message, timeZone, now);
  const customerWindowData = isRecord(query.customerWindow) ? query.customerWindow : {};
  const customerTimeWindow = typeof query.date === 'string' &&
      typeof customerWindowData.date === 'string' &&
      typeof customerWindowData.startTime === 'string' &&
      typeof customerWindowData.endTime === 'string' &&
      typeof customerWindowData.timeZone === 'string' &&
      typeof customerWindowData.timeZoneLabel === 'string' &&
      typeof customerWindowData.nairobiStartTime === 'string' &&
      typeof customerWindowData.nairobiEndTime === 'string'
    ? {
        date: customerWindowData.date,
        startTime: customerWindowData.startTime,
        endTime: customerWindowData.endTime,
        timeZone: customerWindowData.timeZone,
        timeZoneLabel: customerWindowData.timeZoneLabel,
        nairobiDate: query.date,
        nairobiStartTime: customerWindowData.nairobiStartTime,
        nairobiEndTime: customerWindowData.nairobiEndTime,
      }
    : undefined;
  const dateResolution = customerTimeWindow
    ? {
        ...rawDateResolution,
        dates: rawDateResolution.dates.map((entry, index) => {
          if (index !== 0) return entry;
          const parsed = new Date(`${customerTimeWindow.nairobiDate}T12:00:00.000Z`);
          return {
            ...entry,
            date: customerTimeWindow.nairobiDate,
            weekday: new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' }).format(parsed),
          };
        }),
      }
    : rawDateResolution;
  const candidateSlots = Array.isArray(data.candidateSlots)
    ? data.candidateSlots.filter(isRecord)
    : [];
  const alternatives = candidateSlots.flatMap((slot) => {
    if (typeof slot.date !== 'string' || typeof slot.time !== 'string') return [];
    if (customerTimeWindow) {
      const customerSlot = convertCalendarTimeZone(
        slot.date,
        slot.time,
        timeZone,
        customerTimeWindow.timeZone,
      );
      const customerLabel = formatReplyTime(
        customerSlot.date,
        customerSlot.time,
        customerTimeWindow.timeZone,
        customerTimeWindow.timeZoneLabel,
      );
      const nairobiLabel = formatReplyTime(slot.date, slot.time, timeZone);
      return customerLabel && nairobiLabel ? [`${customerLabel} (${nairobiLabel})`] : [];
    }
    const formatted = formatReplyTime(slot.date, slot.time, timeZone);
    return formatted ? [formatted] : [];
  }).slice(0, 2);
  const requestedDate = typeof query.date === 'string' ? query.date : undefined;
  const requestedTime = customerTimeWindow
    ? customerTimeWindow.nairobiStartTime
    : typeof query.preferredTime === 'string'
    ? query.preferredTime
    : bookingState?.time ?? intelligence.booking?.preferredTime ?? getExplicitRequestedTime(message);
  const bookingTimeFollowUp = isPendingMeetingTimeProposal(
    message,
    bookingState,
    conversationHistory,
  ) && Boolean(requestedTime);
  const resolvedDateOptions = dateResolution.dates.filter(
    (entry): entry is typeof entry & { date: string } => entry.date !== null,
  );
  const multipleWeekdayOptions = getRequestedWeekdayOptions(message).length > 1 ||
    resolvedDateOptions.length > 1;
  const resolvedWeekdayDate = multipleWeekdayOptions
    ? undefined
    : resolveWeekdayCalendarDate(message, timeZone, now);
  const resolvedRelativeDate = resolveRelativeCalendarDate(message, timeZone, now);
  let resolvedDate = multipleWeekdayOptions
    ? bookingState?.date
    : resolvedDateOptions[0]?.date ??
      resolvedWeekdayDate ?? resolvedRelativeDate ?? requestedDate ?? bookingState?.date;
  const calendarEvents = Array.isArray(calendarData.events)
    ? calendarData.events.filter(isRecord)
    : [];
  const resolvedCalendarTimeZone = calendarTimeZone ?? timeZone;
  const claimedExistingSlot =
    /\b(?:held|booked|reserved|confirmed)\b.{0,80}\b(?:slot|time|meeting|appointment)\b/i.test(message);
  const requestedTokens = new Set(
    message.toLowerCase().match(/[a-z]{4,}/g)?.filter((token) =>
      !['held', 'booked', 'reserved', 'confirmed', 'slot', 'time', 'meeting', 'appointment', 'thursday', 'friday', 'monday', 'tuesday', 'wednesday', 'saturday', 'sunday'].includes(token),
    ) ?? [],
  );
  const matchingExistingBooking = claimedExistingSlot && resolvedDate && requestedTime &&
    calendarEvents.some((event) => {
      if (!eventOverlapsRequestedTime(
        event,
        resolvedDate!,
        requestedTime!,
        bookingState?.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
        resolvedCalendarTimeZone,
      )) return false;
      const title = typeof event.summary === 'string' ? event.summary.toLowerCase() : '';
      if (!/\b(?:meeting|consultation|appointment|demo|session|hold|held|reserved|booked)\b/i.test(title)) {
        return false;
      }
      return [...requestedTokens].some((token) => title.includes(token));
    });
  if (!resolvedDate && !multipleWeekdayOptions) {
    resolvedDate = findRequestedWeekdayInRange(message, calendarQuery, resolvedCalendarTimeZone, now);
  }
  const schedulingLookupCompleted = retrieval.availabilityStatus === 'completed';
  const availabilityEvents = Array.isArray(data.availabilityEvents)
    ? data.availabilityEvents.filter(isRecord)
    : schedulingLookupCompleted
      ? []
      : undefined;
  const schedulingBounds = getCalendarQueryDateBounds(query, timeZone, now);
  const schedulingIsFree = schedulingLookupCompleted && availabilityEvents && schedulingBounds
    ? customerTimeWindow
      ? candidateSlots.length > 0
      : multipleWeekdayOptions
      ? candidateSlots.length > 0
        ? true
        : undefined
      : resolvedDate
      ? resolvedDate >= schedulingBounds.startDate && resolvedDate <= schedulingBounds.endDate
        ? requestedTime
          ? !availabilityEvents.some((event) => eventOverlapsRequestedTime(
              event,
              resolvedDate,
              requestedTime,
              bookingState?.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
              timeZone,
            ))
          : !availabilityEvents.some((event) => eventOccursOnDate(event, resolvedDate, timeZone))
        : undefined
      : candidateSlots.length > 0 || availabilityEvents.length === 0
    : undefined;
  const calendarBounds = getCalendarQueryDateBounds(calendarQuery, resolvedCalendarTimeZone, now);
  const calendarCoversRequestedDate = calendarResult?.success === true &&
    calendarBounds &&
    (!resolvedDate || (resolvedDate >= calendarBounds.startDate && resolvedDate <= calendarBounds.endDate));
  const calendarIsFree = calendarCoversRequestedDate && !multipleWeekdayOptions
    ? resolvedDate
      ? requestedTime
        ? !calendarEvents.some((event) => eventOverlapsRequestedTime(
            event,
            resolvedDate,
            requestedTime,
            bookingState?.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
            resolvedCalendarTimeZone,
          ))
        : !calendarEvents.some((event) => eventOccursOnDate(event, resolvedDate, resolvedCalendarTimeZone))
      : calendarEvents.length === 0
    : undefined;
  const requestDateStatuses = resolvedDateOptions.map((entry) => {
    const isNonWorkingDate = entry.flags.some((flag) =>
      ['weekend', 'public_holiday', 'end_of_year_closure_period', 'outside_business_hours'].includes(flag));
    const isCovered = (calendarBounds ?? schedulingBounds) !== undefined &&
      entry.date >= (calendarBounds ?? schedulingBounds)!.startDate &&
      entry.date <= (calendarBounds ?? schedulingBounds)!.endDate;
    const lookupCompleted = calendarResult?.success === true ||
      schedulingLookupCompleted;
    const events = availabilityEvents ?? calendarEvents;
    const calendarState = !lookupCompleted || !isCovered
      ? 'UNKNOWN'
      : requestedTime
        ? events.some((event) => eventOverlapsRequestedTime(
            event,
            entry.date,
            requestedTime,
            bookingState?.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
            timeZone,
          ))
          ? 'BUSY'
          : 'FREE'
        : events.some((event) => eventOccursOnDate(event, entry.date, timeZone))
          ? 'BUSY'
          : 'FREE';
    const refusalReason = entry.flags.includes('public_holiday')
      ? 'public_holiday'
      : entry.flags.includes('end_of_year_closure_period')
        ? 'closure'
        : entry.flags.includes('weekend')
          ? 'non_working_day'
          : entry.flags.includes('outside_business_hours')
            ? 'outside_business_hours'
            : entry.flags.includes('minimum_notice')
              ? 'minimum_notice'
              : entry.flags.includes('too_far_ahead')
                ? 'too_far_ahead'
                : entry.flags.includes('past_date')
                  ? 'past_date'
                  : undefined;
    if (entry.flags.includes('past_date')) {
      return { ...entry, status: 'past_date', calendarState, refusalReason };
    }
    if (dateResolution.times.some(({ time }) => time === null)) {
      return { ...entry, status: 'time_ambiguous', calendarState, refusalReason };
    }
    if (isNonWorkingDate) {
      return { ...entry, status: 'not_working_hours', calendarState, refusalReason };
    }
    if (!lookupCompleted || !isCovered) {
      return { ...entry, status: 'not_checked', calendarState, refusalReason };
    }
    return {
      ...entry,
      status: calendarState === 'BUSY' ? 'busy' : 'free',
      calendarState,
      refusalReason,
    };
  });
  const dateOptionsFree = requestDateStatuses.filter(({ calendarState }) =>
    calendarState === 'FREE').length;
  const dateOptionsResolved = requestDateStatuses.every(({ status }) =>
    ['free', 'busy', 'not_working_hours', 'past_date'].includes(status));
  let availabilityAlternatives = alternatives;
  const availabilityIsBusy = schedulingIsFree === false || calendarIsFree === false ||
    requestDateStatuses.some(({ calendarState }) => calendarState === 'BUSY');
  const requestedDateRequiresWorkdayAlternative = requestDateStatuses.some(({ status }) =>
    status === 'not_working_hours' || status === 'past_date');
  if (
    availabilityIsBusy &&
    !requestedDateRequiresWorkdayAlternative &&
    resolvedDate &&
    requestedTime &&
    availabilityAlternatives.length === 0
  ) {
    const busyEvents = [
      ...(availabilityEvents ?? []),
      ...calendarEvents,
    ];
    availabilityAlternatives = calculateNearestFreeTimes(
      resolvedDate,
      requestedTime,
      busyEvents,
      bookingState?.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
      timeZone,
    );
  }
  if (availabilityIsBusy && !requestedDateRequiresWorkdayAlternative && resolvedDate && busyEventsContainAllDay(
    [...(availabilityEvents ?? []), ...calendarEvents],
    resolvedDate,
  )) {
    const nextDate = new Date(`${resolvedDate}T12:00:00.000Z`);
    nextDate.setUTCDate(nextDate.getUTCDate() + 1);
    const nextDateString = nextDate.toISOString().slice(0, 10);
    const nextAlternatives = calculateNearestFreeTimes(
      nextDateString,
      '09:00',
      [...(availabilityEvents ?? []), ...calendarEvents],
      bookingState?.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
      timeZone,
    );
    availabilityAlternatives = nextAlternatives;
  }
  if (
    availabilityAlternatives.length === 0 &&
    requestedDateRequiresWorkdayAlternative
  ) {
    const firstRequestedDate = requestDateStatuses.find(({ status }) =>
      status === 'not_working_hours' || status === 'past_date')?.date;
    if (firstRequestedDate) {
      const alternativeEvents = [...(availabilityEvents ?? []), ...calendarEvents];
      for (let offset = 1; offset <= 14; offset += 1) {
        const candidate = new Date(`${firstRequestedDate}T12:00:00.000Z`);
        candidate.setUTCDate(candidate.getUTCDate() + offset);
        const candidateDate = candidate.toISOString().slice(0, 10);
        const candidateFlags = resolveCalendarDateExpressions(
          candidateDate,
          timeZone,
          now,
        ).dates[0]?.flags ?? [];
        const weekday = candidate.getUTCDay();
        if (
          !config.businessHours.days.includes(weekday as 1 | 2 | 3 | 4 | 5) ||
          candidateFlags.some((flag) =>
            ['public_holiday', 'end_of_year_closure_period'].includes(flag))
        ) continue;
        availabilityAlternatives = calculateNearestFreeTimes(
          candidateDate,
          requestedTime ?? config.businessHours.start,
          alternativeEvents,
          bookingState?.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
          timeZone,
        );
        if (availabilityAlternatives.length > 0) break;
      }
    }
  }
  const weekdayLabel = getRequestedWeekdayLabel(message);
  const absoluteWeekdayDate = resolvedWeekdayDate
    ? new Intl.DateTimeFormat('en-GB', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(`${resolvedWeekdayDate}T12:00:00.000Z`))
    : undefined;
  const formattedRequestedClock = resolvedDate && requestedTime
    ? formatReplyTime(resolvedDate, requestedTime, timeZone)?.split(' at ').at(-1)
    : undefined;
  const relativeRequestedTime = absoluteWeekdayDate
    ? `${absoluteWeekdayDate}${formattedRequestedClock ? ` at ${formattedRequestedClock}` : ''}`
    : resolvedDate && requestedTime
    ? formatReplyTime(resolvedDate, requestedTime, timeZone)
    : weekdayLabel && !multipleWeekdayOptions
      ? weekdayLabel
      : undefined;
  const requestedWindow = getRequestedWindowLabel(message);
  const availabilityIntent = bookingTimeFollowUp || [
    'calendar_availability',
    'availability_booking',
    'calendar_scheduling',
  ].includes(intelligence.intent) ||
    intelligence.customerIntents.includes('demo_or_meeting_request') && schedulingLookupCompleted;
  const requestedTimePassed = Boolean(
    availabilityIntent &&
    resolvedDate &&
    requestedTime &&
    requestedTimeHasPassed(resolvedDate, requestedTime, resolvedCalendarTimeZone, now),
  );
  const settledCalendarAvailability = schedulingIsFree ?? calendarIsFree ??
    (multipleWeekdayOptions && dateOptionsResolved
      ? dateOptionsFree > 0
      : requestDateStatuses[0]?.calendarState === 'FREE'
        ? true
        : requestDateStatuses[0]?.calendarState === 'BUSY'
          ? false
          : undefined);
  const searchState = isRecord(calendarData.search) &&
      ['FOUND', 'NOT_FOUND'].includes(String(calendarData.search.state))
    ? calendarData.search.state as 'FOUND' | 'NOT_FOUND'
    : calendarResult?.success === true
      ? calendarEvents.length > 0
        ? 'FOUND'
        : 'NOT_FOUND'
      : 'UNKNOWN';
  const calendarState: 'FREE' | 'BUSY' | 'NOT_FOUND' | 'FOUND' | 'UNKNOWN' =
    availabilityIntent
      ? settledCalendarAvailability === undefined
        ? 'UNKNOWN'
        : settledCalendarAvailability
          ? 'FREE'
          : 'BUSY'
      : searchState;
  const isFree = requestedTimePassed
    ? null
    : calendarState === 'FREE'
    ? true
    : calendarState === 'BUSY'
      ? false
      : null;
  const lookupStatus = calendarState === 'UNKNOWN' ? 'unknown' : 'completed';
  const selectedDateStatus = requestDateStatuses.find(({ date }) => date === resolvedDate) ??
    requestDateStatuses[0];
  const allowedRefusalReasons = new Set([
    'calendar_event',
    'outside_business_hours',
    'non_working_day',
    'minimum_notice',
    'too_far_ahead',
    'public_holiday',
    'closure',
    'past_date',
  ]);
  const explicitRefusalReason = [
    data.refusalReason,
    retrieval.refusalReason,
    calendarData.refusalReason,
  ].find((reason): reason is string =>
    typeof reason === 'string' && allowedRefusalReasons.has(reason));
  const availabilityRefusalReason = availabilityIntent
    ? explicitRefusalReason ??
      selectedDateStatus?.refusalReason ??
      (requestedTimePassed
        ? 'past_date'
        : calendarState === 'BUSY'
          ? 'calendar_event'
          : undefined)
    : undefined;
  const privateCalendarEventDetails = calendarState === 'BUSY' && resolvedDate && requestedTime
    ? [...(availabilityEvents ?? []), ...calendarEvents]
        .filter((event) => eventOverlapsRequestedTime(
          event,
          resolvedDate!,
          requestedTime,
          bookingState?.durationMinutes ?? config.businessHours.defaultMeetingMinutes,
          resolvedCalendarTimeZone,
        ))
        .flatMap((event) => ['summary', 'description', 'location', 'organizer']
          .flatMap((key) => typeof event[key] === 'string' ? [event[key] as string] : []))
        .filter((detail) => detail.trim().length >= 5)
    : [];

  return {
    intent: matchingExistingBooking
      ? 'calendar_lookup'
      : bookingTimeFollowUp
      ? 'availability_booking'
      : availabilityIntent && intelligence.customerIntents.includes('demo_or_meeting_request')
        ? 'calendar_scheduling'
        : intelligence.intent,
    requestedTime: relativeRequestedTime ?? intelligence.timeExpressions[0] ??
      (requestedDate && requestedTime ? `${requestedDate} ${requestedTime}` : requestedWindow),
    isFree,
    calendarState,
    ...(availabilityRefusalReason ? { availabilityRefusalReason } : {}),
    ...(privateCalendarEventDetails.length > 0
      ? { privateCalendarEventDetails: [...new Set(privateCalendarEventDetails)] }
      : {}),
    ...(calendarState === 'FOUND'
      ? {
          calendarMatches: calendarEvents.flatMap((event) =>
            typeof event.summary === 'string'
              ? [{
                  summary: event.summary,
                  ...(typeof event.start === 'string' ? { start: event.start } : {}),
                  ...(typeof event.end === 'string' ? { end: event.end } : {}),
                }]
              : [],
          ).slice(0, 5),
        }
      : {}),
    alternatives: availabilityAlternatives,
    ...(customerTimeWindow ? { customerTimeWindow } : {}),
    resolvedDate,
    timeZone: resolvedCalendarTimeZone,
    searchWindow: resolvedDate
      ? resolvedDate
      : typeof calendarQuery.startDate === 'string'
        ? `${calendarQuery.startDate}${typeof calendarQuery.endDate === 'string' ? ` to ${calendarQuery.endDate}` : ''}`
        : typeof calendarQuery.period === 'string'
          ? calendarQuery.period
          : requestedWindow ?? null,
    eventCount: calendarEvents.length + (availabilityEvents?.length ?? 0),
    suggestedTimes: availabilityAlternatives,
    requestedDateOptions: requestDateStatuses,
    dateResolution,
    lookupStatus,
    ...(requestedTimePassed ? { requestedTimePassed: true } : {}),
    bookingStatus: matchingExistingBooking ? 'booked' : bookingState?.status ?? 'not_booked',
    ...(bookingState?.durationMinutes
      ? { durationMinutes: bookingState.durationMinutes }
      : {}),
  };
}

function getRequestedWeekdayLabel(message: string): string | null {
  const match = message.match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i);
  if (!match) return null;
  const weekday = match[1]!.charAt(0).toUpperCase() + match[1]!.slice(1).toLowerCase();
  return /\bnext week\b/i.test(message)
    ? `next ${weekday}`
    : /\bthis week\b/i.test(message)
      ? `this ${weekday}`
      : `on ${weekday}`;
}

function getRequestedWindowLabel(message: string) {
  const match = /\b(next week|this week|last week|tomorrow|today|this weekend|next month|this month)\b/i.exec(message);
  return match?.[1]?.toLowerCase();
}

function getRequestedWeekdayOptions(message: string) {
  const schedulingPhrase = /\b(?:free|available|call|meet|meeting|schedule|talk|speak)\b/i.exec(message);
  const schedulingText = schedulingPhrase
    ? message.slice(schedulingPhrase.index)
    : message;
  const excludedWeekdays = new Set(
    [...schedulingText.matchAll(/\b(?:not|except|excluding|but not)\s+(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/gi)]
      .map(([, weekday]) => weekday!.toLowerCase()),
  );
  return [...new Set(
    [...schedulingText.matchAll(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/gi)]
      .map(([, weekday]) => weekday!.toLowerCase())
      .filter((weekday) => !excludedWeekdays.has(weekday)),
  )];
}

function findRequestedWeekdayInRange(
  message: string,
  query: Record<string, unknown>,
  timeZone: string,
  now = new Date(),
): string | undefined {
  const match = message.match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i);
  if (!match) return undefined;
  const bounds = getCalendarQueryDateBounds(query, timeZone, now);
  if (!bounds) return undefined;
  const target = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    .indexOf(match[1]!.charAt(0).toUpperCase() + match[1]!.slice(1).toLowerCase());
  if (target < 0) return undefined;
  const cursor = new Date(`${bounds.startDate}T12:00:00.000Z`);
  const end = new Date(`${bounds.endDate}T12:00:00.000Z`);
  while (cursor <= end) {
    const date = cursor.toISOString().slice(0, 10);
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', timeZoneName: undefined })
      .format(new Date(`${date}T12:00:00.000Z`));
    if (['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][target] === weekday) return date;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return undefined;
}

function getCalendarQueryDateBounds(
  query: Record<string, unknown>,
  timeZone: string,
  now = new Date(),
): { startDate: string; endDate: string } | undefined {
  const requestedDate = typeof query.date === 'string' ? query.date : undefined;
  if (requestedDate) return { startDate: requestedDate, endDate: requestedDate };
  const startDate = typeof query.startDate === 'string'
    ? query.startDate
    : typeof query.availabilityStartDate === 'string'
      ? query.availabilityStartDate
      : undefined;
  const endDate = typeof query.endDate === 'string'
    ? query.endDate
    : typeof query.availabilityEndDate === 'string'
      ? query.availabilityEndDate
      : undefined;
  if (startDate) return { startDate, endDate: endDate ?? startDate };

  const supportedPeriods: CalendarLookupPeriod[] = [
    'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight',
    'tomorrow', 'this_week', 'this_weekend', 'next_week', 'last_week',
    'this_month', 'last_month', 'next_month',
  ];
  const period = typeof query.period === 'string'
    ? query.period
    : typeof query.availabilityPeriod === 'string'
      ? query.availabilityPeriod
      : undefined;
  const dateInTimeZone = (value: string) => new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(value));
  if (period === 'upcoming') {
    return {
      startDate: dateInTimeZone(now.toISOString()),
      endDate: '9999-12-31',
    };
  }
  if (!period || !supportedPeriods.includes(period as CalendarLookupPeriod)) {
    return undefined;
  }
  const range = getCalendarLookupTimeRange({
    period: period as CalendarLookupPeriod,
    timeZone,
    now,
  });
  if (!range.timeMin || !range.timeMax) return undefined;
  return {
    startDate: dateInTimeZone(range.timeMin),
    endDate: dateInTimeZone(new Date(Date.parse(range.timeMax) - 1).toISOString()),
  };
}

function resolveRelativeCalendarDate(message: string, timeZone: string, now: Date) {
  const period = /\btomorrow\b/i.test(message)
    ? 'tomorrow'
    : /\btoday\b/i.test(message)
      ? 'today'
      : undefined;
  if (!period) return undefined;

  const range = getCalendarLookupTimeRange({ period, timeZone, now });
  return range.timeMin
    ? new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(range.timeMin))
    : undefined;
}

function eventOccursOnDate(
  event: Record<string, unknown>,
  date: string,
  timeZone: string,
): boolean {
  if (event.status === 'cancelled' || event.transparency === 'transparent') return false;
  const start = isRecord(event.start) ? event.start : {};
  const end = isRecord(event.end) ? event.end : {};
  const startValue = typeof event.start === 'string'
    ? event.start
    : typeof start.date === 'string'
      ? start.date
      : typeof start.dateTime === 'string'
        ? start.dateTime
        : typeof event.startDate === 'string'
          ? event.startDate
          : undefined;
  const endValue = typeof event.end === 'string'
    ? event.end
    : typeof end.date === 'string'
      ? end.date
      : typeof end.dateTime === 'string'
        ? end.dateTime
        : typeof event.endDate === 'string'
          ? event.endDate
          : undefined;
  if (!startValue) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(startValue)) {
    return date >= startValue &&
      (endValue && /^\d{4}-\d{2}-\d{2}$/.test(endValue) ? date < endValue : date === startValue);
  }
  const eventStart = Date.parse(startValue);
  if (!Number.isFinite(eventStart)) return false;
  const eventEnd = endValue ? Date.parse(endValue) : Number.NaN;
  const nextDate = new Date(`${date}T00:00:00.000Z`);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const dayStart = zonedDateTime(date, '00:00', timeZone);
  const dayEnd = zonedDateTime(nextDate.toISOString().slice(0, 10), '00:00', timeZone);
  return Number.isFinite(eventEnd)
    ? eventStart < dayEnd && eventEnd > dayStart
    : new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(eventStart)) === date;
}

function zonedDateTime(date: string, time: string, timeZone: string) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const target = Date.UTC(year!, month! - 1, day!, hour!, minute!);
  let timestamp = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(timestamp)).map(({ type, value }) => [type, value]));
    const represented = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
    );
    timestamp += target - represented;
  }
  return timestamp;
}

function eventOverlapsRequestedTime(
  event: Record<string, unknown>,
  date: string,
  time: string,
  durationMinutes: number,
  timeZone: string,
) {
  if (event.status === 'cancelled' || event.transparency === 'transparent') return false;
  if (typeof event.start !== 'string' || typeof event.end !== 'string') return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(event.start) && /^\d{4}-\d{2}-\d{2}$/.test(event.end)) {
    return event.start <= date && date < event.end;
  }
  const eventStart = Date.parse(event.start);
  const eventEnd = Date.parse(event.end);
  if (!Number.isFinite(eventStart) || !Number.isFinite(eventEnd) || eventEnd <= eventStart) {
    return false;
  }
  const requestedStart = zonedDateTime(date, time, timeZone) -
    config.businessHours.bufferMinutes * 60_000;
  const requestedEnd = requestedStart +
    (durationMinutes + 2 * config.businessHours.bufferMinutes) * 60_000;
  return requestedStart < eventEnd && requestedEnd > eventStart;
}

function busyEventsContainAllDay(events: Record<string, unknown>[], date: string) {
  return events.some((event) => {
    if (event.status === 'cancelled' || event.transparency === 'transparent') return false;
    const start = isRecord(event.start) ? event.start : {};
    const end = isRecord(event.end) ? event.end : {};
    const startValue = typeof event.start === 'string'
      ? event.start
      : typeof start.date === 'string'
        ? start.date
        : typeof start.dateTime === 'string'
          ? start.dateTime
          : undefined;
    const endValue = typeof event.end === 'string'
      ? event.end
      : typeof end.date === 'string'
        ? end.date
        : typeof end.dateTime === 'string'
          ? end.dateTime
          : undefined;
    if (typeof startValue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(startValue)) {
      return date >= startValue && (!endValue || date < endValue);
    }
    return false;
  });
}

function calculateNearestFreeTimes(
  date: string,
  preferredTime: string,
  events: Record<string, unknown>[],
  durationMinutes: number,
  timeZone: string,
) {
  const [preferredHour, preferredMinute] = preferredTime.split(':').map(Number);
  const preferredMinutes = Number.isFinite(preferredHour) && Number.isFinite(preferredMinute)
    ? preferredHour! * 60 + preferredMinute!
    : 540;
  const businessStart = (() => {
    const [hour, minute] = config.businessHours.start.split(':').map(Number);
    return hour! * 60 + minute!;
  })();
  const businessEnd = (() => {
    const [hour, minute] = config.businessHours.end.split(':').map(Number);
    return hour! * 60 + minute!;
  })();
  const candidates: Array<{ minute: number; distance: number }> = [];
  const lunchStart = config.businessHours.lunchStart
    ? Number(config.businessHours.lunchStart.slice(0, 2)) * 60 +
      Number(config.businessHours.lunchStart.slice(3, 5))
    : undefined;
  const lunchEnd = config.businessHours.lunchEnd
    ? Number(config.businessHours.lunchEnd.slice(0, 2)) * 60 +
      Number(config.businessHours.lunchEnd.slice(3, 5))
    : undefined;
  for (let minute = businessStart; minute + durationMinutes <= businessEnd; minute += 30) {
    if (lunchStart !== undefined && lunchEnd !== undefined &&
      minute < lunchEnd && minute + durationMinutes > lunchStart) continue;
    const time = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
    const busy = events.some((event) => eventOverlapsRequestedTime(
      event,
      date,
      time,
      durationMinutes,
      timeZone,
    ));
    if (!busy) candidates.push({ minute, distance: Math.abs(minute - preferredMinutes) });
  }
  return candidates
    .sort((left, right) => left.distance - right.distance || left.minute - right.minute)
    .slice(0, 2)
    .map(({ minute }) => formatReplyTime(
      date,
      `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`,
      timeZone,
    ))
    .filter((value): value is string => Boolean(value));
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
    const data = isRecord(result.data) ? result.data : {};
    const events = Array.isArray(data.events)
      ? data.events.filter(isRecord) as CalendarFallbackEvent[]
      : [];
    const query = isRecord(data.query) ? data.query : {};
    const search = isRecord(data.search) ? data.search : {};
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
      if (search.state === 'NOT_FOUND') {
        return 'Nothing matching that calendar item is scheduled in the requested period. If you have another date or identifying detail, I can narrow it down.';
      }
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
  if (states.some(({ tool, status }) =>
    tool === 'memory_search' && status === 'success_empty')) {
    return "I couldn't find anything relevant in your saved context.";
  }
  const invalidArgumentState = results.length === 1 && states.length === 1
    ? states.find(({ status }) => status === 'invalid_arguments')
    : undefined;
  if (invalidArgumentState) {
    const source = invalidArgumentState.tool === 'gmail_search'
      ? 'Gmail search'
      : invalidArgumentState.tool === 'calendar_lookup'
        ? 'Calendar lookup'
        : invalidArgumentState.tool.replaceAll('_', ' ');
    return `I couldn't complete the ${source} because its arguments failed validation.`;
  }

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
  executionStates: ToolExecutionState[],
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
  const citationRequirementsSatisfied = !citationRequested ||
    (uncitedSubjects.length === 0 && uncitedDates.length === 0);
  const crossSourceRequest = analysis.retrievalScope.some(({ tool }) => tool === 'gmail_search') &&
    analysis.retrievalScope.some(({ tool }) => tool === 'calendar_lookup');
  const completeProjectNoData = analysis.projectStatusRequest &&
    analysis.findings.length === 0 &&
    analysis.retrievalScope.length >= 2 &&
    analysis.retrievalScope.every(({ status }) =>
      status === 'success' || status === 'success_empty') &&
    !analysis.completeness.partial;
  const projectStatusFollowUpIncluded = !analysis.projectStatusRequest ||
    /\b(?:team|we)\b.{0,80}\b(?:reach out|get back to you|follow up)\b/i.test(response);
  const crossSourceConclusionSupported = !crossSourceRequest ||
    (analysis.relationships.length > 0
      ? analysis.relationships.some(({ emailSubject, calendarEventSubject }) =>
          response.toLowerCase().includes(emailSubject.toLowerCase()) &&
          response.toLowerCase().includes(calendarEventSubject.toLowerCase()) &&
          /\b(?:because|evidence|match|related|connection|linked|connected)\b/i.test(response))
      : completeProjectNoData &&
          /\bcan't help\b/i.test(response) &&
          /\bno relevant emails?\b/i.test(response) &&
          /\bno calendar events?\b/i.test(response)
        ? true
        : analysis.projectStatusRequest && analysis.findings.length > 0
          ? true
          : /\b(?:no (?:clear|reliable|confirmed) (?:email[- ]calendar )?(?:connection|link|relationship)|no clear (?:email[- ]calendar )?connection|could(?: not|n't) (?:complete|establish|determine|find)|unable to (?:establish|confirm|find|determine)|no matching (?:event|email)|not enough evidence)\b/i.test(response));
  const schedulingData = analysis.scheduling;
  const schedulingConclusionSupported = !schedulingData ||
    isSchedulingConclusionSupported(response, schedulingData);
  const gmailScope = analysis.retrievalScope.find(({ tool }) => tool === 'gmail_search');
  const meetingEmailWorkflow = analysis.intent === 'calendar_scheduling' && Boolean(gmailScope);
  const plausibleCustomers = [...new Set(emailFindings
    .filter(({ meetingRequest }) => meetingRequest)
    .map(({ sender }) => sender)
    .filter((sender): sender is string => Boolean(sender)))];
  const gmailFailureDisclosed =
    /\b(?:gmail|email).{0,80}\b(?:fail|could(?: not|n't)|unable|reconnect|permission)\b/i.test(response) ||
    /\b(?:failed|could(?: not|n't)|unable to|can't|cannot|permission).{0,80}\b(?:gmail|email)\b/i.test(response);
  const gmailEmptyDisclosed =
    /\b(?:gmail|email).{0,100}\b(?:could(?: not|n't)|unable|no|not find|wasn't found|was not found)\b.{0,80}\b(?:request|email|meeting|match|customer|g[ -]?mail)?\b/i.test(response) ||
    /\b(?:could(?: not|n't)|unable|no|not find|wasn't found|was not found).{0,100}\b(?:request|email|meeting|match|customer).{0,80}\b(?:gmail|email)\b/i.test(response);
  const meetingEmailOutcomeSupported = !meetingEmailWorkflow ||
    (gmailScope && ['failed', 'authentication_required', 'unauthorized', 'invalid_arguments']
      .includes(gmailScope.status)
      ? gmailFailureDisclosed
      : gmailScope && ['success_empty', 'success'].includes(gmailScope.status) &&
          emailFindings.length === 0
        ? gmailEmptyDisclosed
        : plausibleCustomers.length > 1
          ? /\b(?:which|who|clarify|identify).{0,100}\b(?:email|customer|sender|correspondence)\b/i.test(response)
          : true);
  const retrievalOutcomesSupported = areRetrievalOutcomesDisclosed(
    response,
    analysis,
    executionStates,
  );
  return {
    valid: nonEmpty && citationRequirementsSatisfied &&
      crossSourceConclusionSupported && schedulingConclusionSupported &&
      meetingEmailOutcomeSupported && retrievalOutcomesSupported &&
      projectStatusFollowUpIncluded,
    checks: {
      nonEmpty,
      originalQuestionPreserved: true,
      unrelatedMessagesExcluded: emailFindings.every(({ relevanceClassification }) =>
        relevanceClassification !== 'unrelated'),
      citationRequirementsSatisfied,
      uncitedSubjects,
      uncitedDates,
      crossSourceConclusionSupported,
      schedulingConclusionSupported,
      meetingEmailOutcomeSupported,
      retrievalOutcomesSupported,
      projectStatusFollowUpIncluded,
      plausibleCustomerCount: plausibleCustomers.length,
    },
  };
}

function summarizeValidationChecks(checks: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(checks).flatMap(([key, value]) => {
    if (typeof value === 'boolean' || typeof value === 'number') {
      return [[key, value]];
    }
    if (Array.isArray(value)) {
      return [[`${key}Count`, value.length]];
    }
    return [];
  }));
}

function areRetrievalOutcomesDisclosed(
  response: string,
  analysis: ReturnType<typeof createContextualAnalysis>,
  states: ToolExecutionState[],
) {
  const projectEvidenceAvailable =
    analysis.projectStatusRequest && analysis.findings.length > 0;
  const sourceOutcomesSupported = analysis.retrievalScope.every((scope) => {
    if (scope.status === 'authentication_required') {
      return /\b(?:reconnect|connection needs attention)\b/i.test(response);
    }
    if (scope.status === 'unauthorized') {
      return /\b(?:permission|access needed)\b/i.test(response);
    }
    if (scope.status === 'failed' || scope.status === 'invalid_arguments') {
      const sourceMentioned = scope.tool === 'calendar_lookup'
        ? /\bcalendar\b/i.test(response)
        : scope.tool === 'gmail_search'
          ? /\b(?:gmail|email)\b/i.test(response)
          : response.toLowerCase().includes(scope.tool.replaceAll('_', ' '));
      return sourceMentioned &&
        /\b(?:could(?: not|n't)|unable to|failed|incomplete|try again|invalid)\b/i.test(response);
    }
    if (scope.status === 'partial' && scope.retrievedCount === 0) {
      return /\b(?:partial|could(?: not|n't) complete|unable to complete|not confirm)\b/i.test(response) &&
        !/\bno matching (?:emails?|messages?|events?)\b/i.test(response);
    }
    if (scope.status === 'success_empty') {
      if (projectEvidenceAvailable) return true;
      if (scope.tool === 'gmail_search') {
        return /\b(?:no matching|no relevant|could(?: not|n't) find|no emails?|no messages?)\b/i.test(response);
      }
      if (scope.tool === 'calendar_lookup') {
        return /\b(?:no (?:calendar )?events?|could(?: not|n't) find (?:any )?(?:calendar )?events?|nothing scheduled|available|free)\b/i
          .test(response);
      }
    }
    return true;
  });
  const emptyMemoryDisclosed = !states.some(({ tool, status }) =>
    tool === 'memory_search' && status === 'success_empty') ||
    /\b(?:no saved context|no relevant (?:saved )?(?:context|memory)|could(?: not|n't) find anything relevant)\b/i
      .test(response);
  const accessClaimSupported = !containsUnsupportedAccessClaim(response) ||
    states.some(({ status }) =>
      status === 'authentication_required' || status === 'unauthorized' || status === 'failed');
  const deniesPartialEmpty = analysis.retrievalScope.some(({ status, retrievedCount }) =>
    status === 'partial' && retrievedCount === 0) &&
    /\bno matching (?:emails?|messages?|events?)\b/i.test(response);
  return sourceOutcomesSupported && emptyMemoryDisclosed && accessClaimSupported &&
    !deniesPartialEmpty;
}

function getFailedValidationCheckNames(checks: Record<string, unknown>) {
  return Object.entries(checks)
    .filter(([, value]) =>
      value === false || Array.isArray(value) && value.length > 0)
    .map(([name]) => name);
}

class SynthesisResponseValidationError extends Error {
  readonly code = 'SYNTHESIS_RESPONSE_VALIDATION_FAILED';

  constructor(readonly failedValidationChecks: string[]) {
    super('The generated response did not pass customer-response validation.');
    this.name = 'SynthesisResponseValidationError';
  }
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

export async function generateSynthesis(
  dependencies: ResponseDependencies,
  state: OrchestratorState,
  options: SynthesisOptions = {},
) {
  const { request, flowId, flowStartedAt, timings, context, memoryMatches, toolList } = state;
  const isCustomerConversation = Boolean(
    request.conversationKey || (request.phone && dependencies.whatsappService),
  );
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
  const availabilitySummary = createComposeReplySummary(
    request.message,
    providerResults,
    request.bookingState,
    new Date(),
    request.conversationHistory,
  );
  const calendarCallDiagnostics = getCalendarCallDiagnostics(
    providerResults,
    availabilitySummary,
  );
  for (const diagnostic of calendarCallDiagnostics) {
    logger.info({
      flowId,
      ...diagnostic,
    }, 'ai.calendar.lookup.analysis');
    if (executionId) {
      await executionTrace?.record(executionId, {
        stage: 'calendar_availability_analysis',
        status: diagnostic.status === 'failed' ? 'failed' : 'completed',
        input: { tool: diagnostic.tool },
        output: diagnostic,
      });
    }
  }
  const analysis = createContextualAnalysis(request.message, providerResults, executionStates);
  const latestIntelligence = new IntelligenceService().understand(request.message);
  const hasCalendarResult = executionStates.some(({ tool }) =>
    tool === 'calendar_lookup' || tool === 'calendar_scheduling_lookup');
  const hasBookingContext = request.bookingState?.status !== undefined &&
    request.bookingState.status !== 'none';
  const shouldComposeCustomerReply = isCustomerConversation &&
    (hasCalendarResult || hasBookingContext || state.isProjectEnquiry ||
      state.organizationalKnowledge.length > 0);
  const customerSituationBrief = isCustomerConversation
    ? createCustomerSituationBrief({
        message: request.message,
        conversationHistory: request.conversationHistory,
        conversationSummary: request.conversationSummary,
        customerIntents: latestIntelligence.customerIntents,
        organizationalFacts: state.organizationalKnowledge,
        memoryFacts: memoryMatches.map(({ factText }) => factText),
        timeZone: availabilitySummary.timeZone ?? config.appTimeZone,
        companyFacts: state.companyFacts,
        availability: {
          requestedTime: availabilitySummary.requestedTime,
          resolvedDate: availabilitySummary.resolvedDate,
          isFree: availabilitySummary.isFree,
          calendarState: availabilitySummary.calendarState,
          availabilityRefusalReason: availabilitySummary.availabilityRefusalReason,
          suggestedTimes: availabilitySummary.suggestedTimes,
          lookupStatus: availabilitySummary.lookupStatus,
          bookingStatus: availabilitySummary.bookingStatus,
          requestedDateOptions: availabilitySummary.requestedDateOptions,
        },
        dateResolution: availabilitySummary.dateResolution,
        toolOutcomes: executionStates.map(({ tool, status, ...details }) => ({
          tool,
          status,
          ...('resultCount' in details ? { resultCount: details.resultCount } : {}),
        })),
      })
    : undefined;
  const strategicLead = isRecord(customerSituationBrief?.strategicLead)
      ? customerSituationBrief.strategicLead
      : undefined;
  if (strategicLead) {
      logger.info({
        flowId,
        userId: request.userId,
        owner: 'Wilfred',
        classification: 'partner_enquiry',
        followUpRecommended: true,
      }, 'ai.customer_enquiry.strategic_lead');
      if (executionId) {
        await executionTrace?.record(executionId, {
          stage: 'strategic_lead_classification',
          status: 'completed',
          output: {
            owner: 'Wilfred',
            classification: 'partner_enquiry',
            followUpRecommended: true,
          },
        });
      }
  }
  const contextualAnalysis = JSON.stringify({
    ...analysis,
    ...(customerSituationBrief ? { customerSituationBrief } : {}),
  });
  const validateGeneratedResponse = (content: string) => isCustomerConversation
    ? shouldComposeCustomerReply
      ? { valid: true, checks: { finalReplyDelegatedToCustomerComposer: true } }
      : validateCustomerReply(
          content,
          request.message,
          state.companyFacts,
          availabilitySummary.dateResolution,
        )
    : validateSynthesisResponse(content, request.message, analysis, executionStates);
  const crossSourceRequest = analysis.retrievalScope.some(({ tool }) => tool === 'gmail_search') &&
    analysis.retrievalScope.some(({ tool }) => tool === 'calendar_lookup');
  const availabilityIntent = [
    'calendar_availability',
    'availability_booking',
    'calendar_scheduling',
  ].includes(availabilitySummary.intent);
  const evidenceEvaluationOutcome = executionStates.some(({ status }) =>
    status === 'failed' || status === 'invalid_arguments' ||
    status === 'authentication_required' || status === 'unauthorized' || status === 'partial')
    ? 'incomplete_or_failed'
    : availabilityIntent && availabilitySummary.lookupStatus === 'completed' &&
        availabilitySummary.isFree === true
      ? 'availability_free'
      : availabilityIntent && availabilitySummary.lookupStatus === 'completed' &&
          availabilitySummary.isFree === false
        ? 'availability_busy'
        : availabilityIntent && availabilitySummary.lookupStatus === 'completed'
          ? 'availability_unresolved'
    : analysis.relationships.length > 0
      ? 'cross_source_match'
      : crossSourceRequest && analysis.findings.length === 0
        ? 'no_relevant_evidence'
        : crossSourceRequest
          ? 'no_reliable_connection'
          : analysis.findings.length > 0
            ? 'source_findings_available'
            : 'no_relevant_evidence';
  if (executionId) {
    await executionTrace?.record(executionId, {
      stage: 'retrieval_result_analysis',
      status: 'completed',
      input: { executionStates },
      output: {
        evidenceEvaluationOutcome,
        findingCount: analysis.findings.length,
        relationshipCount: analysis.relationships.length,
        partial: analysis.completeness.partial,
      },
      metadata: {
        toolNames: executionStates.map(({ tool }) => tool),
        clarificationRequested: false,
      },
    });
    await executionTrace?.record(executionId, {
      stage: 'context_construction',
      status: 'completed',
      input: { memoryMatchCount: context.length, originalMessageLength: request.message.length },
      output: {
        selectedTools: executionStates.map(({ tool }) => tool),
        evidenceEvaluationOutcome,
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
      ...('failedResultCount' in executionState
        ? { failedResultCount: executionState.failedResultCount }
        : {}),
      ...('errorCode' in executionState && executionState.errorCode
        ? { errorCode: executionState.errorCode }
        : {}),
    })),
    analyzedFindingCount: analysis.findings.length,
    relationshipCount: analysis.relationships.length,
    evidenceEvaluationOutcome,
    clarificationRequested: false,
    analysisContextLength: contextualAnalysis.length,
    requestTimestamp: new Date().toISOString(),
  }, 'ai.synthesis.started');
  if (executionId) {
    await executionTrace?.record(executionId, {
      stage: 'model_execution',
      status: 'started',
      input: {
        provider: dependencies.aiProvider.constructor.name,
        originalMessageLength: request.message.length,
        evidenceEvaluationOutcome,
      },
    });
  }
  let responseGenerationPath: string;
  let aiResponse: Awaited<ReturnType<AiProvider['generateReply']>> | undefined;
  try {
    responseGenerationPath = 'model_synthesis';
    aiResponse = await generateReplyWithRetry(dependencies.aiProvider, {
        flowId,
        userId: request.userId,
        message: request.message,
        conversationHistory: request.conversationHistory,
        conversationSummary: request.conversationSummary,
        bookingState: request.bookingState,
        context,
        organizationalKnowledge: state.organizationalKnowledge,
        contextualAnalysis,
        trace: async (event) => {
          if (!executionId) return;
          await executionTrace?.record(executionId, {
            stage: event.stage,
            status: getModelCallTraceStatus(event),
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
    }, (attempt, error) => {
      logger.warn({
        flowId,
        userId: request.userId,
        provider: dependencies.aiProvider.constructor.name,
        attempt,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        ...(typeof error === 'object' && error !== null ? error : {}),
      }, 'ai.synthesis.retrying');
    }, 'synthesis');
  } catch (error) {
    if (executionId) {
      await executionTrace?.record(executionId, {
        stage: error instanceof ModelCallError ? 'model_call' : 'model_execution',
        status: 'failed',
        error: error instanceof Error ? error.name : 'UnknownError',
        output: error instanceof ModelCallError
          ? {
              code: error.code,
              stage: error.stage,
              attempts: error.attempts,
              retries: error.retries,
              message: error.message,
            }
          : undefined,
      });
    }
    timings.synthesisMs = elapsedMs(synthesisStartedAt);
    logger.error({
      flowId,
      userId: request.userId,
      durationMs: timings.synthesisMs,
      ...getSafeErrorDetails(error),
    }, 'ai.synthesis.failed');
    throw error;
  }
  if (!aiResponse) {
    throw new Error('Synthesis completed without a response.');
  }
  aiResponse = { ...aiResponse, content: ensureNairobiTimeZone(aiResponse.content) };
  const initialResponseValidation = validateGeneratedResponse(aiResponse.content);
  let responseValidation = initialResponseValidation;
  const validationRetryLimit = 2;
  let validationRetryCount = 0;
  let validationFallbackUsed = false;
  let failedValidationChecks = getFailedValidationCheckNames(responseValidation.checks);
  while (!responseValidation.valid && validationRetryCount < validationRetryLimit &&
    failedValidationChecks.length > 0) {
    validationRetryCount += 1;
    const rejectedCustomerDetails = findUnapprovedCustomerDetails(
      aiResponse.content,
      state.companyFacts,
    );
    const websiteMustBeOmitted = !shouldIncludeCompanyWebsite(
      request.message,
      latestIntelligence.customerIntents,
    ) && containsCompanyWebsite(aiResponse.content, state.companyFacts);
    const rejectedDetails = [
      ...rejectedCustomerDetails,
      ...(websiteMustBeOmitted
        ? [{ type: 'url', value: state.companyFacts.website }]
        : []),
    ];
    logger.warn({
      flowId,
      userId: request.userId,
      provider: dependencies.aiProvider.constructor.name,
      attempt: validationRetryCount,
      failedChecks: failedValidationChecks,
      ...(rejectedDetails.length ? { rejectedDetails } : {}),
    }, 'ai.synthesis.validation_retrying');
    try {
      aiResponse = await generateReplyWithRetry(dependencies.aiProvider, {
        flowId,
        userId: request.userId,
        message: request.message,
        conversationHistory: request.conversationHistory,
        conversationSummary: request.conversationSummary,
        bookingState: request.bookingState,
        context,
        organizationalKnowledge: state.organizationalKnowledge,
        contextualAnalysis,
        systemPrompt: `${AI_SYSTEM_PROMPT}\n\nThe previous response failed these validation checks: ${failedValidationChecks.join(', ')}.${rejectedCustomerDetails.length
          ? ` Remove these unapproved details: ${rejectedCustomerDetails.map(({ type, value }) => `${type} "${value}"`).join(', ')}.`
          : ''}${websiteMustBeOmitted
            ? ` Remove the website "${state.companyFacts.website}" because it is not useful for this request.`
            : ''} Rewrite the complete response to the original request, satisfy every applicable check, answer all supported questions, and do not mention validation or this instruction.`,
        trace: async (event) => {
          if (!executionId) return;
          await executionTrace?.record(executionId, {
            stage: event.stage,
            status: getModelCallTraceStatus(event),
            input: event.input,
            output: event.output,
            durationMs: event.durationMs,
            metadata: {
              provider: dependencies.aiProvider.constructor.name,
              model: event.model,
              phase: 'synthesis_validation_retry',
              attempt: validationRetryCount,
            },
          });
        },
        ...(toolResult ? { toolResult } : {}),
        ...(toolResults && toolResults.length > 1 ? { toolResults } : {}),
        ...(executionStates.length ? { toolExecutionStates: executionStates } : {}),
      }, (attempt, error) => {
        logger.warn({
          flowId,
          userId: request.userId,
          provider: dependencies.aiProvider.constructor.name,
          validationAttempt: validationRetryCount,
          attempt,
          errorName: error instanceof Error ? error.name : 'UnknownError',
          ...(typeof error === 'object' && error !== null ? error : {}),
        }, 'ai.synthesis.validation_provider_retrying');
      }, 'synthesis');
      responseGenerationPath = 'model_synthesis';
      aiResponse = { ...aiResponse, content: ensureNairobiTimeZone(aiResponse.content) };
      responseValidation = validateGeneratedResponse(aiResponse.content);
      failedValidationChecks = getFailedValidationCheckNames(responseValidation.checks);
    } catch (error) {
      logger.warn({
        flowId,
        userId: request.userId,
        provider: dependencies.aiProvider.constructor.name,
        validationAttempt: validationRetryCount,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }, 'ai.synthesis.validation_retry_failed');
      break;
    }
  }
  if (!responseValidation.valid) {
    const safeReply = isCustomerConversation &&
        failedValidationChecks.length === 1 &&
        failedValidationChecks[0] === 'noOutsideChatPromiseConfirmation'
      ? createOutsideChatPromiseSafeReply(request.message)
      : undefined;
    const safeReplyValidation = safeReply
      ? validateGeneratedResponse(safeReply)
      : undefined;
    const deterministicReply = createDeterministicToolResponse(
      providerResults,
      executionStates,
      request.message,
      analysis,
    );
    const deterministicReplyValidation = deterministicReply
      ? validateGeneratedResponse(deterministicReply)
      : undefined;
    if (safeReply && safeReplyValidation?.valid) {
      logger.warn({
        flowId,
        userId: request.userId,
        failedChecks: failedValidationChecks,
        semanticRetryCount: validationRetryCount,
        fallbackUsed: true,
      }, 'ai.synthesis.validation_fallback_used');
      aiResponse = {
        ...aiResponse,
        provider: 'policy',
        model: 'outside-chat-promise-safe-fallback',
        content: safeReply,
      };
      responseValidation = safeReplyValidation;
      failedValidationChecks = [];
      responseGenerationPath = 'validated_customer_fallback';
      validationFallbackUsed = true;
    } else if (deterministicReply && deterministicReplyValidation?.valid) {
      logger.warn({
        flowId,
        userId: request.userId,
        failedChecks: failedValidationChecks,
        semanticRetryCount: validationRetryCount,
        fallbackUsed: true,
      }, 'ai.synthesis.validation_fallback_used');
      aiResponse = {
        ...aiResponse,
        provider: 'policy',
        model: 'validated-tool-result-fallback',
        content: deterministicReply,
      };
      responseValidation = deterministicReplyValidation;
      failedValidationChecks = [];
      responseGenerationPath = 'validated_customer_fallback';
      validationFallbackUsed = true;
    } else {
      if (executionId) {
        await executionTrace?.record(executionId, {
          stage: 'response_validation',
          status: 'failed',
          error: 'SynthesisResponseValidationError',
          output: {
            code: 'SYNTHESIS_RESPONSE_VALIDATION_FAILED',
            generatedResponseChecks: summarizeValidationChecks(initialResponseValidation.checks),
            semanticRetryCount: validationRetryCount,
            lastRetryResponseChecks: validationRetryCount > 0
              ? summarizeValidationChecks(responseValidation.checks)
              : undefined,
          },
        });
      }
      throw new SynthesisResponseValidationError(failedValidationChecks);
    }
  }
  let finalResponseCategory = validationFallbackUsed
    ? 'validated_customer_fallback'
    : 'model_synthesis';
  if (shouldComposeCustomerReply) {
    const independentLatestIntent = hasNonSchedulingCustomerIntent(latestIntelligence.customerIntents) &&
      !latestIntelligence.customerIntents.some((intent) =>
        ['availability_question', 'demo_or_meeting_request'].includes(intent));
    const organizationalCustomerReply = state.isProjectEnquiry ||
      (state.organizationalKnowledge.length > 0 && latestIntelligence.customerIntents.some((intent) =>
        intent === 'existing_client_support' ||
        intent === 'general_services_question' ||
        intent === 'sales_enquiry' ||
        intent === 'pricing_question'));
    const summary = independentLatestIntent
      ? {
          ...availabilitySummary,
          intent: organizationalCustomerReply ? 'organizational_enquiry' : availabilitySummary.intent,
          requestedTime: null,
          isFree: null,
          bookingStatus: 'not_booked',
          resolvedDate: null,
          lookupStatus: undefined,
          alternatives: [],
          suggestedTimes: [],
        }
      : organizationalCustomerReply
        ? { ...availabilitySummary, intent: 'organizational_enquiry' }
        : availabilitySummary;
    if (executionId) {
      await executionTrace?.record(executionId, {
        stage: 'compose_reply',
        status: 'started',
        input: { summary },
      });
    }
    const ownerName = await dependencies.resolveOwnerName?.(request.userId) ?? 'Wilfred';
    logger.info({
      flowId,
      resolvedDate: summary.resolvedDate,
      timeZone: summary.timeZone,
      searchWindow: summary.searchWindow,
      eventCount: summary.eventCount,
      isFree: summary.isFree,
      calendarState: summary.calendarState,
      refusalReason: summary.availabilityRefusalReason,
      suggestedTimes: summary.suggestedTimes,
    }, 'ai.availability.summary');
    let composed: string;
    try {
      composed = await composeReply({
        provider: dependencies.aiProvider,
        userId: request.userId,
        ownerName,
        customerMessage: request.message,
        summary,
        draftResponse: aiResponse.content,
        organizationalKnowledge: state.organizationalKnowledge,
        companyFacts: state.companyFacts,
        memoryFacts: memoryMatches.map(({ factText }) => factText),
        toolOutcomes: executionStates.map(({ tool, status, ...details }) => ({
          tool,
          status,
          ...('resultCount' in details ? { resultCount: details.resultCount } : {}),
        })),
        conversationHistory: request.conversationHistory,
        conversationSummary: request.conversationSummary,
        bookingState: independentLatestIntent ? undefined : request.bookingState,
        trace: async (event) => {
          if (!executionId) return;
          await executionTrace?.record(executionId, {
            stage: event.stage,
            status: getModelCallTraceStatus(event),
            input: event.input,
            output: event.output,
            durationMs: event.durationMs,
            metadata: {
              provider: dependencies.aiProvider.constructor.name,
              model: event.model,
              phase: 'customer_reply_composition',
            },
          });
        },
        onClaimRejection: async (claims) => {
          logger.warn({
            flowId,
            userId: request.userId,
            rejectedClaimCount: claims.length,
            topics: claims.map(({ topic }) => topic),
          }, 'ai.synthesis.business_claim_rejected');
          if (!executionId) return;
          await executionTrace?.record(executionId, {
            stage: 'business_claim_grounding',
            status: 'failed',
            output: {
              rejectedClaims: claims,
              rewriteRequired: true,
            },
            metadata: {
              provider: dependencies.aiProvider.constructor.name,
              phase: 'customer_reply_composition',
            },
          });
        },
      });
    } catch (error) {
      const failedChecks = error instanceof CustomerReplyValidationError
        ? error.failedChecks
        : undefined;
      if (executionId) {
        await executionTrace?.record(executionId, {
          stage: error instanceof ModelCallError
            ? 'model_call'
            : error instanceof CustomerReplyValidationError
              ? 'response_validation'
              : 'compose_reply',
          status: 'failed',
          error: error instanceof CustomerReplyValidationError
            ? error.code
            : error instanceof Error ? error.name : 'UnknownError',
          output: failedChecks ? { failedChecks } : undefined,
          metadata: {
            provider: dependencies.aiProvider.constructor.name,
            phase: 'customer_reply_composition',
          },
        });
      }
      throw error;
    }
    aiResponse = { ...aiResponse, content: composed };
    responseGenerationPath = 'compose_reply';
    finalResponseCategory = 'customer_reply';
    if (executionId) {
      await executionTrace?.record(executionId, {
        stage: 'compose_reply',
        status: 'completed',
        output: {
          responseLength: composed.length,
          summary,
          fallbackUsed: false,
        },
      });
    }
  }
  aiResponse = {
    ...aiResponse,
    content: isCustomerConversation
      ? appendAiDisclosureFooter(aiResponse.content)
      : aiResponse.content,
  };
  timings.synthesisMs = elapsedMs(synthesisStartedAt);
  if (executionId) {
    await executionTrace?.record(executionId, {
      stage: 'response_validation',
      status: 'completed',
      input: { generatedResponseLength: aiResponse.content.length },
      output: {
        ...responseValidation,
        replaced: validationFallbackUsed,
        initialValidation: initialResponseValidation,
        semanticRetryCount: validationRetryCount,
        provider: aiResponse.provider,
        model: aiResponse.model,
        fallbackUsed: validationFallbackUsed,
        ...(validationFallbackUsed
          ? { replacedFailedChecks: getFailedValidationCheckNames(initialResponseValidation.checks) }
          : {}),
        evidenceEvaluationOutcome,
        clarificationRequested: false,
        finalResponseCategory,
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
        fallbackUsed: validationFallbackUsed,
      },
    });
    await executionTrace?.record(executionId, {
      stage: 'response_generation',
      status: 'completed',
      output: {
        path: responseGenerationPath,
        provider: aiResponse.provider,
        model: aiResponse.model,
        evidenceEvaluationOutcome,
        clarificationRequested: false,
        finalResponseCategory,
      },
      metadata: {
        executionId,
        flowId,
        toolNames: executionStates.map(({ tool }) => tool),
        fallbackUsed: validationFallbackUsed,
        evidenceEvaluationOutcome,
        clarificationRequested: false,
        finalResponseCategory,
      },
    });
  }
  logger.info({ flowId, userId: request.userId, provider: aiResponse.provider, model: aiResponse.model, durationMs: timings.synthesisMs, responseLength: aiResponse.content.length, succeeded: true, fallback: validationFallbackUsed }, 'ai.synthesis.completed');
  logger.info({
    flowId,
    userId: request.userId,
    executionId,
    path: responseGenerationPath,
    responseSource: responseGenerationPath,
    evidenceEvaluationOutcome,
    clarificationRequested: false,
    finalResponseCategory,
  }, 'ai.response_generation.completed');

  let deliveryStatus: 'not_requested' | 'accepted' | 'simulated' | 'failed' = 'not_requested';
  let deliveryMessageId: string | undefined;
  if (request.phone && dependencies.whatsappService) {
    const deliveryStartedAt = process.hrtime.bigint();
    logger.info({ flowId, userId: request.userId, deliveryTarget: 'whatsapp', responseLength: aiResponse.content.length }, 'ai.delivery.started');
    try {
      const sent = await dependencies.whatsappService.sendTextMessage(
        request.phone,
        aiResponse.content,
        request.conversationKey,
      ) as { messages?: Array<{ id?: string }>; simulated?: boolean };
      timings.deliveryMs = elapsedMs(deliveryStartedAt);
      deliveryMessageId = sent?.messages?.[0]?.id;
      deliveryStatus = sent?.simulated ? 'simulated' : 'accepted';
      logger.info({
        flowId,
        userId: request.userId,
        durationMs: timings.deliveryMs,
        success: true,
        simulated: deliveryStatus === 'simulated',
        apiAcceptance: deliveryStatus === 'accepted',
        messageId: deliveryMessageId,
      }, 'ai.delivery.completed');
    } catch (error) {
      timings.deliveryMs = elapsedMs(deliveryStartedAt);
      deliveryStatus = 'failed';
      logger.error({ flowId, userId: request.userId, durationMs: timings.deliveryMs, success: false, errorName: error instanceof Error ? error.name : 'UnknownError' }, 'ai.delivery.completed');
    }
  }

  timings.totalMs = elapsedMs(flowStartedAt);
  const executedTools = toolResults?.map((result) => result.tool) ?? (toolResult ? [toolResult.tool] : []);
  logger.info({ flowId, userId: request.userId, provider: aiResponse.provider, model: aiResponse.model, toolsExecuted: executedTools, toolsExecutedCount: executedTools.length, totalMs: timings.totalMs, timings, finalResponseLength: aiResponse.content.length, deliveryStatus, deliveryMessageId, workflowStatus: deliveryStatus === 'failed' ? 'failed' : 'succeeded' }, 'ai.request.completed');

  const normalizedPrimaryRaw = toolResult?.success === false
    ? (typeof toolResult.error === 'object' && toolResult.error !== null && /INVALID_ARGUMENTS/.test(toolResult.error.code)
      ? { ...toolResult, validationStatus: 'invalid' }
      : toolResult)
    : rawToolResults?.length === 1
      ? rawToolResults[0] ?? rawToolResult ?? (toolResults?.[0]?.success === false ? toolResults[0] : null)
      : rawToolResult ?? toolResult ?? null;
  return {
    flowId,
    userId: request.userId,
    intent: toolResult?.tool ?? 'general-response',
    memoryMatches,
    toolResult: normalizedPrimaryRaw,
    ...(rawToolResults && rawToolResults.length > 1 ? { toolResults: rawToolResults } : {}),
    availableTools: toolList,
    response: aiResponse.content,
    provider: aiResponse.provider,
    model: aiResponse.model,
    responseSource: responseGenerationPath,
    generatedAt: new Date().toISOString(),
    timings,
    workflowStatus: deliveryStatus === 'failed' ? 'failed' : 'succeeded',
    deliveryStatus,
    deliveryMessageId,
    sentByAi: deliveryStatus === 'accepted' || deliveryStatus === 'simulated' ||
      Boolean(request.conversationKey),
    fallbackUsed: validationFallbackUsed,
  };
}

export function finishDirect(
  state: OrchestratorState,
  response: string,
  provider: string,
  model: string,
  toolResult?: unknown,
  metadata: {
    responseSource?: string;
    fallbackUsed?: boolean;
    fallbackReason?: string;
  } = {},
) {
  const { request, flowId, flowStartedAt, timings, memoryMatches, toolList } = state;
  timings.totalMs = elapsedMs(flowStartedAt);
  logger.info({
    flowId,
    userId: request.userId,
    provider,
    model,
    responseSource: metadata.responseSource ?? provider,
    fallbackUsed: metadata.fallbackUsed ?? false,
    ...(metadata.fallbackReason ? { fallbackReason: metadata.fallbackReason } : {}),
    toolsExecuted: [],
    toolsExecutedCount: 0,
    totalMs: timings.totalMs,
    timings,
    finalResponseLength: response.length,
    deliveryStatus: 'not_requested',
    workflowStatus: 'succeeded',
  }, 'ai.request.completed');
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
    responseSource: metadata.responseSource ?? provider,
    generatedAt: new Date().toISOString(),
    timings,
    workflowStatus: 'succeeded',
    deliveryStatus: 'not_requested',
    fallbackUsed: metadata.fallbackUsed ?? false,
  };
}
