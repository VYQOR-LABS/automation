import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ZodError } from 'zod';
import { buildApp } from '../src/app.js';
import { registerAppTools } from '../src/app/register-tools.js';
import {
  CalendarService,
  getCalendarLookupTimeRange,
  getRelativeCalendarDateRange,
  resolveCalendarDateExpressions,
  resolveWeekdayCalendarDate,
  type CalendarLookupOptions,
} from '../src/modules/google/calendar.service.js';
import {
  convertCalendarTimeZone,
  resolveCustomerCalendarWindow,
} from '../src/modules/google/calendar/time-range.js';
import { analyzeCalendarSchedulingEvents } from '../src/modules/google/calendar/scheduling.js';
import {
  resolveCalendarScope,
  resolveSchedulingScope,
} from '../src/modules/ai/orchestrator/tool-execution.js';
import { createComposeReplySummary } from '../src/modules/ai/orchestrator/response.js';
import type { calendar_v3 } from 'googleapis';
import { GoogleAuthError } from '../src/modules/google/google.service.js';
import { getGoogleRequestUrl } from '../src/modules/google/google-api-logger.js';
import { ApprovalService } from '../src/modules/tools/approval.service.js';
import { gmailSearchParameters } from '../src/modules/google/gmail-search-schema.js';
import { gmailSearchParameters } from '../src/modules/google/gmail-search-schema.js';

const fixedNow = new Date('2026-11-20T12:00:00.000Z');
const weekdayNowMonday = new Date('2026-12-07T06:00:00.000Z');
const weekdayNowWednesday = new Date('2026-12-09T06:00:00.000Z');

test('customer-local scheduling windows convert to Nairobi with the date-specific timezone offset', () => {
  const now = new Date('2026-12-11T08:00:00.000Z');
  const ukWindow = resolveCustomerCalendarWindow(
    'Can we have a 30-minute call on Monday between 9 and 11 UK time?',
    now,
  );
  assert.deepEqual(ukWindow, {
    date: '2026-12-14',
    startTime: '09:00',
    endTime: '11:00',
    timeZone: 'Europe/London',
    timeZoneLabel: 'UK time',
    nairobiDate: '2026-12-14',
    nairobiStartTime: '12:00',
    nairobiEndTime: '14:00',
  });
  assert.deepEqual(
    convertCalendarTimeZone('2026-12-14', '09:00', 'America/New_York', 'Africa/Nairobi'),
    { date: '2026-12-14', time: '17:00' },
  );
  assert.deepEqual(
    convertCalendarTimeZone('2026-12-14', '09:00', 'Asia/Dubai', 'Africa/Nairobi'),
    { date: '2026-12-14', time: '08:00' },
  );
  assert.deepEqual(
    convertCalendarTimeZone('2026-07-13', '09:00', 'Europe/London', 'Africa/Nairobi'),
    { date: '2026-07-13', time: '11:00' },
  );
});

test('candidate slot filtering respects a converted time window and meeting duration', () => {
  const result = analyzeCalendarSchedulingEvents(
    [],
    [],
    'Africa/Nairobi',
    new Date('2026-12-11T08:00:00.000Z'),
    'next_week',
    { preferenceText: 'Monday between 12pm and 2pm' },
    30,
    '2026-12-14',
  );
  assert.ok(result.candidateSlots.length > 0);
  assert.ok(result.candidateSlots.every(({ time, durationMinutes }) => {
    const [hour, minute] = time.split(':').map(Number);
    const starts = hour! * 60 + minute!;
    return starts >= 12 * 60 && starts + durationMinutes <= 14 * 60;
  }));
});

test('calendar expressions resolve ordinal dates, before-weekday alternatives, and time in Nairobi', () => {
  const resolution = resolveCalendarDateExpressions(
    'Book the demo for the 31st at 10am, or the Thursday before.',
    'Africa/Nairobi',
    new Date('2026-12-10T08:00:00.000Z'),
  );
  assert.deepEqual(resolution.dates.map(({ date, weekday }) => ({ date, weekday })), [
    { date: '2026-12-31', weekday: 'Thursday' },
    { date: '2026-12-24', weekday: 'Thursday' },
  ]);
  assert.equal(resolution.times[0]?.time, '10:00');
});

test('date resolver identifies weekend and nonexistent calendar dates', () => {
  const sunday = resolveCalendarDateExpressions(
    'Come on the 15th.',
    'Africa/Nairobi',
    new Date('2023-01-02T08:00:00.000Z'),
  );
  assert.equal(sunday.dates[0]?.date, '2023-01-15');
  assert.ok(sunday.dates[0]?.flags.includes('weekend'));

  const invalid = resolveCalendarDateExpressions(
    'Could we meet on February 31st?',
    'Africa/Nairobi',
    new Date('2026-01-10T08:00:00.000Z'),
  );
  assert.ok(invalid.dates.some((entry) =>
    entry.date === null && entry.flags.includes('date_does_not_exist')));

  const ambiguousTime = resolveCalendarDateExpressions(
    'Can we meet tomorrow at 4?',
    'Africa/Nairobi',
    new Date('2026-12-10T08:00:00.000Z'),
  );
  assert.deepEqual(ambiguousTime.times[0]?.options, ['04:00', '16:00']);
  assert.ok(ambiguousTime.times[0]?.flags.includes('ambiguous_time'));
});

