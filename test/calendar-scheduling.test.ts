import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerAppTools } from '../src/app/register-tools.js';
import type { CalendarService } from '../src/modules/google/calendar.service.js';
import {
  analyzeCalendarSchedulingEvents,
  getSchedulingPeriodDateBounds,
  isCompoundSchedulingPreference,
  normalizeSchedulingQuery,
  parseSchedulingPreferences,
  type SchedulingEvent,
} from '../src/modules/google/calendar/scheduling.js';
import {
  createContextualAnalysis,
  createContextualFallback,
} from '../src/modules/ai/orchestrator/contextual-analysis.js';
import { deriveToolExecutionStates } from '../src/modules/ai/orchestrator/tool-result-state.js';

const now = new Date('2026-11-30T12:00:00.000Z');

test('calendar scheduling analysis uses historical occurrences and avoids next-week conflicts', () => {
  const history: SchedulingEvent[] = [
    {
      id: 'autonest-1',
      recurringEventId: 'autonest-series',
      summary: 'AutoNest session',
      description: 'Project discussion',
      start: '2026-11-17T14:00:00Z',
      end: '2026-11-17T15:00:00Z',
      status: 'confirmed',
    },
    {
      id: 'autonest-2',
      recurringEventId: 'autonest-series',
      summary: 'AutoNest session',
      description: 'Project discussion',
      start: '2026-11-24T14:00:00Z',
      end: '2026-11-24T15:00:00Z',
      status: 'confirmed',
    },
    {
      id: 'future',
      summary: 'AutoNest session',
      start: '2026-12-01T14:00:00Z',
      end: '2026-12-01T15:00:00Z',
    },
    {
      id: 'series-definition',
      summary: 'AutoNest recurring meeting',
      recurrence: ['RRULE:FREQ=WEEKLY'],
      start: '2026-11-10T14:00:00Z',
      end: '2026-11-10T15:00:00Z',
    },
  ];
  const nextWeek: SchedulingEvent[] = [{
    id: 'busy-tuesday',
    summary: 'Existing commitment',
    start: '2026-12-08T14:00:00Z',
    end: '2026-12-08T15:00:00Z',
    status: 'confirmed',
  }];

  const result = analyzeCalendarSchedulingEvents(history, nextWeek, 'UTC', now);

  assert.equal(result.historicalEventCount, 2);
  assert.equal(result.lastMeeting?.id, 'autonest-2');
  assert.deepEqual(result.meetingTimeDistribution, [{ time: '14:00', count: 2 }]);
  assert.deepEqual(result.mostFrequentStartTimes, ['14:00']);
  assert.equal(result.observedDurationMinutes, 60);
  assert.equal(result.durationEvidence, 'repeated_pattern');
  assert.ok(result.candidateSlots.length > 0);
  assert.ok(result.candidateSlots.every((slot) =>
    slot.date !== '2026-12-08' || slot.time !== '14:00'));
  assert.ok(result.candidateSlots.some((slot) =>
    slot.date !== '2026-12-08' && slot.time === '14:00'));
});

test('calendar scheduling honors afternoon and 2 PM preferences and reports conflicts', () => {
  const history: SchedulingEvent[] = [{
    id: 'autonest-history',
    summary: 'AutoNest session',
    start: '2026-11-24T11:00:00Z',
    end: '2026-11-24T12:00:00Z',
  }];
  const commitments: SchedulingEvent[] = [
    {
      id: 'busy-tuesday',
      summary: 'Existing commitment',
      start: '2026-12-08T14:00:00Z',
      end: '2026-12-08T15:00:00Z',
    },
    {
      id: 'all-day-wednesday',
      summary: 'All-day commitment',
      start: '2026-12-09',
      end: '2026-12-10',
    },
  ];
  const result = analyzeCalendarSchedulingEvents(
    history,
    commitments,
    'UTC',
    now,
    'next_week',
    { preferredTime: '14:00', dayPart: 'afternoon' },
  );

  assert.equal(result.period.start, '2026-12-07');
  assert.equal(result.period.end, '2026-12-13');
  assert.equal(result.candidateSlots[0]?.time, '14:00');
  assert.ok(result.candidateSlots.every((slot) => {
    const hour = Number(slot.time.slice(0, 2));
    return hour >= 12 && hour < 18;
  }));
  assert.ok(result.candidateSlots.every((slot) =>
    slot.date !== '2026-12-08' || slot.time !== '14:00'));
  assert.ok(result.candidateSlots.every((slot) => slot.date !== '2026-12-09'));
  assert.ok(result.conflicts.some((conflict) =>
    conflict.date === '2026-12-08' && conflict.event === 'Existing commitment'));
});

