import { logger } from '../lib/logger.js';
import { z } from 'zod';
import { interpretCalendarEvent } from '../modules/google/calendar/event-interpreter.js';
import { interpretGmailMessage } from '../modules/google/gmail-result-interpreter.js';
import type { CalendarService } from '../modules/google/calendar.service.js';
import type { CalendarLookupPeriod } from '../modules/google/calendar/time-range.js';
import type { GmailService } from '../modules/google/gmail.service.js';
import { GoogleAuthError } from '../modules/google/google.service.js';
import { IntelligenceService } from '../modules/intelligence/intelligence.service.js';
import { ToolRegistry } from '../modules/tools/tool-registry.js';
import { googleFailure } from './routes/shared.js';

const optionalNonEmptyString = (maxLength: number) => z.preprocess(
  (value) => typeof value === 'string' && !value.trim() ? undefined : value,
  z.string().trim().min(1).max(maxLength).optional(),
);

function createGmailSearchQueries(input: Record<string, unknown>) {
  const queries: string[] = [];
  const addQuery = (value: unknown) => {
    if (typeof value !== 'string') return;
    const query = value.trim().slice(0, 500);
    if (query && !queries.some((existing) => existing.toLowerCase() === query.toLowerCase())) {
      queries.push(query);
    }
  };
  const message = typeof input.message === 'string' ? input.message.toLowerCase() : '';
  const primaryQuery = typeof input.query === 'string' ? input.query.trim() : '';
  addQuery(primaryQuery);
  const searchQueries = Array.isArray(input.searchQueries) ? input.searchQueries : [];
  if (searchQueries[0]) addQuery(searchQueries[0]);
  const explicitRecency = [primaryQuery, ...searchQueries]
    .map((query) => typeof query === 'string' ? /\bnewer_than:\d+[dmy]\b/i.exec(query)?.[0] : undefined)
    .find(Boolean);
  const recentRequest = /\b(recent|recently|lately)\b/.test(message);
  const recencyOperator = explicitRecency ?? (recentRequest ? 'newer_than:30d' : '');

  const requestedPerson = [
    /\bfrom\s+(.+?)(?=\s+(?:and|about|with|regarding|recently|today|yesterday|last|this|tell|find|search|check|look|show)\b|[?.!,]|$)/,
    /\b(?:did|has|have)\s+(.+?)\s+(?:send|email|share|invite|write)\b/,
  ].map((pattern) => pattern.exec(message)?.[1]?.trim().replace(/\s+/g, ' '))
    .find((value) => value &&
      value.length <= 80 &&
      value.split(' ').length <= 4 &&
      !value.split(' ').some((word) =>
        ['anyone', 'person', 'sender', 'somebody', 'someone', 'this', 'user'].includes(word)));
  if (requestedPerson) {
    const safeName = requestedPerson.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
    addQuery([`"${safeName}"`, recencyOperator].filter(Boolean).join(' '));
  }
  for (const query of searchQueries.slice(1)) addQuery(query);

  if (Array.isArray(input.searchTerms)) {
    const terms = input.searchTerms
      .filter((term): term is string => typeof term === 'string')
      .map((term) => term.trim().replace(/[\r\n"]/g, ' '))
      .filter(Boolean)
      .slice(0, 8);
    addQuery(terms.join(' '));
  }
  if (!queries.length) addQuery(message || 'in:inbox');
  return queries.slice(0, 3);
}

export function registerAppTools(
  calendarService: CalendarService,
  gmailService: Pick<GmailService, 'listMessages' | 'getMessage'>,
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
      const timeZone = typeof input.timeZone === 'string' ? input.timeZone : 'Africa/Nairobi';
      const mentionedDates = [...message.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map(([date]) => date);
      const startDate = typeof input.startDate === 'string' ? input.startDate : mentionedDates[0];
      const endDate = typeof input.endDate === 'string' ? input.endDate : mentionedDates[1];
      try {
        const upcoming = period === 'upcoming' && !startDate;
        const events = await calendarService.listEvents({
          period,
          timeZone,
          q: typeof input.q === 'string' ? input.q : undefined,
          startDate,
          endDate,
        }, upcoming ? 50 : 2500, upcoming ? 50 : Number.POSITIVE_INFINITY);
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
              ...(startDate ? { startDate } : {}),
              ...(endDate ? { endDate } : {}),
            },
            events: selectedEvents,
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
    name: 'gmail_search',
    description: 'Search Gmail messages and retrieve full message content for relevant email candidates.',
    risk: 'low',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 500, description: 'Gmail search query. Prefer a concise query with relevant search operators.' },
        searchQueries: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 3, description: 'Optional focused query variants for service notifications or indirect sender identity.' },
        searchTerms: { type: 'array', items: { type: 'string', maxLength: 100 }, maxItems: 8 },
        maxResults: { type: 'integer', minimum: 1, maximum: 10 },
        requiresFullContent: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    validateInput: (input) => z.object({
      query: z.string().max(500).optional(),
      searchQueries: z.array(z.string().min(1).max(500)).max(3).optional(),
      searchTerms: z.array(z.string().min(1).max(100)).max(8).optional(),
      maxResults: z.number().int().min(1).max(10).optional(),
      requiresFullContent: z.boolean().optional(),
    }).strict().parse(input),
    execute: async (input) => {
      try {
        const searchTerms = Array.isArray(input.searchTerms)
          ? input.searchTerms.filter((term): term is string => typeof term === 'string').slice(0, 8)
          : [];
        const queries = createGmailSearchQueries(input);
        const maxResults = typeof input.maxResults === 'number' ? input.maxResults : 5;
        const retrievalStartedAt = process.hrtime.bigint();
        logger.info({
          flowId: input.flowId,
          tool: 'gmail_search',
          queryCount: queries.length,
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
        if (successfulSearches.length === 0 && searchFailures.length > 0) {
          throw searchFailures[0]!.reason;
        }
        const uniqueMatches = new Map<string, { id: string; threadId?: string | null }>();
        const resultsByQuery = successfulSearches.map(({ value }) => value);
        for (let index = 0; index < maxResults && uniqueMatches.size < 10; index += 1) {
          for (const matches of resultsByQuery) {
            const match = matches[index];
            if (match && typeof match.id === 'string' && match.id.length > 0) {
              uniqueMatches.set(match.id, {
                id: match.id,
                ...(typeof match.threadId === 'string' ? { threadId: match.threadId } : {}),
              });
            }
            if (uniqueMatches.size >= 10) break;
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
          .slice(0, 10);
        const messageRetrievals = await Promise.allSettled(candidates.map(({ id }) =>
          gmailService.getMessage(id)));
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
        const intelligence = new IntelligenceService();
        const decision = intelligence.understand(typeof input.message === 'string' ? input.message : '');
        const rankedCandidates = intelligence.rankGmailResults(interpreted, decision);
        const seenThreads = new Set<string>();
        const ranked = rankedCandidates.filter(({ value }, index) => {
          if (!value || typeof value !== 'object') return true;
          const message = value as Record<string, unknown>;
          const threadId = typeof message.threadId === 'string' ? message.threadId : undefined;
          const id = typeof message.id === 'string' ? message.id : `result-${index}`;
          const key = threadId || id;
          if (seenThreads.has(key)) return false;
          seenThreads.add(key);
          return true;
        }).slice(0, 5);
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
              failedQueryCount: searchFailures.length,
              candidateCount: uniqueMatches.size,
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
            rankedMatches: ranked.map((match) => {
              const message = match.value && typeof match.value === 'object'
                ? match.value as Record<string, unknown>
                : {};
              return {
                id: message.id,
                threadId: message.threadId,
                score: match.score,
                relevance: match.relevance ?? 'unrelated',
                evidence: match.evidence,
              };
            }),
          },
        };
      } catch (error) {
        return googleFailure(error, 'gmail_search').result;
      }
    },
  });
  return toolRegistry;
}