test('calendar lookup scope covers both ordinal date alternatives', () => {
  assert.deepEqual(
    resolveCalendarScope(
      'Book the demo for the 31st at 10am, or the Thursday before.',
      { period: 'next_week' },
      'Africa/Nairobi',
      new Date('2026-12-10T08:00:00.000Z'),
    ).arguments,
    {
      startDate: '2026-12-24',
      endDate: '2026-12-31',
    },
  );
});

test('Sunday availability stays calendar-free but explains the non-working day and offers a working-day alternative', () => {
  const summary = createComposeReplySummary(
    'Can we meet on the 15th?',
    [{
      tool: 'calendar_lookup',
      success: true,
      data: {
        query: {
          timeZone: 'Africa/Nairobi',
          startDate: '2023-01-15',
          endDate: '2023-01-22',
        },
        events: [],
      },
    }],
    undefined,
    new Date('2023-01-02T08:00:00.000Z'),
  );

  assert.equal(summary.isFree, true);
  assert.equal(summary.calendarState, 'FREE');
  assert.equal(summary.availabilityRefusalReason, 'non_working_day');
  assert.equal(summary.requestedDateOptions?.[0]?.status, 'not_working_hours');
  assert.match(summary.suggestedTimes?.[0] ?? '', /Monday, 16 January 2023/);
});

test('weekday in an explicit next week resolves to the same exact date on Monday and Wednesday', () => {
  const message = 'Any slot next week Tuesday?';
  assert.equal(
    resolveWeekdayCalendarDate(message, 'Africa/Nairobi', weekdayNowMonday),
    '2026-12-15',
  );
  assert.equal(
    resolveWeekdayCalendarDate(message, 'Africa/Nairobi', weekdayNowWednesday),
    '2026-12-15',
  );
});

test('calendar argument resolution narrows the named weekday to its exact date', () => {
  const message = 'Any slot next week Tuesday?';
  assert.deepEqual(
    resolveCalendarScope(message, {
      period: 'next_week',
      startDate: '2026-12-08',
    }, 'Africa/Nairobi', weekdayNowMonday).arguments,
    {
      startDate: '2026-12-15',
      endDate: '2026-12-15',
    },
  );
  assert.deepEqual(
    resolveSchedulingScope(message, {
      period: 'next_week',
      date: '2026-12-08',
    }, 'Africa/Nairobi', weekdayNowMonday).arguments,
    { date: '2026-12-15' },
  );
});

test('Google API request URL is extracted from upstream errors', () => {
  assert.equal(
    getGoogleRequestUrl({
      response: {
        status: 401,
        config: { url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events' },
      },
    }),
    'https://www.googleapis.com/calendar/v3/calendars/primary/events',
  );
  assert.equal(getGoogleRequestUrl(new GoogleAuthError(
    'GOOGLE_ACCOUNT_NOT_CONNECTED',
    'Authorize Google first.',
  )), undefined);
  assert.equal(
    getGoogleRequestUrl({
      config: {
        url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages?q=private+search&maxResults=5#response',
      },
    }),
    'https://gmail.googleapis.com/gmail/v1/users/me/messages',
  );
});

function createCalendarService(
  lookup: (params: calendar_v3.Params$Resource$Events$List) => Promise<{
    data: {
      items?: calendar_v3.Schema$Event[] | null;
      nextPageToken?: string | null;
    };
    status?: number;
  }>,
) {
  return new CalendarService(
    new ApprovalService(false),
    { getAuthenticatedGoogleClient: async () => { throw new Error('Test request bypasses Google auth.'); } },
    (params) => lookup(params),
  );
}

test('Calendar lookup requests events from the selected period and paginates results', async () => {
  const requests: calendar_v3.Params$Resource$Events$List[] = [];
  const service = createCalendarService(async (params) => {
    requests.push(params);
    if (params.pageToken) {
      return {
        status: 200,
        data: {
          items: [{
            id: 'event-2',
            summary: 'Second event',
            start: { date: '2026-11-20' },
            end: { date: '2026-11-21' },
            status: 'confirmed',
          }],
        },
      };
    }
    return {
      status: 200,
      data: {
        nextPageToken: 'next-page',
        items: [{
          id: 'event-1',
          summary: 'Project review',
          description: 'Weekly review.',
          start: { dateTime: '2026-11-20T15:00:00+03:00' },
          end: { dateTime: '2026-11-20T16:00:00+03:00' },
          location: 'Nairobi',
          status: 'confirmed',
          organizer: { displayName: 'Project Lead' },
          attendees: [
            { email: 'private@example.test', self: true, responseStatus: 'needsAction' },
            { email: 'attendee@example.test' },
          ],
        }],
      },
    };
  });

  const events = await service.listEvents(
    { period: 'today', timeZone: 'Africa/Nairobi', now: fixedNow },
    2500,
  );

  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], {
    calendarId: 'primary',
    timeMin: '2026-11-19T21:00:00.000Z',
    timeMax: '2026-11-20T21:00:00.000Z',
    timeZone: 'Africa/Nairobi',
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 2500,
  });
  assert.equal(requests[1]?.pageToken, 'next-page');
  assert.deepEqual(events, [
    {
      id: 'event-1',
      summary: 'Project review',
      description: 'Weekly review.',
      start: '2026-11-20T15:00:00+03:00',
      end: '2026-11-20T16:00:00+03:00',
      location: 'Nairobi',
      status: 'confirmed',
      organizer: 'Project Lead',
      attendeeCount: 2,
      myResponseStatus: 'needsAction',
    },
    {
      id: 'event-2',
      summary: 'Second event',
      start: '2026-11-20',
      end: '2026-11-21',
      status: 'confirmed',
    },
  ]);
});