test('calendar conflict detection uses interval overlap and ignores free events', () => {
  const result = analyzeCalendarSchedulingEvents(
    [],
    [{
      id: 'busy',
      summary: 'Existing commitment',
      start: '2026-12-03T10:00:00Z',
      end: '2026-12-03T11:00:00Z',
      status: 'confirmed',
    }, {
      id: 'free',
      summary: 'Free hold',
      start: '2026-12-03T11:00:00Z',
      end: '2026-12-03T12:00:00Z',
      transparency: 'transparent',
    }],
    'UTC',
    now,
    'tomorrow',
    { preferredTime: '10:30' },
    30,
    '2026-12-03',
  );

  assert.ok(result.conflicts.some((conflict) =>
    conflict.date === '2026-12-03' && conflict.preferredTime === '10:30' &&
    conflict.event === 'Existing commitment'));
  assert.ok(result.candidateSlots.length > 0);
  assert.ok(result.candidateSlots.every((slot) => slot.date === '2026-12-03'));
  assert.ok(result.candidateSlots.every((slot) => slot.time !== '10:00' && slot.time !== '10:30'));
  assert.ok(result.candidateSlots.some((slot) => slot.time === '11:30'));
});

test('calendar scheduling analysis requests duration when no historical duration is supported', () => {
  const result = analyzeCalendarSchedulingEvents(
    [{
      id: 'all-day',
      summary: 'AutoNest planning',
      start: '2026-11-24',
      end: '2026-11-25',
    }],
    [],
    'UTC',
    now,
  );

  assert.equal(result.historicalEventCount, 1);
  assert.ok(result.candidateSlots.length > 0);
  assert.ok(result.candidateSlots.every((slot) => slot.durationMinutes === 30));
  assert.equal(result.durationLimitation, undefined);
});

test('scheduling query and natural-language time preferences normalize without losing intent', () => {
  assert.equal(normalizeSchedulingQuery('AutoNest team'), 'AutoNest');
  assert.equal(normalizeSchedulingQuery('the AutoNest group'), 'AutoNest');
  assert.deepEqual(
    parseSchedulingPreferences('I prefer an afternoon session, preferably around 2 PM.'),
    { preferredTime: '14:00', dayPart: 'afternoon' },
  );
  assert.deepEqual(
    getSchedulingPeriodDateBounds('next_week', 'Africa/Nairobi', now),
    { startDate: '2026-12-07', endDate: '2026-12-13' },
  );
});

test('compound weekday and time preferences retain only the requested free candidate windows', () => {
  const preferenceText = 'Wednesday after 4 or Thursday morning, not Friday';
  assert.equal(isCompoundSchedulingPreference(preferenceText), true);
  assert.deepEqual(parseSchedulingPreferences(preferenceText), {});

  const result = analyzeCalendarSchedulingEvents(
    [],
    [],
    'Africa/Nairobi',
    new Date('2026-12-07T06:00:00.000Z'),
    'this_week',
    { preferenceText },
    30,
  );
  const candidateWeekdays = result.candidateSlots.map((slot) => ({
    weekday: new Intl.DateTimeFormat('en', {
      timeZone: 'Africa/Nairobi',
      weekday: 'long',
    }).format(new Date(`${slot.date}T12:00:00.000Z`)),
    time: slot.time,
  }));

  assert.ok(candidateWeekdays.length > 0);
  assert.ok(candidateWeekdays.every(({ weekday, time }) =>
    weekday === 'Wednesday' && time > '16:00' ||
    weekday === 'Thursday' && Number(time.slice(0, 2)) < 12));
  assert.ok(candidateWeekdays.some(({ weekday }) => weekday === 'Wednesday'));
  assert.ok(candidateWeekdays.some(({ weekday }) => weekday === 'Thursday'));
});

