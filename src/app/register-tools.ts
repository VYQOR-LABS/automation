import { createHash } from 'node:crypto';
import { logger } from '../lib/logger.js';
import { z } from 'zod';
import { config } from '../config.js';
import { interpretCalendarEvent } from '../modules/google/calendar/event-interpreter.js';
import {
  analyzeCalendarSchedulingEvents,
  getSchedulingPeriodDateBounds,
  isCompoundSchedulingPreference,
  normalizeSchedulingQuery,
  parseSchedulingPreferences,
  type SchedulingAvailabilityPeriod,
} from '../modules/google/calendar/scheduling.js';
import { interpretGmailMessage } from '../modules/google/gmail-result-interpreter.js';
import type { CalendarService } from '../modules/google/calendar.service.js';
import type { CalendarLookupPeriod } from '../modules/google/calendar/time-range.js';
import type { GmailService } from '../modules/google/gmail.service.js';
import { GoogleAuthError } from '../modules/google/google.service.js';
import {
  gmailSearchArgumentsSchema,
  gmailSearchParameters,
} from '../modules/google/gmail-search-schema.js';
import { IntelligenceService } from '../modules/intelligence/intelligence.service.js';
import { ToolRegistry } from '../modules/tools/tool-registry.js';
import { googleFailure } from './routes/shared.js';

const optionalNonEmptyString = (maxLength: number) => z.preprocess(
  (value) => typeof value === 'string' && !value.trim() ? undefined : value,
  z.string().trim().min(1).max(maxLength).optional(),
);
const CALENDAR_SEARCH_STOP_WORDS = new Set([
  'about', 'and', 'booking', 'call', 'calendar', 'client', 'customer', 'demo', 'event',
  'find', 'for', 'have', 'meeting', 'our', 'project', 'scheduled', 'search', 'the', 'when',
  'with',
]);

function matchesBroaderCalendarSearch(
  event: { summary?: string; description?: string },
  query: string,
) {
  const searchTerms = query.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter((term) =>
    term.length > 2 && !CALENDAR_SEARCH_STOP_WORDS.has(term),
  ) ?? [];
  if (searchTerms.length === 0) return false;
  const searchableText = `${event.summary ?? ''} ${event.description ?? ''}`
    .toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ');
  return searchTerms.some((term) => searchableText.includes(term));
}

function getRequestedRecency(message: string) {
  const dayRange = /\b(?:last|past)\s+(\d{1,3})\s+days?\b/i.exec(message);
  if (dayRange) return `newer_than:${Number(dayRange[1])}d`;
  const weekRange = /\b(?:last|past)\s+(\d{1,2})\s+weeks?\b/i.exec(message);
  if (weekRange) return `newer_than:${Number(weekRange[1]) * 7}d`;
  const monthRange = /\b(?:last|past)\s+(\d{1,2})\s+months?\b/i.exec(message);
  if (monthRange) return `newer_than:${Number(monthRange[1])}m`;
  if (/\b(?:last|past)\s+month\b/i.test(message)) return 'newer_than:1m';
  if (/\b(recent|recently|lately)\b/i.test(message)) return 'newer_than:30d';
  return undefined;
}

function isCustomerMeetingEmailRequest(message: string) {
  return /\b(?:meeting|appointment|session|discussion|call)\b/i.test(message) &&
    /\b(?:email|gmail|inbox|message|customer|client|request|received|sent)\b/i.test(message);
}

function isGenericMeetingSearchTerm(value: string) {
  return /\b(?:meeting|appointment|session|discussion|call|available|availability|schedule|scheduling|confirm|reschedule|client|customer|email|gmail|inbox|message|request|website|web site|project|remaining work|next steps|pending tasks|delivery|tomorrow|today|yesterday)\b/i
    .test(value);
}

function quoteGmailTerm(value: string) {
  return `"${value.replace(/["\\\r\n]/g, ' ').trim()}"`;
}