test('Calendar lookup returns an actual empty list when Google returns no events', async () => {
  const service = createCalendarService(async () => ({
    status: 200,
    data: { items: [] },
  }));

  assert.deepEqual(
    await service.listEvents({ period: 'upcoming' }),
    [],
  );
});

test('named calendar searches retry once without query terms and distinguish unrelated events', async () => {
  const requests: calendar_v3.Params$Resource$Events$List[] = [];
  const service = createCalendarService(async (params) => {
    requests.push(params);
    return {
      status: 200,
      data: {
        items: params.q
          ? []
          : [{
              id: 'safariman-demo',
              summary: 'SafariMan demo',
              start: { dateTime: '2026-12-15T10:00:00+03:00' },
              end: { dateTime: '2026-12-15T11:00:00+03:00' },
            }],
      },
    };
  });
  const tools = registerAppTools(service, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });
  const input = tools.validateInput('calendar_lookup', {
    q: 'SafariMan demo',
    startDate: '2026-12-15',
    endDate: '2026-12-15',
    timeZone: 'Africa/Nairobi',
  });
  const result = await tools.execute('calendar_lookup', {
    ...input,
    message: 'When is the SafariMan demo?',
  }) as {
    success: boolean;
    data: {
      events: Array<{ summary?: string }>;
      search: {
        state: string;
        broaderRetryUsed: boolean;
        broaderSearchEventCount: number;
      };
    };
  };

  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.q, 'SafariMan demo');
  assert.equal(requests[1]?.q, undefined);
  assert.equal(result.success, true);
  assert.equal(result.data.search.state, 'FOUND');
  assert.equal(result.data.search.broaderRetryUsed, true);
  assert.equal(result.data.search.broaderSearchEventCount, 1);
  assert.equal(result.data.events[0]?.summary, 'SafariMan demo');
});

test('calendar tool treats empty optional planner arguments as omitted', async () => {
  const requests: calendar_v3.Params$Resource$Events$List[] = [];
  const service = createCalendarService(async (params) => {
    requests.push(params);
    return { status: 200, data: { items: [] } };
  });

  test('test-mode calendar lookup returns simulated results without calling Google', async () => {
    let lookupCount = 0;
    const service = createCalendarService(async () => {
      lookupCount += 1;
      throw new Error('Test mode must not call Google.');
    });
    const tools = registerAppTools(service, {
      listMessages: async () => [],
      getMessage: async () => ({}),
    }, false);
    const input = tools.validateInput('calendar_lookup', {
      startDate: '2026-12-31',
      timeZone: 'Africa/Nairobi',
    });
    const result = await tools.execute('calendar_lookup', {
      ...input,
      message: 'What is on my calendar on December 31?',
    }) as {
      success: boolean;
      data: { simulated: boolean; events: unknown[]; query: { mode: string } };
    };

    assert.equal(lookupCount, 0);
    assert.equal(result.success, true);
    assert.equal(result.data.simulated, true);
    assert.equal(result.data.query.mode, 'simulated');
    assert.deepEqual(result.data.events, []);

    const schedulingInput = tools.validateInput('calendar_scheduling_lookup', {
      period: 'next_week',
      timeZone: 'Africa/Nairobi',
      preferredTime: '10:00',
    });
    const schedulingResult = await tools.execute('calendar_scheduling_lookup', {
      ...schedulingInput,
      message: 'Can we meet next week at 10am?',
    }) as {
      success: boolean;
      data: {
        simulated: boolean;
        query: { mode: string };
        retrieval: { availabilityStatus: string };
        candidateSlots: unknown[];
      };
    };
    assert.equal(lookupCount, 0);
    assert.equal(schedulingResult.success, true);
    assert.equal(schedulingResult.data.simulated, true);
    assert.equal(schedulingResult.data.query.mode, 'simulated');
    assert.equal(schedulingResult.data.retrieval.availabilityStatus, 'completed');
    assert.ok(schedulingResult.data.candidateSlots.length > 0);
  });
  const tools = registerAppTools(service, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });
  const validated = tools.validateInput('calendar_lookup', {
    period: 'today',
    timeZone: '',
    q: '',
  });

  assert.deepEqual(validated, {
    period: 'today',
    timeZone: undefined,
    q: undefined,
  });
  assert.throws(() => tools.validateInput('calendar_lookup', { startDate: '2026-02-30' }));
  assert.throws(() => tools.validateInput('calendar_lookup', { timeZone: 'Invalid/Zone' }));
  const result = await tools.execute('calendar_lookup', {
    ...validated,
    message: 'What is on my calendar today?',
  });

  assert.deepEqual(result, {
    success: true,
    tool: 'calendar_lookup',
    data: {
      query: { period: 'today', timeZone: 'Africa/Nairobi' },
      events: [],
      rankedMatches: [],
    },
  });
  assert.equal(requests[0]?.timeZone, 'Africa/Nairobi');
  assert.equal('q' in (requests[0] ?? {}), false);
});