test('calendar scheduling analysis computes meeting times in the requested local timezone', () => {
  const result = analyzeCalendarSchedulingEvents(
    [{
      id: 'autonest-nairobi',
      summary: 'AutoNest session',
      start: '2026-11-24T05:00:00Z',
      end: '2026-11-24T06:00:00Z',
    }],
    [],
    'Africa/Nairobi',
    now,
  );

  assert.deepEqual(result.meetingTimeDistribution, [{ time: '08:00', count: 1 }]);
  assert.equal(result.durationEvidence, 'single_observation');
  assert.ok(result.candidateSlots.some((slot) => slot.time === '09:00'));
});

test('scheduling lookup retrieves history and next-week commitments independently', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const executionNow = new Date();
  const historicalStart = new Date(executionNow.getTime() - 86_400_000);
  const historicalEnd = new Date(historicalStart.getTime() + 3_600_000);
  const expectedPeriod = getSchedulingPeriodDateBounds('next_week', 'UTC', executionNow);
  const calendar = {
    async listEvents(options: Record<string, unknown>) {
      calls.push(options);
      if (options.q) {
        return [{
          id: 'past',
          summary: 'AutoNest session',
          start: historicalStart.toISOString(),
          end: historicalEnd.toISOString(),
          status: 'confirmed',
        }];
      }
      return [];
    },
  } as unknown as CalendarService;
  const tools = registerAppTools(calendar, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });
  const validated = tools.validateInput('calendar_scheduling_lookup', {
    q: 'AutoNest team',
    timeZone: 'UTC',
    preferenceText: 'afternoon, preferably around 2 PM',
  });
  const result = await tools.execute('calendar_scheduling_lookup', validated) as {
    success: boolean;
    tool: string;
    data: {
      historicalEventCount: number;
      retrieval: { historicalStatus: string; availabilityStatus: string; partial: boolean };
      candidateSlots: Array<{ time: string }>;
      query: {
        q: string;
        normalizedQ: string;
        historicalEndDate: string;
        availabilityStartDate: string;
        availabilityEndDate: string;
      };
    };
  };

  assert.deepEqual(calls.map(({ q, startDate, endDate, timeZone }) => ({
    q,
    startDate,
    endDate,
    timeZone,
  })), [
    {
      q: 'AutoNest',
      startDate: '1970-01-01',
      endDate: calls[0]?.endDate,
      timeZone: 'UTC',
    },
    {
      q: undefined,
      startDate: expectedPeriod.startDate,
      endDate: expectedPeriod.endDate,
      timeZone: 'UTC',
    },
  ]);
  assert.equal(result.success, true);
  assert.equal(result.tool, 'calendar_scheduling_lookup');
  assert.equal(result.data.historicalEventCount, 1);
  assert.equal(result.data.retrieval.historicalStatus, 'completed');
  assert.equal(result.data.retrieval.availabilityStatus, 'completed');
  assert.equal(result.data.retrieval.partial, false);
  assert.ok(result.data.candidateSlots.length > 0);
  assert.deepEqual(result.data.query, {
    q: 'AutoNest team',
    normalizedQ: 'AutoNest',
    timeZone: 'UTC',
    availabilityPeriod: 'next_week',
    historicalStartDate: '1970-01-01',
    historicalEndDate: executionNow.toISOString().slice(0, 10),
    availabilityStartDate: expectedPeriod.startDate,
    availabilityEndDate: expectedPeriod.endDate,
    preferredTime: '14:00',
    dayPart: 'afternoon',
  });
  assert.throws(() => tools.validateInput('calendar_scheduling_lookup', {
    q: 'AutoNest',
    timeZone: 'East African Time',
  }));
  assert.throws(() => tools.validateInput('calendar_scheduling_lookup', {
    q: 'AutoNest',
    preferredTime: '2 PM',
  }));
});