function createGmailSearchQueries(input: Record<string, unknown>) {
  const maxQueries = 8;
  const queries: string[] = [];
  const message = typeof input.message === 'string' ? input.message : '';
  const extracted = new IntelligenceService().understand(message);
  const primaryQuery = typeof input.query === 'string' ? input.query.trim() : '';
  const searchQueries = Array.isArray(input.searchQueries) ? input.searchQueries : [];
  const plannerRecency = [primaryQuery, ...searchQueries]
    .map((query) => typeof query === 'string'
      ? /\bnewer_than:\d+[dmy]\b/i.exec(query)?.[0]
      : undefined)
    .find(Boolean);
  const meetingEmailRequest = isCustomerMeetingEmailRequest(message);
  const requestedRecency = getRequestedRecency(message) ?? plannerRecency ??
    (meetingEmailRequest ? 'newer_than:180d' : undefined);
  const addQuery = (value: unknown) => {
    if (typeof value !== 'string') return;
    let query = value.trim().slice(0, 500);
    if (!query) return;
    const searchableWords = query
      .replace(/\b[a-z_]+:[^\s]+/gi, ' ')
      .match(/[a-z][a-z0-9]*/gi) ?? [];
    const instructionWords = new Set([
      'review', 'analyze', 'analyse', 'identify', 'summarize', 'summarise',
      'explain', 'rank', 'highlight', 'connect', 'related', 'important',
      'findings', 'messages', 'message', 'emails', 'email', 'notifications',
      'notification', 'recent', 'last', 'days', 'day', 'from', 'my', 'the',
      'and', 'or', 'to', 'for', 'in',
    ]);
    if (
      searchableWords.length > 0 &&
      searchableWords.every((word) => instructionWords.has(word.toLowerCase()))
    ) return;
    if (requestedRecency) {
      query = query.replace(/\bnewer_than:\d+[dmy]\b/gi, '').trim();
      query = [query, requestedRecency].filter(Boolean).join(' ');
    }
    if (query && !queries.some((existing) => existing.toLowerCase() === query.toLowerCase())) {
      queries.push(query.slice(0, 500));
    }
  };
  const requestedTopics = Array.isArray(input.requestedTopics)
    ? input.requestedTopics.filter((topic): topic is string => typeof topic === 'string')
      .map((topic) => topic.trim())
      .filter(Boolean)
      .slice(0, maxQueries)
    : [];
  const requestedEntities = Array.isArray(input.requestedEntities)
    ? input.requestedEntities.filter((entity): entity is string => typeof entity === 'string')
      .map((entity) => entity.trim())
      .filter(Boolean)
      .slice(0, maxQueries)
    : [];
  if (meetingEmailRequest) {
    const extractedEntities = extracted.entities
      .filter(({ kind }) => kind !== 'date' && kind !== 'location')
      .map(({ resolved, original }) => resolved ?? original);
    const projectTerms = [...new Set([
      ...requestedEntities,
      ...requestedTopics,
      ...extractedEntities,
    ].filter((term) => term && !isGenericMeetingSearchTerm(term)))].slice(0, 5);
    const projectGroup = projectTerms.length
      ? `{${projectTerms.map(quoteGmailTerm).join(' ')}} `
      : '';
    addQuery(`in:anywhere ${projectGroup}{meeting appointment session discussion call}`);
    addQuery(`in:anywhere ${projectGroup}{available availability propose schedule reschedule confirm}`);
    if (projectGroup) {
      addQuery(`in:anywhere ${projectGroup}{"remaining work" "next steps" "pending tasks" delivery}`);
    }
  }
  for (const query of searchQueries) {
    addQuery(query);
    if (queries.length >= maxQueries) return queries;
  }
  for (const topic of [...requestedTopics, ...requestedEntities]) {
    addQuery(`"${topic.replace(/["\\]/g, ' ')}"`);
    if (queries.length >= maxQueries) return queries;
  }
  addQuery(primaryQuery);
  if (queries.length >= maxQueries) return queries;

  const requestedPerson = [
    /\bfrom\s+(.+?)(?=\s+(?:and|about|with|regarding|recently|today|yesterday|last|this|tell|find|search|check|look|show)\b|[?.!,]|$)/,
    /\b(?:did|has|have)\s+(.+?)\s+(?:send|email|share|invite|write)\b/,
  ].map((pattern) => pattern.exec(message.toLowerCase())?.[1]?.trim().replace(/\s+/g, ' '))
    .find((value) => value &&
      value.length <= 80 &&
      value.split(' ').length <= 4 &&
      !value.split(' ').some((word) =>
        ['anyone', 'person', 'sender', 'somebody', 'someone', 'this', 'user'].includes(word)));
  if (requestedPerson) {
    const safeName = requestedPerson.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
    addQuery(`"${safeName}"`);
    if (queries.length >= maxQueries) return queries;
  }
  {
    const terms = (Array.isArray(input.searchTerms)
      ? input.searchTerms
      : extracted.searchTerms)
      .filter((term): term is string => typeof term === 'string')
      .map((term) => term.trim().replace(/[\r\n"]/g, ' '))
      .filter(Boolean)
      .slice(0, 8);
    if (terms.length > 0) addQuery(terms.map((term) => `"${term}"`).join(' OR '));
  }
  if (!queries.length) addQuery('in:anywhere');
  return queries.slice(0, maxQueries);
}

export function registerAppTools(
  calendarService: CalendarService,
  gmailService: Pick<GmailService, 'listMessages' | 'getMessage'> &
    Partial<Pick<GmailService, 'getThread'>>,
  liveCalendarLookups = true,
) {
  const toolRegistry = new ToolRegistry();
  toolRegistry.register({
    name: 'memory_search',
    description: 'Search user memory for personal facts and context.',
    risk: 'low',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', maxLength: 500 } },
      required: ['query'],
      additionalProperties: false,
    },
    validateInput: (input) => z.object({
      query: z.string().min(1).max(500),
    }).strict().parse(input),
    execute: async (input) => ({
      tool: 'memory_search',
      query: input.query,
      results: [],
    }),
  });
  toolRegistry.register({
    name: 'calendar_lookup',
    description: 'Inspect the user calendar for upcoming or date-bounded events.',
    risk: 'low',
    parameters: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: [
            'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight',
            'tomorrow', 'this_week', 'this_weekend', 'next_week', 'last_week', 'this_month',
            'last_month', 'next_month', 'upcoming',
          ],
        },
        timeZone: { type: 'string', minLength: 1, maxLength: 100 },
        q: { type: 'string', minLength: 1, maxLength: 200 },
        startDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        endDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      },
      additionalProperties: false,
    },
    validateInput: (input) => z.object({
      period: z.enum([
        'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight',
        'tomorrow', 'this_week', 'this_weekend', 'next_week', 'last_week', 'this_month',
        'last_month', 'next_month', 'upcoming',
      ]).optional(),
      timeZone: optionalNonEmptyString(100),
      q: optionalNonEmptyString(200),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }).strict().superRefine((value, context) => {
      const validDate = (date: string) => {
        const parsed = new Date(`${date}T00:00:00.000Z`);
        return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
      };
      if (value.startDate && !validDate(value.startDate)) {
        context.addIssue({ code: 'custom', path: ['startDate'], message: 'Invalid start date.' });
      }
      if (value.endDate && !validDate(value.endDate)) {
        context.addIssue({ code: 'custom', path: ['endDate'], message: 'Invalid end date.' });
      }
      if (value.endDate && !value.startDate) {
        context.addIssue({ code: 'custom', path: ['endDate'], message: 'endDate requires startDate.' });
      }
      if (value.startDate && value.endDate && value.endDate < value.startDate) {
        context.addIssue({ code: 'custom', path: ['endDate'], message: 'endDate must not precede startDate.' });
      }
      if (value.timeZone) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: value.timeZone }).format(new Date());
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          context.addIssue({ code: 'custom', path: ['timeZone'], message: 'Invalid time zone.' });
        }
      }
    }).parse(input),
    execute: async (input) => {
      const message = typeof input.message === 'string' ? input.message.toLowerCase() : '';
      const fallbackPeriod: CalendarLookupPeriod = message.includes('this morning')
        ? 'this_morning'
        : message.includes('this afternoon')
          ? 'this_afternoon'
          : message.includes('tonight')
            ? 'tonight'
        : message.includes('yesterday')
          ? 'yesterday'
          : message.includes('tomorrow')
            ? 'tomorrow'
            : message.includes('last week')
              ? 'last_week'
              : message.includes('next week')
                ? 'next_week'
                : message.includes('this weekend')
                  ? 'this_weekend'
                : message.includes('next month')
                  ? 'next_month'
                : message.includes('this week')
                  ? 'this_week'
                  : message.includes('last month')
                    ? 'last_month'
                    : message.includes('this month')
                      ? 'this_month'
                      : message.includes('today')
                        ? 'today'
                        : 'upcoming';
      const period = typeof input.period === 'string'
        ? input.period as CalendarLookupPeriod
        : fallbackPeriod;
      const timeZone = typeof input.timeZone === 'string' ? input.timeZone : config.appTimeZone;
      const searchQuery = typeof input.q === 'string' ? input.q : undefined;
      const mentionedDates = [...message.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map(([date]) => date);
      const startDate = typeof input.startDate === 'string' ? input.startDate : mentionedDates[0];
      const endDate = typeof input.endDate === 'string' ? input.endDate : mentionedDates[1];
      try {
        const upcoming = period === 'upcoming' && !startDate;
        let events = liveCalendarLookups
          ? await calendarService.listEvents({
              period,
              timeZone,
              q: searchQuery,
              startDate,
              endDate,
            }, upcoming ? 50 : 2500, upcoming ? 50 : Number.POSITIVE_INFINITY)
          : [];
        let broaderRetryUsed = false;
        let broaderSearchEventCount = 0;
        if (liveCalendarLookups && searchQuery && events.length === 0) {
          broaderRetryUsed = true;
          const broaderEvents = await calendarService.listEvents({
            period,
            timeZone,
            startDate,
            endDate,
          }, upcoming ? 50 : 2500, upcoming ? 50 : Number.POSITIVE_INFINITY);
          broaderSearchEventCount = broaderEvents.length;
          events = broaderEvents.filter((event) =>
            matchesBroaderCalendarSearch(event, searchQuery));
        }
        const interpretedEvents = events.map((event) => interpretCalendarEvent(event));
        const intelligence = new IntelligenceService();
        const decision = intelligence.understand(typeof input.message === 'string' ? input.message : '');
        const ranked = intelligence.rankCalendarEvents(interpretedEvents, decision);
        const selectedEvents = upcoming
          ? interpretedEvents.reduce<typeof interpretedEvents>((selected, event) => {
              if (event.interpretation.cancelled) return selected;
              if (event.recurringEventId &&
                selected.some(({ recurringEventId }) => recurringEventId === event.recurringEventId)) {
                return selected;
              }
              selected.push(event);
              return selected;
            }, []).slice(0, 10)
          : interpretedEvents;
        const selectedEventIds = new Set(selectedEvents.map(({ id }) => id));
        return {
          success: true,
          tool: 'calendar_lookup',
          data: {
            query: {
              period,
              timeZone,
              ...(searchQuery ? { q: searchQuery } : {}),
              ...(startDate ? { startDate } : {}),
              ...(endDate ? { endDate } : {}),
              ...(!liveCalendarLookups ? { mode: 'simulated' } : {}),
            },
            events: selectedEvents,
            ...(searchQuery
              ? {
                  search: {
                    state: selectedEvents.length > 0 ? 'FOUND' : 'NOT_FOUND',
                    broaderRetryUsed,
                    broaderSearchEventCount,
                    matchingEventCount: selectedEvents.length,
                  },
                }
              : {}),
            ...(!liveCalendarLookups ? { simulated: true } : {}),
            rankedMatches: ranked
              .filter((match) => {
                if (match.score <= 0 || !match.value || typeof match.value !== 'object') return false;
                const id = (match.value as { id?: unknown }).id;
                return typeof id === 'string' && selectedEventIds.has(id);
              })
              .slice(0, 5)
              .map((match) => ({ data: match.value, score: match.score, evidence: match.evidence })),
          },
        };
      } catch (error) {
        return googleFailure(error, 'calendar_lookup').result;
      }
    },
  });
  toolRegistry.register({
    name: 'calendar_scheduling_lookup',
    description: 'Read matching historical calendar meetings and next-week commitments to suggest conflict-free candidate times; never creates or modifies events.',
    risk: 'low',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', minLength: 1, maxLength: 200 },
        timeZone: { type: 'string', minLength: 1, maxLength: 100 },
        period: {
          type: 'string',
          enum: ['tomorrow', 'this_week', 'this_weekend', 'next_week', 'next_month'],
        },
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        durationMinutes: { type: 'integer', minimum: 1, maximum: 480 },
        preferenceText: { type: 'string', maxLength: 500 },
        preferredTime: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
        dayPart: { type: 'string', enum: ['morning', 'afternoon', 'evening'] },
        customerTimeZone: { type: 'string', minLength: 1, maxLength: 100 },
        customerTimeZoneLabel: { type: 'string', minLength: 1, maxLength: 40 },
        customerDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        customerStartTime: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
        customerEndTime: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
        nairobiStartTime: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
        nairobiEndTime: { type: 'string', pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$' },
      },
      additionalProperties: false,
    },
    validateInput: (input) => z.object({
      q: z.string().trim().min(1).max(200).optional(),
      timeZone: optionalNonEmptyString(100),
      period: z.enum(['tomorrow', 'this_week', 'this_weekend', 'next_week', 'next_month']).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      durationMinutes: z.number().int().min(1).max(480).optional(),
      preferenceText: z.string().max(500).optional(),
      preferredTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
      dayPart: z.enum(['morning', 'afternoon', 'evening']).optional(),
      customerTimeZone: optionalNonEmptyString(100),
      customerTimeZoneLabel: optionalNonEmptyString(40),
      customerDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      customerStartTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
      customerEndTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
      nairobiStartTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
      nairobiEndTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
    }).strict().superRefine((value, context) => {
      if (!value.timeZone) return;
      try {
        new Intl.DateTimeFormat('en', { timeZone: value.timeZone }).format(new Date());
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        context.addIssue({ code: 'custom', path: ['timeZone'], message: 'Invalid time zone.' });
      }
    }).parse(input),
    execute: async (input) => {
      const timeZone = typeof input.timeZone === 'string'
        ? input.timeZone
        : config.appTimeZone;
      const now = new Date();
      const today = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(now);
      const dateValues = Object.fromEntries(today.map(({ type, value }) => [type, value]));
      const historicalEndDate = `${dateValues.year}-${dateValues.month}-${dateValues.day}`;
      const query = typeof input.q === 'string' ? input.q : undefined;
      const normalizedQuery = query ? normalizeSchedulingQuery(query) : undefined;
      const period = (input.period ?? 'next_week') as SchedulingAvailabilityPeriod;
      const periodBounds = input.date
        ? { startDate: String(input.date), endDate: String(input.date) }
        : getSchedulingPeriodDateBounds(period, timeZone, now);
      const preferenceText = String(input.preferenceText ?? '');
      const compoundPreference = isCompoundSchedulingPreference(preferenceText);
      const extractedPreferences = parseSchedulingPreferences(preferenceText);
      const dayPart: 'morning' | 'afternoon' | 'evening' | undefined =
        input.dayPart === 'morning'
        ? 'morning'
        : input.dayPart === 'afternoon'
          ? 'afternoon'
          : input.dayPart === 'evening'
            ? 'evening'
            : undefined;
      const preferences = {
        ...extractedPreferences,
        ...(!compoundPreference && typeof input.preferredTime === 'string'
          ? { preferredTime: input.preferredTime }
          : {}),
        ...(!compoundPreference && dayPart ? { dayPart } : {}),
        ...(preferenceText ? { preferenceText } : {}),
      };
      const settled = liveCalendarLookups
        ? await Promise.allSettled([
            query
              ? calendarService.listEvents({
                  startDate: '1970-01-01',
                  endDate: historicalEndDate,
                  timeZone,
                  q: normalizedQuery,
                }, 2500)
              : Promise.resolve([]),
            calendarService.listEvents({
              ...periodBounds,
              timeZone,
            }, 2500),
          ])
        : [
            { status: 'fulfilled' as const, value: [] },
            { status: 'fulfilled' as const, value: [] },
          ];
      const historical = settled[0]!;
      const nextWeek = settled[1]!;
      const branchError = (result: PromiseSettledResult<unknown>) => {
        if (result.status === 'fulfilled') return undefined;
        return googleFailure(result.reason, 'calendar_scheduling_lookup').result.error;
      };
      const historicalEvents = historical.status === 'fulfilled'
        ? historical.value
        : [];
      const availabilityEvents = nextWeek.status === 'fulfilled'
        ? nextWeek.value
        : [];
      const analysis = analyzeCalendarSchedulingEvents(
        historicalEvents,
        availabilityEvents,
        timeZone,
        now,
        period,
        preferences,
        typeof input.durationMinutes === 'number' ? input.durationMinutes : undefined,
        typeof input.date === 'string' ? input.date : undefined,
      );
      const historicalError = branchError(historical);
      const nextWeekError = branchError(nextWeek);
      if (historicalError && nextWeekError) {
        return {
          success: false,
          tool: 'calendar_scheduling_lookup',
          error: {
            code: 'CALENDAR_SCHEDULING_LOOKUP_FAILED',
            message: 'Historical and next-week calendar lookups both failed.',
            historicalError,
            nextWeekError,
          },
        };
      }
      return {
        success: true,
        tool: 'calendar_scheduling_lookup',
        data: {
          query: {
            ...(query ? { q: query, normalizedQ: normalizedQuery } : {}),
            timeZone,
            availabilityPeriod: period,
            ...(typeof input.date === 'string' ? { date: input.date } : {}),
            historicalStartDate: '1970-01-01',
            historicalEndDate,
            availabilityStartDate: periodBounds.startDate,
            availabilityEndDate: periodBounds.endDate,
            ...(!liveCalendarLookups ? { mode: 'simulated' } : {}),
            ...(typeof input.durationMinutes === 'number'
              ? { durationMinutes: input.durationMinutes }
              : {}),
            ...(typeof input.customerTimeZone === 'string' ? {
             customerWindow: {
               timeZone: input.customerTimeZone,
               timeZoneLabel: input.customerTimeZoneLabel,
               date: input.customerDate,
               startTime: input.customerStartTime,
               endTime: input.customerEndTime,
               nairobiStartTime: input.nairobiStartTime,
               nairobiEndTime: input.nairobiEndTime,
             },
            } : {}),
            ...preferences,
          },
          retrieval: {
            historicalStatus: historicalError ? 'failed' : 'completed',
            historicalError,
            availabilityStatus: nextWeekError ? 'failed' : 'completed',
            availabilityError: nextWeekError,
            partial: Boolean(historicalError || nextWeekError),
          },
          ...(!liveCalendarLookups ? { simulated: true } : {}),
          ...analysis,
          ...(nextWeekError ? { candidateSlots: [] } : {}),
        },
      };
    },
  });
  toolRegistry.register({
    name: 'gmail_search',
    description: 'Search Gmail messages and retrieve full message content for relevant email candidates.',
    risk: 'low',
    parameters: gmailSearchParameters,
    validateInput: (input) => gmailSearchArgumentsSchema.parse(input),
    execute: async (input) => {
      try {
        const requestMessage = typeof input.message === 'string' ? input.message : '';
        const intelligence = new IntelligenceService();
        const decision = intelligence.understand(requestMessage);
        const searchTerms = Array.isArray(input.searchTerms)
          ? input.searchTerms.filter((term): term is string => typeof term === 'string').slice(0, 8)
          : decision.searchTerms.slice(0, 8);
        const requestedTopics = [...new Set([
          ...(Array.isArray(input.requestedTopics)
            ? input.requestedTopics.filter((topic): topic is string => typeof topic === 'string')
            : []),
        ])].slice(0, 8);
        const requestedEntities = [...new Set([
          ...(Array.isArray(input.requestedEntities)
            ? input.requestedEntities.filter((entity): entity is string => typeof entity === 'string')
            : []),
          ...decision.entities
            .filter(({ kind }) => kind !== 'date' && kind !== 'location')
            .map(({ resolved, original }) => resolved ?? original),
        ])].slice(0, 8);
        const queries = createGmailSearchQueries({
          ...input,
          searchTerms,
          requestedEntities,
        });
        const senderAddresses = queries.flatMap((query) =>
          [...query.matchAll(/\bfrom:([^\s]+)/gi)].map((match) => match[1] ?? ''));
        const relevanceEntities = [...new Set([...requestedEntities, ...senderAddresses])];
        const maxResults = typeof input.maxResults === 'number' ? input.maxResults : 5;
        const retrievalStartedAt = process.hrtime.bigint();
        logger.info({
          flowId: input.flowId,
          tool: 'gmail_search',
          queryCount: queries.length,
          queryFingerprints: queries.map((query) => ({
            hash: createHash('sha256').update(query).digest('hex').slice(0, 16),
            length: query.length,
          })),
          meetingRequestIntent: isCustomerMeetingEmailRequest(requestMessage),
          maxResults,
        }, 'ai.gmail.search.started');
        const searches = await Promise.allSettled(
          queries.map((query) => gmailService.listMessages(query, maxResults)),
        );
        const searchFailures = searches.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        const successfulSearches = searches.filter(
          (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof gmailService.listMessages>>> =>
            result.status === 'fulfilled',
        );
        const failedQueries = searches.flatMap((result, index) =>
          result.status === 'rejected'
            ? [{
                query: queries[index],
                errorName: result.reason instanceof Error ? result.reason.name : 'UnknownError',
              }]
            : []);
        if (successfulSearches.length === 0 && searchFailures.length > 0) {
          throw searchFailures[0]!.reason;
        }
        const uniqueMatches = new Map<string, { id: string; threadId?: string | null }>();
        const resultsByQuery = successfulSearches.map(({ value }) => value);
        const maxCandidates = 30;
        for (let index = 0; index < maxResults && uniqueMatches.size < maxCandidates; index += 1) {
          for (const matches of resultsByQuery) {
            const match = matches[index];
            if (match && typeof match.id === 'string' && match.id.length > 0) {
              uniqueMatches.set(match.id, {
                id: match.id,
                ...(typeof match.threadId === 'string' ? { threadId: match.threadId } : {}),
              });
            }
            if (uniqueMatches.size >= maxCandidates) break;
          }
        }
        logger.info({
          flowId: input.flowId,
          tool: 'gmail_search',
          successfulQueryCount: successfulSearches.length,
          failedQueryCount: searchFailures.length,
          uniqueCandidateCount: uniqueMatches.size,
        }, 'ai.gmail.search.completed');
        const candidates = [...uniqueMatches.values()]
          .filter((match): match is typeof match & { id: string } =>
            typeof match.id === 'string' && match.id.length > 0)
          .slice(0, maxCandidates);
        const messageRetrievals = await Promise.allSettled(candidates.map(async ({ id, threadId }) => {
          if (!threadId || !gmailService.getThread) return gmailService.getMessage(id);
          const conversationMessages = await gmailService.getThread(threadId);
          const matchedMessage = conversationMessages.find((message) => message.id === id) ??
            await gmailService.getMessage(id);
          const orderedMessages = [...conversationMessages].sort((left, right) =>
            Number(left.internalDate ?? 0) - Number(right.internalDate ?? 0));
          const latestIncoming = [...orderedMessages].reverse().find((message) =>
            !message.labelIds?.includes('SENT'));
          const latestOwnerReply = [...orderedMessages].reverse().find((message) =>
            message.labelIds?.includes('SENT'));
          const latestIncomingTime = Number(latestIncoming?.internalDate);
          const latestOwnerReplyTime = Number(latestOwnerReply?.internalDate);
          const ownerRepliedAfterLatestIncoming = latestIncoming &&
            Number.isFinite(latestIncomingTime)
            ? Number.isFinite(latestOwnerReplyTime) &&
              latestOwnerReplyTime > latestIncomingTime
            : undefined;

          return {
            ...matchedMessage,
            conversation: {
              threadId,
              messageCount: orderedMessages.length,
              ...(latestIncoming?.id ? { latestIncomingMessageId: latestIncoming.id } : {}),
              ...(ownerRepliedAfterLatestIncoming !== undefined
                ? { ownerRepliedAfterLatestIncoming }
                : {}),
              messages: orderedMessages.slice(-10).map((message) =>
                interpretGmailMessage(message)),
            },
          };
        }));
        const rejectedRetrievals = messageRetrievals.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (
          rejectedRetrievals.length > 0 &&
          rejectedRetrievals.length === messageRetrievals.length &&
          rejectedRetrievals.some(({ reason }) =>
            reason instanceof GoogleAuthError ||
            (typeof reason === 'object' && reason !== null &&
              'response' in reason &&
              typeof reason.response === 'object' && reason.response !== null &&
              'status' in reason.response &&
              (reason.response.status === 401 || reason.response.status === 403)))
        ) {
          throw rejectedRetrievals[0]!.reason;
        }
        const messages = messageRetrievals
          .filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof gmailService.getMessage>>> =>
            result.status === 'fulfilled')
          .map(({ value }) => value);
        const failedMessageCount = messageRetrievals.length - messages.length;
        const retrievalDurationMs =
          Number(process.hrtime.bigint() - retrievalStartedAt) / 1_000_000;
        const interpretationStartedAt = process.hrtime.bigint();
        const interpreted = messages.map((message) => interpretGmailMessage(message));
        const interpretationDurationMs =
          Number(process.hrtime.bigint() - interpretationStartedAt) / 1_000_000;
        const rankedCandidates = intelligence.rankGmailResults(
          interpreted,
          decision,
          requestedTopics,
          relevanceEntities,
        );
        const seenThreads = new Set<string>();
        const distinctCandidates = rankedCandidates.filter(({ value }, index) => {
          if (!value || typeof value !== 'object') return true;
          const message = value as Record<string, unknown>;
          const threadId = typeof message.threadId === 'string' ? message.threadId : undefined;
          const id = typeof message.id === 'string' ? message.id : `result-${index}`;
          const key = threadId || id;
          if (seenThreads.has(key)) return false;
          seenThreads.add(key);
          return true;
        });
        const relevantCandidates = distinctCandidates.filter(({ relevance }) =>
          relevance !== 'unrelated');
        const ranked = relevantCandidates.slice(0, 5);
        const rejectedCount = distinctCandidates
          .filter(({ relevance }) => relevance === 'unrelated').length;
        const toRankingRecord = (match: (typeof distinctCandidates)[number]) => {
          const message = match.value && typeof match.value === 'object'
            ? match.value as Record<string, unknown>
            : {};
          const relevance = match.relevance ?? 'unrelated';
          return {
            id: message.id,
            threadId: message.threadId,
            from: message.from,
            subject: message.subject,
            date: message.receivedAt && typeof message.receivedAt === 'object'
              ? (message.receivedAt as { iso?: unknown }).iso
              : message.date,
            relevanceScore: match.score,
            relevance,
            classification: relevance === 'direct_match'
              ? 'directly_relevant'
              : relevance === 'strong_contextual_match'
                ? 'indirectly_relevant'
                : relevance === 'unrelated'
                  ? 'unrelated'
                  : 'potentially_relevant',
            evidence: match.evidence,
          };
        };
        const candidateRankings = distinctCandidates.map(toRankingRecord);
        const relevanceDiagnostics = distinctCandidates.map(({ score, relevance, evidence }) => ({
          score,
          relevance,
          ...(relevance === 'unrelated'
            ? {
                rejectionReason: evidence.some((item) =>
                  item.includes('lacks a human-initiated meeting request'))
                  ? 'missing_human_meeting_request'
                  : evidence.some((item) =>
                    item.includes('does not contain the requested project context'))
                    ? 'missing_project_context'
                    : 'insufficient_request_relevance',
              }
            : {}),
        }));
        const partial = failedMessageCount > 0 || searchFailures.length > 0;
        const totalMs = Number(process.hrtime.bigint() - retrievalStartedAt) / 1_000_000;
        logger.info({
          flowId: input.flowId,
          tool: 'gmail_search',
          queryTermCount: searchTerms.length,
          retrievedMessageCount: messages.length,
          returnedMessageCount: ranked.length,
          failedMessageCount,
          failedQueryCount: searchFailures.length,
          deduplicatedThreadCount: rankedCandidates.length - new Set(
            interpreted.map((message) => message.threadId || message.id).filter(Boolean),
          ).size,
          fullBodyCount: messages.filter((message) => typeof message.body === 'string').length,
          retrievalDurationMs,
          interpretationDurationMs,
          totalMs,
          partial,
          returnedCandidateCount: ranked.length,
          rejectedCandidateCount: rejectedCount,
          relevanceDiagnostics,
        }, 'ai.gmail.retrieval_interpreted');
        return {
          success: true,
          tool: 'gmail_search',
          data: {
            messages: ranked.map((match) => match.value),
            retrieval: {
              queryCount: queries.length,
              searchQueries: queries,
              searchTerms,
              requestedTopics,
              requestedEntities: relevanceEntities,
              failedQueryCount: searchFailures.length,
              failedQueries,
              candidateCount: uniqueMatches.size,
              rejectedCount,
              messageCount: ranked.length,
              fullBodyCount: ranked.filter((match) =>
                Boolean(match.value && typeof match.value === 'object' &&
                  'body' in match.value && typeof match.value.body === 'string'),
              ).length,
              failedMessageCount,
              partial,
              durationMs: totalMs,
              interpretationDurationMs,
            },
            rankedMatches: candidateRankings,
          },
        };
      } catch (error) {
        return googleFailure(error, 'gmail_search').result;
      }
    },
  });
  return toolRegistry;
}