test('calendar tool applies explicit inclusive dates without turning generic words into Google q', async () => {
  const requests: calendar_v3.Params$Resource$Events$List[] = [];
  const service = createCalendarService(async (params) => {
    requests.push(params);
    return { data: { items: [] } };
  });
  const tools = registerAppTools(service, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });
  const result = await tools.execute('calendar_lookup', {
    startDate: '2026-11-20',
    endDate: '2026-11-21',
    message: 'What meetings do I have on November 20 and 21?',
  }) as { data: { query: Record<string, unknown> } };

  assert.equal(requests[0]?.timeMin, '2026-11-19T21:00:00.000Z');
  assert.equal(requests[0]?.timeMax, '2026-11-21T21:00:00.000Z');
  assert.equal('q' in (requests[0] ?? {}), false);
  assert.deepEqual(result.data.query, {
    period: 'upcoming',
    timeZone: 'Africa/Nairobi',
    startDate: '2026-11-20',
    endDate: '2026-11-21',
  });
});

test('calendar tool returns interpreted attendee and event metadata without attendee emails', async () => {
  const service = createCalendarService(async () => ({
    data: {
      items: [{
        id: 'event-1',
        summary: 'Design review',
        start: { date: '2026-11-20' },
        end: { date: '2026-11-21' },
        status: 'confirmed',
        organizer: { displayName: 'Project Lead', email: 'organizer@example.test' },
        attendees: [
          { email: 'private@example.test', self: true, responseStatus: 'needsAction' },
        ],
      }],
    },
  }));
  const tools = registerAppTools(service, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });
  const result = await tools.execute('calendar_lookup', {
    period: 'today',
    message: 'What is on my calendar today?',
  }) as {
    data: {
      events: Array<{
        organizer?: string;
        attendeeCount?: number;
        interpretation: {
          allDay: boolean;
          cancelled: boolean;
          responseRequired: boolean;
          responseStatus: string | null;
        };
      }>;
    };
  };
  assert.deepEqual(result.data.events[0], {
    id: 'event-1',
    summary: 'Design review',
    start: '2026-11-20',
    end: '2026-11-21',
    status: 'confirmed',
    organizer: 'Project Lead',
    attendeeCount: 1,
    myResponseStatus: 'needsAction',
    interpretation: {
      allDay: true,
      cancelled: false,
      responseRequired: true,
      responseStatus: 'needsAction',
      recurring: false,
    },
  });
  assert.equal(JSON.stringify(result).includes('private@example.test'), false);
});

test('upcoming calendar results keep the next recurring instance and preserve recurrence identity', async () => {
  const service = createCalendarService(async () => ({
    data: {
      items: [{
        id: 'birthday-2027',
        recurringEventId: 'birthday-series',
        originalStartTime: { dateTime: '2027-06-12T10:30:00+03:00' },
        summary: "Maryam's birthday",
        start: { dateTime: '2027-06-12T10:30:00+03:00' },
        end: { dateTime: '2027-06-12T11:30:00+03:00' },
        status: 'confirmed',
      }, {
        id: 'birthday-2028',
        recurringEventId: 'birthday-series',
        originalStartTime: { dateTime: '2028-06-12T10:30:00+03:00' },
        summary: "Maryam's birthday",
        start: { dateTime: '2028-06-12T10:30:00+03:00' },
        end: { dateTime: '2028-06-12T11:30:00+03:00' },
        status: 'confirmed',
      }, {
        id: 'review',
        summary: 'Project review',
        start: { dateTime: '2027-06-13T09:00:00+03:00' },
        end: { dateTime: '2027-06-13T10:00:00+03:00' },
        status: 'confirmed',
      }],
    },
  }));
  const tools = registerAppTools(service, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });

  const result = await tools.execute('calendar_lookup', {
    period: 'upcoming',
    timeZone: 'Africa/Nairobi',
    message: 'What events are coming up?',
  }) as {
    data: {
      events: Array<{
        id: string;
        recurringEventId?: string;
        originalStartTime?: string;
        interpretation: { recurring: boolean };
      }>;
    };
  };

  assert.deepEqual(result.data.events.map(({ id }) => id), ['birthday-2027', 'review']);
  assert.equal(result.data.events[0]?.recurringEventId, 'birthday-series');
  assert.equal(result.data.events[0]?.originalStartTime, '2027-06-12T10:30:00+03:00');
  assert.equal(result.data.events[0]?.interpretation.recurring, true);
  assert.equal(result.data.events[1]?.interpretation.recurring, false);
});