test('scheduling lookup preserves a successful branch when next-week availability fails', async () => {
  const calendar = {
    async listEvents(options: Record<string, unknown>) {
      if (!options.q) throw new Error('Calendar API unavailable');
      return [{
        id: 'past',
        summary: 'AutoNest session',
        start: '2026-11-24T14:00:00Z',
        end: '2026-11-24T15:00:00Z',
      }];
    },
  } as unknown as CalendarService;
  const tools = registerAppTools(calendar, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });

  test('scheduling results reach contextual synthesis and produce grounded options', () => {
    const data = {
      query: {
        timeZone: 'Africa/Nairobi',
        availabilityPeriod: 'next_week',
      },
      retrieval: {
        historicalStatus: 'completed',
        availabilityStatus: 'completed',
        partial: false,
      },
      period: {
        start: '2026-12-07',
        end: '2026-12-13',
        timeZone: 'Africa/Nairobi',
      },
      historicalEventCount: 1,
      historicalEvents: [{
        id: 'autonest',
        summary: 'AutoNest session',
        start: '2026-11-24T11:00:00Z',
        end: '2026-11-24T12:00:00Z',
      }],
      lastMeeting: {
        summary: 'AutoNest session',
        start: '2026-11-24T11:00:00Z',
      },
      mostFrequentStartTimes: ['14:00'],
      durationEvidence: 'single_observation',
      durationSampleCount: 1,
      observedDurationMinutes: 60,
      candidateSlots: [{
        date: '2026-12-08',
        time: '14:00',
        durationMinutes: 60,
      }],
      availabilityEventCount: 0,
      availabilityEvents: [],
      conflicts: [],
    };
    const results = [{
      tool: 'calendar_scheduling_lookup',
      success: true,
      data,
    }];
    const analysis = createContextualAnalysis(
      'Schedule another AutoNest team meeting next week around 2 PM.',
      results,
      deriveToolExecutionStates(results),
      now,
    );
    const response = createContextualFallback(analysis);

    assert.deepEqual(analysis.scheduling, data);
    assert.match(response, /December 8, 2026 at 2:00 PM/);
    assert.match(response, /60-minute duration/);
    assert.match(response, /does not confirm the other attendees are available/);
  });

  const result = await tools.execute('calendar_scheduling_lookup', {
    q: 'AutoNest',
    timeZone: 'UTC',
  }) as {
    success: boolean;
    data: {
      retrieval: { historicalStatus: string; availabilityStatus: string; availabilityError: { code: string } };
      candidateSlots: unknown[];
    };
  };

  assert.equal(result.success, true);
  assert.equal(result.data.retrieval.historicalStatus, 'completed');
  assert.equal(result.data.retrieval.availabilityStatus, 'failed');
  assert.equal(result.data.retrieval.availabilityError.code, 'GOOGLE_API_ERROR');
  assert.deepEqual(result.data.candidateSlots, []);
});