test('calendar specific date ranges keep every matching recurring occurrence', async () => {
  const service = createCalendarService(async () => ({
    data: {
      items: [{
        id: 'birthday-2027',
        recurringEventId: 'birthday-series',
        summary: "Maryam's birthday",
        start: { dateTime: '2027-06-12T10:30:00+03:00' },
        end: { dateTime: '2027-06-12T11:30:00+03:00' },
      }, {
        id: 'birthday-2028',
        recurringEventId: 'birthday-series',
        summary: "Maryam's birthday",
        start: { dateTime: '2028-06-12T10:30:00+03:00' },
        end: { dateTime: '2028-06-12T11:30:00+03:00' },
      }],
    },
  }));
  const tools = registerAppTools(service, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });

  const result = await tools.execute('calendar_lookup', {
    startDate: '2027-06-12',
    endDate: '2028-06-12',
    timeZone: 'Africa/Nairobi',
    message: 'Show the events in this date range.',
  }) as { data: { events: Array<{ recurringEventId?: string }> } };

  assert.equal(result.data.events.length, 2);
  assert.deepEqual(result.data.events.map(({ recurringEventId }) => recurringEventId), [
    'birthday-series',
    'birthday-series',
  ]);
});

test('registered Gmail lookup validates arguments and keeps successful empty results', async () => {
  const calendar = createCalendarService(async () => ({
    status: 200,
    data: { items: [] },
  }));
  const queries: Array<{ query: string; maxResults: number }> = [];
  const tools = registerAppTools(calendar, {
    listMessages: async (query, maxResults) => {
      queries.push({ query, maxResults });
      return [];
    },
    getMessage: async () => {
      assert.fail('No message should be retrieved for an empty search.');
    },
  });

  assert.throws(() => tools.validateInput('gmail_search', { query: 42 }));
  assert.throws(() => tools.validateInput('gmail_search', { query: 'x'.repeat(501) }));
  assert.throws(() => tools.validateInput('gmail_search', { maxResults: 11 }));
  assert.throws(() => tools.validateInput('gmail_search', { searchTerms: [''] }), (error: unknown) =>
    error instanceof ZodError &&
    error.issues.some((issue) => issue.path.join('.') === 'searchTerms.0'));
  const validated = tools.validateInput('gmail_search', {
    query: 'in:inbox today',
    maxResults: 3,
    requiresFullContent: true,
  });
  const result = await tools.execute('gmail_search', {
    ...validated,
    message: 'What is on my email today?',
    flowId: 'flow-1',
  }) as {
    success: boolean;
    tool: string;
    data: { messages: unknown[]; retrieval: { messageCount: number } };
  };

  assert.deepEqual(queries, [{ query: 'in:inbox today', maxResults: 3 }]);
  assert.equal(result.success, true);
  assert.equal(result.tool, 'gmail_search');
  assert.deepEqual(result.data.messages, []);
  assert.equal(result.data.retrieval.messageCount, 0);

  const gmailSchema = tools.list().find(({ name }) => name === 'gmail_search')?.parameters;
  assert.ok(gmailSchema && typeof gmailSchema === 'object');
  const schema = gmailSchema as {
    properties?: {
      searchTerms?: { items?: { minLength?: number } };
      searchQueries?: { items?: { minLength?: number } };
    };
  };
  assert.equal(schema.properties?.searchTerms?.items?.minLength, 1);
  assert.equal(schema.properties?.searchQueries?.items?.minLength, 1);
  assert.deepEqual(gmailSchema, gmailSearchParameters);
  assert.doesNotThrow(() => tools.validateInput('gmail_search', {
    searchQueries: ['meeting request'],
    requestedTopics: ['meeting'],
    maxResults: 10,
    requiresFullContent: true,
  }));
  assert.deepEqual(gmailSchema, gmailSearchParameters);
  assert.doesNotThrow(() => tools.validateInput('gmail_search', {
    searchQueries: ['meeting request', 'unanswered client conversation'],
    requestedTopics: ['meeting', 'client conversation'],
    maxResults: 10,
    requiresFullContent: true,
  }));
});

test('Gmail search uses thread chronology to distinguish pending and answered messages', async () => {
  const calendar = createCalendarService(async () => ({ data: { items: [] } }));
  const threadMessages = new Map([
    ['thread-pending', [{
      id: 'pending-message',
      threadId: 'thread-pending',
      internalDate: '1796200000000',
      labelIds: [],
      from: 'client@example.test',
      subject: 'Meeting request',
      body: 'Could we schedule a meeting tomorrow?',
    }]],
    ['thread-answered', [{
      id: 'answered-message',
      threadId: 'thread-answered',
      internalDate: '1796200000000',
      labelIds: [],
      from: 'client@example.test',
      subject: 'Meeting request',
      body: 'Could we schedule a meeting tomorrow?',
    }, {
      id: 'owner-reply',
      threadId: 'thread-answered',
      internalDate: '1796201000000',
      labelIds: ['SENT'],
      from: 'owner@example.test',
      subject: 'Re: Meeting request',
      body: 'Tomorrow works for me.',
    }]],
  ]);
  const tools = registerAppTools(calendar, {
    listMessages: async () => [
      { id: 'pending-message', threadId: 'thread-pending' },
      { id: 'answered-message', threadId: 'thread-answered' },
    ],
    getMessage: async () => {
      assert.fail('Thread search should retrieve each matching message from its thread.');
    },
    getThread: async (threadId) => threadMessages.get(threadId) ?? [],
  });

  const result = await tools.execute('gmail_search', {
    query: 'subject:meeting',
    message: 'Find client meeting requests that I have not answered.',
  }) as {
    data: {
      messages: Array<{
        id: string;
        conversation?: { ownerRepliedAfterLatestIncoming?: boolean };
      }>;
    };
  };
  const repliesByMessage = new Map(result.data.messages.map((message) =>
    [message.id, message.conversation?.ownerRepliedAfterLatestIncoming]));
  assert.equal(repliesByMessage.get('pending-message'), false);
  assert.equal(repliesByMessage.get('answered-message'), true);
});

test('calendar date ranges include the following days in the user timezone', () => {
  const now = new Date('2026-12-01T21:00:00.000Z');
  const range = getRelativeCalendarDateRange(
    'tomorrow and the following three days',
    'Africa/Nairobi',
    now,
  );
  assert.ok(range);
  assert.deepEqual(range, {
    startDate: '2026-12-03',
    endDate: '2026-12-06',
  });
  assert.deepEqual(getCalendarLookupTimeRange({
    ...range,
    timeZone: 'Africa/Nairobi',
    now,
  }), {
    timeMin: '2026-12-02T21:00:00.000Z',
    timeMax: '2026-12-06T21:00:00.000Z',
  });
});

test('Gmail search preserves successfully retrieved messages when some full-message fetches fail', async () => {
  const calendar = createCalendarService(async () => ({ data: { items: [] } }));
  const tools = registerAppTools(calendar, {
    listMessages: async () => [{ id: 'message-1' }, { id: 'message-2' }],
    getMessage: async (id) => {
      if (id === 'message-2') throw new Error('Private Gmail retrieval diagnostic.');
      return {
        id,
        from: 'sender@example.test',
        subject: 'Available message',
        snippet: 'Retrieved successfully.',
        body: 'Retrieved successfully.',
      };
    },
  });
  const result = await tools.execute('gmail_search', {
    query: 'from:sender@example.test',
    message: 'Find recent email from this sender',
  }) as {
    success: boolean;
    data: {
      messages: Array<{ subject: string }>;
      retrieval: { messageCount: number; failedMessageCount: number; partial: boolean };
    };
  };

  assert.equal(result.success, true);
  assert.equal(result.data.messages.length, 1);
  assert.equal(result.data.messages[0]?.subject, 'Available message');
  assert.deepEqual(result.data.retrieval, {
    queryCount: 1,
    searchQueries: ['from:sender@example.test newer_than:30d'],
    searchTerms: [],
    requestedTopics: [],
    requestedEntities: ['sender@example.test'],
    failedQueryCount: 0,
    failedQueries: [],
    candidateCount: 2,
    rejectedCount: 0,
    messageCount: 1,
    fullBodyCount: 1,
    failedMessageCount: 1,
    partial: true,
    durationMs: result.data.retrieval.durationMs,
    interpretationDurationMs: result.data.retrieval.interpretationDurationMs,
  });
  assert.equal(JSON.stringify(result).includes('Private Gmail retrieval diagnostic'), false);
});

test('Gmail lookup searches a named initiator, deduplicates threads, and returns bounded context', async () => {
  const calendar = createCalendarService(async () => ({ data: { items: [] } }));
  const queries: string[] = [];
  const tools = registerAppTools(calendar, {
    listMessages: async (query) => {
      queries.push(query);
      return [
        { id: 'sheet-1', threadId: 'thread-sheet' },
        { id: 'sheet-2', threadId: 'thread-sheet' },
        { id: 'workflow-1', threadId: 'thread-workflow' },
      ];
    },
    getMessage: async (id) => {
      if (id === 'workflow-1') {
        return {
          id,
          threadId: 'thread-workflow',
          from: 'GitHub <notifications@github.com>',
          subject: 'Workflow run requested',
          internalDate: '1795200000000',
          body: `A workflow run was requested by Austine Jefwa. ${'Build details. '.repeat(500)}`,
        };
      }
      return {
        id,
        threadId: 'thread-sheet',
        from: 'Google Drive <drive-shares-noreply@google.com>',
        subject: 'A spreadsheet was shared with you',
        internalDate: id === 'sheet-1' ? '1795100000000' : '1795200000000',
        body: `Austine Jefwa (austinejefwa09@gmail.com) has invited you to edit the following spreadsheet. ${'Spreadsheet details. '.repeat(500)}`,
      };
    },
  });
  const result = await tools.execute('gmail_search', {
    query: 'from:google.com',
    searchTerms: ['workflow'],
    maxResults: 5,
    message: 'Did Austine Jefwa send me anything recently?',
  }) as {
    success: boolean;
    data: {
      messages: Array<{
        body?: string;
        receivedAt?: { timeZone: string };
        interpretation: { humanInitiator?: { name: string } };
      }>;
      retrieval: { queryCount: number; candidateCount: number; messageCount: number };
      rankedMatches: Array<Record<string, unknown>>;
    };
  };

  assert.equal(queries.length, 3);
  assert.ok(queries.includes('"austine jefwa" newer_than:30d'));
  assert.equal(result.success, true);
  assert.equal(result.data.retrieval.queryCount, 3);
  assert.equal(result.data.retrieval.candidateCount, 3);
  assert.equal(result.data.retrieval.messageCount, 2);
  assert.ok(result.data.messages.every((message) => (message.body?.length ?? 0) <= 3_500));
  assert.ok(result.data.messages.every((message) => message.receivedAt?.timeZone === 'Africa/Nairobi'));
  assert.ok(result.data.messages.some((message) =>
    message.interpretation.humanInitiator?.name === 'Austine Jefwa'));
  assert.ok(result.data.rankedMatches.every((match) => !('data' in match)));
  const serializedLength = JSON.stringify(result).length;
  assert.ok(serializedLength < 10_000, `Serialized Gmail result is ${serializedLength} characters.`);
});