test('scheduling lookup preserves next-week data when historical retrieval fails', async () => {
  const calendar = {
    async listEvents(options: Record<string, unknown>) {
      if (options.q) throw new Error('Historical Calendar API unavailable');
      return [{
        id: 'busy',
        summary: 'Existing commitment',
        start: '2026-12-08T14:00:00Z',
        end: '2026-12-08T15:00:00Z',
      }];
    },
  } as unknown as CalendarService;
  const tools = registerAppTools(calendar, {
    listMessages: async () => [],
    getMessage: async () => ({}),
  });

  const result = await tools.execute('calendar_scheduling_lookup', {
    q: 'AutoNest',
    timeZone: 'UTC',
  }) as {
    success: boolean;
    data: {
      retrieval: { historicalStatus: string; availabilityStatus: string; partial: boolean };
      availabilityEventCount: number;
      candidateSlots: unknown[];
    };
  };

  assert.equal(result.success, true);
  assert.equal(result.data.retrieval.historicalStatus, 'failed');
  assert.equal(result.data.retrieval.availabilityStatus, 'completed');
  assert.equal(result.data.retrieval.partial, true);
  assert.equal(result.data.availabilityEventCount, 1);
  assert.ok(result.data.candidateSlots.length > 0);
});

test('scheduling fallback uses an explicitly requested duration when history has none', () => {
  const data = {
    query: {
      timeZone: 'Africa/Nairobi',
      availabilityStartDate: '2026-12-04',
      preferredTime: '10:00',
    },
    retrieval: {
      historicalStatus: 'completed',
      availabilityStatus: 'completed',
      partial: false,
    },
    period: {
      start: '2026-12-04',
      end: '2026-12-04',
      timeZone: 'Africa/Nairobi',
    },
    historicalEventCount: 0,
    requestedDurationMinutes: 30,
    candidateSlots: [{
      date: '2026-12-04',
      time: '10:00',
      durationMinutes: 30,
    }],
    conflicts: [],
  };
  const results = [{
    tool: 'calendar_scheduling_lookup',
    success: true,
    data,
  }];
  const analysis = createContextualAnalysis(
    'Check whether a 30-minute meeting is available on December 4 at 10 AM.',
    results,
    deriveToolExecutionStates(results),
    now,
  );
  const response = createContextualFallback(analysis);

  assert.match(response, /requested 30-minute duration/);
  assert.match(response, /Friday, December 4, 2026 at 10:00 AM/);
  assert.match(response, /has no recorded calendar conflict/);
  assert.doesNotMatch(response, /How long should the session be/);
  assert.doesNotMatch(response, /historical meeting/);
});

test('scheduling analysis calculates Nairobi business-hour slots for an empty Tuesday', () => {
  const analysis = analyzeCalendarSchedulingEvents(
    [],
    [],
    'Africa/Nairobi',
    new Date('2026-12-07T06:00:00.000Z'),
    'next_week',
    {},
    30,
    '2026-12-15',
  );

  assert.ok(analysis.candidateSlots.length >= 2);
  assert.ok(analysis.candidateSlots.every((slot) => slot.time >= '09:00' && slot.time < '17:00'));
  assert.equal(analysis.candidateSlots[0]?.durationMinutes, 30);
});

test('scheduling analysis offers nearest free times when noon is busy', () => {
  const analysis = analyzeCalendarSchedulingEvents(
    [],
    [{
      id: 'busy-noon',
      start: '2026-12-15T11:00:00+03:00',
      end: '2026-12-15T13:00:00+03:00',
      status: 'confirmed',
    }],
    'Africa/Nairobi',
    new Date('2026-12-07T06:00:00.000Z'),
    'next_week',
    { preferredTime: '12:00' },
    30,
    '2026-12-15',
  );

  const times = analysis.candidateSlots.map((slot) => slot.time);
  assert.doesNotMatch(times.join(','), /12:00/);
  assert.ok(times.includes('13:30') || times.includes('13:00') || times.includes('10:30'));
});

test('all-day event makes the exact Tuesday unavailable', () => {
  const analysis = analyzeCalendarSchedulingEvents(
    [],
    [{
      id: 'all-day',
      start: '2026-12-15',
      end: '2026-12-16',
      status: 'confirmed',
    }],
    'Africa/Nairobi',
    new Date('2026-12-07T06:00:00.000Z'),
    'next_week',
    {},
    30,
    '2026-12-15',
  );

  assert.equal(analysis.candidateSlots.length, 0);
  assert.equal(analysis.availabilityEventCount, 1);
});