test('Gmail meeting search combines project and scheduling queries and rejects automated notices', async () => {
  const calendar = createCalendarService(async () => ({ data: { items: [] } }));
  const queries: string[] = [];
  const tools = registerAppTools(calendar, {
    listMessages: async (query) => {
      queries.push(query);
      return [
        { id: 'client-request', threadId: 'client-thread' },
        { id: 'search-console', threadId: 'search-console-thread' },
      ];
    },
    getMessage: async (id) => id === 'client-request'
      ? {
          id,
          threadId: 'client-thread',
          from: 'Client <client@example.test>',
          subject: 'Re: Catch-up',
          internalDate: '1795200000000',
          body: 'I was hoping we could have a 30-minute session tomorrow at 10:00 AM to discuss the Safariman website project and next steps.',
        }
      : {
          id,
          threadId: 'search-console-thread',
          from: 'Search Console <sc-noreply@google.com>',
          subject: 'Safariman Search Console weekly report',
          internalDate: '1795200000000',
          body: 'Your weekly Search Console performance report is ready for tomorrow at 10:00 AM.',
        },
  });
  const result = await tools.execute('gmail_search', {
    query: 'recent customer email',
    maxResults: 5,
    message: "Find the customer's meeting request in Gmail about the Safariman website project and check if I am available tomorrow at 10:00 AM.",
  }) as {
    success: boolean;
    data: {
      messages: Array<{ id?: string; subject?: string; interpretation?: { meetingRequest?: boolean } }>;
      retrieval: { queryCount: number; candidateCount: number; rejectedCount: number };
    };
  };

  assert.equal(result.success, true);
  assert.ok(queries.length >= 3);
  assert.ok(queries.some((query) => /safariman/i.test(query) && /meeting|session/i.test(query)));
  assert.ok(queries.some((query) => /safariman/i.test(query) && /available|schedule|confirm/i.test(query)));
  assert.equal(result.data.retrieval.candidateCount, 2);
  assert.equal(result.data.retrieval.rejectedCount, 1);
  assert.deepEqual(result.data.messages.map(({ id }) => id), ['client-request']);
  assert.equal(result.data.messages[0]?.interpretation?.meetingRequest, true);
});

test('Gmail search expands complex topics independently, applies the requested date range, and rejects unrelated candidates', async () => {
  const calendar = createCalendarService(async () => ({ data: { items: [] } }));
  const queries: string[] = [];
  const tools = registerAppTools(calendar, {
    listMessages: async (query) => {
      queries.push(query);
      return [
        { id: 'google-code', threadId: 'google-thread' },
        { id: 'linkedin-post', threadId: 'linkedin-thread' },
        { id: 'older-business-email', threadId: 'business-thread' },
      ];
    },
    getMessage: async (id) => {
      if (id === 'google-code') {
        return {
          id,
          threadId: 'google-thread',
          from: 'Google <no-reply@accounts.google.com>',
          subject: 'Google verification code',
          internalDate: '1795600000000',
          body: 'Your Google sign-in verification code is 123456.',
        };
      }
      if (id === 'linkedin-post') {
        return {
          id,
          threadId: 'linkedin-thread',
          from: 'LinkedIn <updates@linkedin.com>',
          subject: 'LinkedIn network update',
          internalDate: '1795500000000',
          body: 'Austine Jefwa shared a post about PayAssure merchant onboarding opportunities.',
        };
      }
      return {
        id,
        threadId: 'business-thread',
        from: 'Operations <ops@example.test>',
        subject: 'PayAssure and VYQOR Labs settlement operations',
        internalDate: '1794000000000',
        body: 'We discussed merchant onboarding, taxation, and software development.',
      };
    },
  });
  const topics = [
    'PayAssure',
    'VYQOR Labs',
    'business operations',
    'taxation',
    'software development',
    'business opportunities',
  ];
  const result = await tools.execute('gmail_search', {
    query: 'Review',
    searchQueries: ['"PayAssure"', '"VYQOR Labs"', '"business operations"', '"taxation"', '"software development"'],
    requestedTopics: topics,
    requestedEntities: ['PayAssure', 'VYQOR Labs'],
    maxResults: 5,
    message: `Review my recent emails and LinkedIn notifications from the last 30 days. Identify messages related to ${topics.join(', ')}.`,
  }) as {
    success: boolean;
    data: {
      messages: Array<{ id?: string; subject?: string; interpretation?: { humanInitiator?: { name: string } } }>;
      retrieval: {
        searchQueries: string[];
        candidateCount: number;
        rejectedCount: number;
        requestedTopics: string[];
      };
      rankedMatches: Array<{
        id?: string;
        relevanceScore: number;
        classification: string;
        evidence: string[];
      }>;
    };
  };

  assert.equal(result.success, true);
  assert.ok(queries.length > 1);
  assert.ok(queries.every((query) => /newer_than:30d/.test(query)));
  assert.equal(queries.some((query) => query === 'Review newer_than:30d'), false);
  assert.equal(result.data.retrieval.candidateCount, 3);
  assert.equal(result.data.retrieval.rejectedCount, 1);
  assert.deepEqual(result.data.retrieval.requestedTopics, topics);
  assert.deepEqual(result.data.messages.map(({ id }) => id), [
    'older-business-email',
    'linkedin-post',
  ]);
  assert.equal(result.data.messages[1]?.interpretation?.humanInitiator?.name, 'Austine Jefwa');
  assert.ok(result.data.rankedMatches.some((match) =>
    match.id === 'google-code' &&
    match.classification === 'unrelated' &&
    match.relevanceScore === 0));
});

test('Gmail body retrieval authentication failures are not downgraded to partial success', async () => {
  const calendar = createCalendarService(async () => ({ data: { items: [] } }));
  const tools = registerAppTools(calendar, {
    listMessages: async () => [{ id: 'message-1' }],
    getMessage: async () => {
      throw new GoogleAuthError(
        'GOOGLE_AUTHORIZATION_REVOKED',
        'Google authorization was revoked.',
      );
    },
  });
  const result = await tools.execute('gmail_search', {
    query: 'from:sender@example.test',
    message: 'Find recent email from this sender',
  }) as {
    success: boolean;
    error: { code: string };
  };

  assert.equal(result.success, false);
  assert.equal(result.error.code, 'GOOGLE_AUTHORIZATION_REVOKED');
});

test('Calendar lookup propagates Google API failures instead of returning empty results', async () => {
  const failure = Object.assign(new Error('private upstream details'), {
    response: { status: 403 },
  });
  const service = createCalendarService(async () => {
    throw failure;
  });

  await assert.rejects(
    service.listEvents(),
    (error) => error === failure,
  );
});

test('Calendar periods use timezone-aware day and week boundaries', () => {
  const options: CalendarLookupOptions = {
    timeZone: 'Africa/Nairobi',
    now: fixedNow,
  };
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'today' }), {
    timeMin: '2026-11-19T21:00:00.000Z',
    timeMax: '2026-11-20T21:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'tomorrow' }), {
    timeMin: '2026-11-20T21:00:00.000Z',
    timeMax: '2026-11-21T21:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'this_week' }), {
    timeMin: '2026-11-15T21:00:00.000Z',
    timeMax: '2026-11-22T21:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'upcoming' }), {
    timeMin: fixedNow.toISOString(),
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'this_morning' }), {
    timeMin: '2026-11-19T21:00:00.000Z',
    timeMax: '2026-11-20T09:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'this_afternoon' }), {
    timeMin: '2026-11-20T09:00:00.000Z',
    timeMax: '2026-11-20T15:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'this_weekend' }), {
    timeMin: '2026-11-20T21:00:00.000Z',
    timeMax: '2026-11-22T21:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'tonight' }), {
    timeMin: '2026-11-20T15:00:00.000Z',
    timeMax: '2026-11-20T21:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'last_week' }), {
    timeMin: '2026-11-08T21:00:00.000Z',
    timeMax: '2026-11-15T21:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({ ...options, period: 'next_month' }), {
    timeMin: '2026-11-30T21:00:00.000Z',
    timeMax: '2026-12-31T21:00:00.000Z',
  });
  assert.deepEqual(getCalendarLookupTimeRange({
    ...options,
    startDate: '2026-11-20',
    endDate: '2026-11-21',
  }), {
    timeMin: '2026-11-19T21:00:00.000Z',
    timeMax: '2026-11-21T21:00:00.000Z',
  });
  assert.throws(() => getCalendarLookupTimeRange({
    ...options,
    startDate: '2026-02-30',
  }), /valid date/);
  assert.throws(() => getCalendarLookupTimeRange({
    ...options,
    startDate: '2026-11-21',
    endDate: '2026-11-20',
  }), /before startDate/);
});

test('Calendar lookup API reports that Google OAuth must be completed', async () => {
  const app = await buildApp({
    googleAuthService: {
      beginAuthorization: async () => ({ state: 'test-state', authUrl: 'https://accounts.google.com/' }),
      completeAuthorization: async () => ({ connected: true }),
      validateAuthorizationState: () => undefined,
      getAuthenticatedGoogleClient: async () => {
        throw new GoogleAuthError(
          'GOOGLE_ACCOUNT_NOT_CONNECTED',
          'Authorize the Google account using GET /api/google/connect before using Calendar or Gmail.',
        );
      },
    },
  });
  try {
    await app.ready();
    assert.ok(app.swagger().paths?.['/api/google/calendar/events']);
    const invalidRange = await app.inject({
      method: 'GET',
      url: '/api/google/calendar/events?startDate=2026-02-30',
    });
    assert.equal(invalidRange.statusCode, 400);
    assert.equal(invalidRange.json().error.code, 'INVALID_CALENDAR_QUERY');
    const response = await app.inject({
      method: 'GET',
      url: '/api/google/calendar/events?period=today',
    });

    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), {
      success: false,
      tool: 'calendar_lookup',
      error: {
        code: 'GOOGLE_ACCOUNT_NOT_CONNECTED',
        message: 'Authorize the Google account using GET /api/google/connect before using Calendar or Gmail.',
      },
    });
  } finally {
    await app.close();
  }
});
