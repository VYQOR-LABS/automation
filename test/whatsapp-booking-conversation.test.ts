import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { calendar_v3 } from 'googleapis';
import type {
  BookingCalendar,
  BookingConversationKey,
  BookingConversationRepository,
  BookingConversationResult,
  BookingConversationState,
} from '../src/modules/whatsapp/booking-conversation.service.js';
import { BookingConversationService } from '../src/modules/whatsapp/booking-conversation.service.js';
import { extractDurationMinutes } from '../src/modules/ai/booking-fields.js';

const OWNER = 'owner-1';
const SENDER = '254700000001';
const NOW = new Date('2026-12-01T10:00:00.000Z');

function clone<T>(value: T): T {
  return structuredClone(value);
}

class MemoryBookingRepository implements BookingConversationRepository {
  readonly states = new Map<string, BookingConversationState>();
  private readonly processed = new Map<string, BookingConversationResult>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly ownerLocks = new Map<string, Promise<void>>();

  async withOwnerCalendarLock<T>(ownerUserId: string, operation: () => Promise<T>) {
    const prior = this.ownerLocks.get(ownerUserId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = prior.then(() => current);
    this.ownerLocks.set(ownerUserId, queued);
    await prior;
    try {
      return await operation();
    } finally {
      release();
      if (this.ownerLocks.get(ownerUserId) === queued) this.ownerLocks.delete(ownerUserId);
    }
  }

  async withMessageLock(
    key: BookingConversationKey,
    messageId: string | undefined,
    handler: (
      state: BookingConversationState | undefined,
    ) => Promise<{
      state?: BookingConversationState;
      result: BookingConversationResult;
    }>,
  ) {
    const conversationKey = `${key.ownerUserId}:${key.senderPhone}`;
    const processingKey = messageId
      ? `${conversationKey}:${messageId}`
      : undefined;
    const prior = this.locks.get(conversationKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = prior.then(() => current);
    this.locks.set(conversationKey, queued);
    await prior;
    try {
      const previous = processingKey ? this.processed.get(processingKey) : undefined;
      if (previous) return { ...previous, duplicate: true };
      const handled = await handler(
        this.states.has(conversationKey)
          ? clone(this.states.get(conversationKey)!)
          : undefined,
      );
      if (handled.state) this.states.set(conversationKey, clone(handled.state));
      if (processingKey && handled.result.handled && handled.result.response) {
        this.processed.set(processingKey, clone(handled.result));
      }
      return handled.result;
    } finally {
      release();
      if (this.locks.get(conversationKey) === queued) {
        this.locks.delete(conversationKey);
      }
    }
  }

  get(ownerId = OWNER, sender = SENDER) {
    return this.states.get(`${ownerId}:${sender}`);
  }
}

class FakeCalendar implements BookingCalendar {
  events: Array<{ start?: string; end?: string; status?: string }> = [];
  created: calendar_v3.Schema$Event[] = [];
  listCalls: Array<{ startDate: string; endDate: string; timeZone: string }> = [];
  failLookup = false;

  async listEvents(options: { startDate: string; endDate: string; timeZone: string }) {
    this.listCalls.push(options);
    if (this.failLookup) throw new Error('Calendar unavailable.');
    return [
      ...this.events,
      ...this.created.flatMap((event) => {
        const start = event.start?.dateTime;
        const end = event.end?.dateTime;
        return start && end ? [{ start, end }] : [];
      }),
    ];
  }

  async createEvent(event: calendar_v3.Schema$Event) {
    if (this.created.some((candidate) => candidate.id === event.id)) {
      throw new Error('Duplicate event ID.');
    }
    this.created.push(clone(event));
    return event;
  }

  async getEvent(eventId: string) {
    const event = this.created.find((candidate) => candidate.id === eventId);
    if (!event) throw Object.assign(new Error('Event not found.'), { code: 404 });
    return clone(event);
  }
}

function setup(options: {
  now?: Date;
  nowProvider?: () => Date;
  timeZone?: string;
  calendar?: FakeCalendar;
  repository?: MemoryBookingRepository;
  expirationMs?: number;
} = {}) {
  const repository = options.repository ?? new MemoryBookingRepository();
  const calendar = options.calendar ?? new FakeCalendar();
  const service = new BookingConversationService({
    repository,
    calendar,
    approval: { evaluate: async () => ({ approved: true }) },
    composeReply: async ({ draftResponse }) => draftResponse,
    resolveUserTimeZone: async () => options.timeZone ?? 'Africa/Nairobi',
    now: options.nowProvider ?? (() => options.now ?? NOW),
    expirationMs: options.expirationMs,
  });
  return { service, repository, calendar };
}

function send(
  service: BookingConversationService,
  message: string,
  options: { sender?: string; messageId?: string; owner?: string; receivedAt?: string } = {},
) {
  return service.handleMessage({
    ownerUserId: options.owner ?? OWNER,
    senderPhone: options.sender ?? SENDER,
    message,
    ...(options.messageId ? { messageId: options.messageId } : {}),
    ...(options.receivedAt ? { receivedAt: options.receivedAt } : {}),
  });
}

const initialBooking =
  'I want to book a 15-minute session with you tomorrow afternoon.';

test('one message retains date, afternoon preference, duration, and owner attendee', async () => {
  const { service, repository, calendar } = setup();
  const result = await send(service, initialBooking);

  assert.equal(result.handled, true);
  assert.equal(calendar.listCalls.length, 1);
  assert.deepEqual(calendar.listCalls[0], {
    startDate: '2026-12-02',
    endDate: '2026-12-02',
    timeZone: 'Africa/Nairobi',
  });
  const state = repository.get()!;
  assert.equal(state.booking.attendee, 'owner');
  assert.equal(state.booking.date, '2026-12-02');
  assert.deepEqual(state.booking.timeWindow, {
    start: '12:00',
    end: '18:00',
    preference: 'afternoon',
  });
  assert.equal(state.booking.durationMinutes, 15);
  assert.equal(state.stage, 'AWAITING_TIME_SELECTION');
});

test('exact availability request checks the calendar without asking for duration', async () => {
  const { service, repository, calendar } = setup();
  const result = await send(
    service,
    'hi wilfred, i wanted to book a session with you tomorrow in the afternoon are you available for a 15minutes session?',
  );

  assert.equal(result.handled, true);
  assert.equal(calendar.listCalls.length, 1);
  assert.equal(repository.get()!.booking.date, '2026-12-02');
  assert.equal(repository.get()!.booking.timeWindow?.preference, 'afternoon');
  assert.equal(repository.get()!.booking.durationMinutes, 15);
  assert.doesNotMatch(result.response!, /how long|duration/i);
  assert.match(result.response!, /checked my connected primary calendar/i);
});

test('availability questions ask before booking and collect duration before final confirmation', async () => {
  const { service, repository, calendar } = setup();
  const availability = await send(service, 'Is Wilfred free tomorrow at noon?');

  assert.equal(availability.handled, true);
  assert.equal(repository.get()!.stage, 'AWAITING_BOOKING_CONSENT');
  assert.match(availability.response!, /available tomorrow at 12pm/i);
  assert.match(availability.response!, /would you like to schedule a meeting/i);
  assert.equal(calendar.created.length, 0);

  const consent = await send(service, 'Yes');
  assert.equal(repository.get()!.stage, 'COLLECTING_INFORMATION');
  assert.match(consent.response!, /how long should the session be/i);
  assert.equal(calendar.created.length, 0);

  const duration = await send(service, '30 minutes');
  assert.equal(repository.get()!.stage, 'AWAITING_CONFIRMATION');
  assert.match(duration.response!, /should i book a 30-minute meeting/i);
  assert.equal(calendar.created.length, 0);

  const confirmation = await send(service, 'Yes');
  assert.equal(repository.get()!.stage, 'BOOKED');
  assert.equal(calendar.created.length, 1);
  assert.match(confirmation.response!, /30-minute meeting is booked/i);
  assert.match(confirmation.response!, /team will reach out soon to confirm the final details/i);
});

test('a busy availability answer does not start a booking without consent', async () => {
  const calendar = new FakeCalendar();
  calendar.events = [{
    start: '2026-12-02T09:00:00.000Z',
    end: '2026-12-02T10:00:00.000Z',
  }];
  const { service, repository } = setup({ calendar });
  const result = await send(service, 'Is Wilfred free tomorrow at noon?');

  assert.equal(result.handled, true);
  assert.equal(repository.get()!.stage, 'AWAITING_BOOKING_CONSENT');
  assert.match(result.response!, /not available tomorrow at 12pm/i);
  assert.match(result.response!, /would you like us to check another time/i);
  assert.equal(calendar.created.length, 0);

  const declined = await send(service, 'No');
  assert.equal(repository.get()!.stage, 'IDLE');
  assert.match(declined.response!, /no problem/i);
  assert.equal(calendar.created.length, 0);
});

test('books the exact requested time when explicitly authorized if available', async () => {
  const { service, repository, calendar } = setup();
  const result = await send(
    service,
    'Hi, I want to book a 30 minutes session with you tomorrow at noon. If you are free, schedule the session.',
  );

  assert.equal(result.handled, true);
  assert.equal(repository.get()!.stage, 'BOOKED');
  assert.equal(repository.get()!.booking.status, 'booked');
  assert.equal(calendar.created.length, 1);
  assert.equal(calendar.created[0]?.summary, 'Session: Session');
  assert.equal(calendar.created[0]?.start?.dateTime, '2026-12-02T09:00:00.000Z');
  assert.equal(calendar.listCalls.length, 2);
  assert.match(result.response!, /booked your 30-minute session/i);
});

test('does not auto-book a conditionally authorized time that is no longer available', async () => {
  const calendar = new FakeCalendar();
  calendar.events = [{
    start: '2026-12-02T09:00:00.000Z',
    end: '2026-12-02T10:00:00.000Z',
  }];
  const { service, repository } = setup({ calendar });
  const result = await send(
    service,
    'I want to book a 30 minutes session tomorrow at noon. If you are free, schedule it.',
  );

  assert.equal(result.handled, true);
  assert.equal(repository.get()!.stage, 'AWAITING_TIME_SELECTION');
  assert.equal(calendar.created.length, 0);
  assert.match(result.response!, /couldn't find a conflict-free/i);
});

test('duration extraction normalizes supported minute and quarter-hour expressions', () => {
  for (const phrase of [
    '15minutes',
    '15 minutes',
    '15-minute',
    '15 min',
    'a quarter of an hour',
  ]) {
    assert.equal(extractDurationMinutes(phrase), 15, phrase);
  }
});

test('complete multi-message WhatsApp booking checks, confirms, and creates the event', async () => {
  const { service, repository, calendar } = setup();
  const first = await send(service, initialBooking);
  assert.match(first.response!, /Which time works best/);
  assert.equal(calendar.created.length, 0);

  await send(service, 'I want to discuss PayAssure.');
  assert.equal(repository.get()!.booking.topic, 'PayAssure');
  await send(service, '12 PM');
  assert.equal(repository.get()!.stage, 'AWAITING_CONFIRMATION');
  assert.equal(calendar.created.length, 0);

  const confirmed = await send(service, 'Yes');
  assert.match(confirmed.response!, /I’ve booked your 15-minute session about PayAssure/);
  assert.equal(repository.get()!.stage, 'BOOKED');
  assert.equal(calendar.created.length, 1);
});

test('topic provided in the next message merges into the pending booking', async () => {
  const { service, repository } = setup();
  await send(service, initialBooking);
  await send(service, 'I want to discuss PayAssure.');

  const booking = repository.get()!.booking;
  assert.equal(booking.topic, 'PayAssure');
  assert.equal(booking.date, '2026-12-02');
  assert.equal(booking.durationMinutes, 15);
  assert.equal(repository.get()!.stage, 'AWAITING_TIME_SELECTION');
});

test('a later duration correction changes only the duration and rechecks availability', async () => {
  const { service, repository, calendar } = setup();
  await send(service, initialBooking);
  await send(service, 'I want to discuss PayAssure.');
  await send(service, 'Can we make it 30 minutes instead?');

  const state = repository.get()!;
  assert.equal(state.booking.durationMinutes, 30);
  assert.equal(state.booking.topic, 'PayAssure');
  assert.equal(state.booking.date, '2026-12-02');
  assert.equal(state.booking.timeWindow?.preference, 'afternoon');
  assert.equal(calendar.listCalls.length, 2);
});

test('an explicit date correction preserves the remaining booking fields', async () => {
  const { service, repository } = setup();
  await send(service, initialBooking);
  await send(service, 'I want to discuss PayAssure.');
  await send(service, 'Move it to December 4th.');

  const booking = repository.get()!.booking;
  assert.equal(booking.date, '2026-12-04');
  assert.equal(booking.durationMinutes, 15);
  assert.equal(booking.topic, 'PayAssure');
  assert.equal(booking.timeWindow?.preference, 'afternoon');
});

test('a selected offered time advances to the required topic or confirmation stage', async () => {
  const { service, repository } = setup();
  await send(service, 'I want to book a 15-minute session about PayAssure tomorrow afternoon.');
  await send(service, '12 PM');

  const state = repository.get()!;
  assert.equal(state.booking.selectedSlot?.time, '12:00');
  assert.equal(state.stage, 'AWAITING_CONFIRMATION');
  assert.equal(state.booking.eventId, undefined);
  assert.match(state.lastQuestion!, /Should I add it to my calendar/);
});

test('a short answer is used as the missing topic after a time is selected', async () => {
  const { service, repository } = setup();
  await send(service, initialBooking);
  await send(service, '12 PM');
  assert.equal(repository.get()!.stage, 'AWAITING_REQUIRED_DETAILS');

  const response = await send(service, 'PayAssure');
  assert.equal(response.handled, true);
  assert.equal(repository.get()!.booking.topic, 'PayAssure');
  assert.equal(repository.get()!.stage, 'AWAITING_CONFIRMATION');
});

test('a concise 2 PM reply selects the matching offered slot', async () => {
  const { service, repository, calendar } = setup();
  calendar.events = [{
    start: '2026-12-02T09:00:00.000Z',
    end: '2026-12-02T11:00:00.000Z',
  }];
  await send(service, initialBooking);
  assert.ok(repository.get()!.offeredSlots.some((slot) => slot.time === '14:00'));

  await send(service, '2 PM');
  assert.equal(repository.get()!.booking.selectedSlot?.time, '14:00');
  assert.equal(repository.get()!.stage, 'AWAITING_REQUIRED_DETAILS');
  assert.equal(calendar.listCalls.length, 1);
});

test('availability is checked again at confirmation and stale slots are withdrawn', async () => {
  const { service, repository, calendar } = setup();
  await send(service, 'I want to book a 15-minute session about PayAssure tomorrow afternoon.');
  await send(service, '12 PM');
  const selected = repository.get()!.booking.selectedSlot!;
  calendar.events = [{ start: selected.start, end: selected.end }];

  const result = await send(service, 'Yes');

  assert.equal(calendar.created.length, 0);
  assert.equal(repository.get()!.booking.selectedSlot, undefined);
  assert.equal(repository.get()!.stage, 'AWAITING_TIME_SELECTION');
  assert.match(result.response!, /no longer free of conflicts/);
});

test('an unrelated question does not become a booking topic or erase pending details', async () => {
  const { service, repository } = setup();
  await send(service, initialBooking);
  const before = repository.get()!;

  const result = await send(service, 'What is the weather like today?');

  assert.equal(result.handled, false);
  assert.equal(result.pending, true);
  assert.equal(repository.get()!.booking.date, before.booking.date);
  assert.equal(repository.get()!.booking.topic, undefined);
  assert.equal(repository.get()!.offeredSlots.length, before.offeredSlots.length);
});

test('a payment follow-up bypasses an active booking conversation without changing its date', async () => {
  const { service, repository, calendar } = setup();
  await send(service, initialBooking);
  const before = repository.get()!;
  const priorCalendarLookups = calendar.listCalls.length;

  const result = await send(service, 'Wilfred are you there? I sent the payment yesterday');

  assert.equal(result.handled, false);
  assert.equal(result.pending, true);
  assert.equal(repository.get()!.booking.date, before.booking.date);
  assert.equal(repository.get()!.booking.timeWindow?.start, before.booking.timeWindow?.start);
  assert.equal(calendar.listCalls.length, priorCalendarLookups);
});

test('two WhatsApp senders have isolated booking contexts', async () => {
  const { service, repository } = setup();
  await send(service, initialBooking, { sender: '254700000001' });
  await send(service, 'I want to book a 30-minute session next Friday morning.', {
    sender: '254700000002',
  });

  assert.equal(repository.get(OWNER, '254700000001')!.booking.date, '2026-12-02');
  assert.equal(repository.get(OWNER, '254700000001')!.booking.durationMinutes, 15);
  assert.equal(repository.get(OWNER, '254700000002')!.booking.date, '2026-12-04');
  assert.equal(repository.get(OWNER, '254700000002')!.booking.durationMinutes, 30);
});

test('a pending booking survives service reconstruction', async () => {
  const repository = new MemoryBookingRepository();
  const first = setup({ repository });
  await send(first.service, initialBooking);

  const restarted = setup({ repository, calendar: first.calendar });
  await send(restarted.service, 'I want to discuss PayAssure.');

  assert.equal(repository.get()!.booking.date, '2026-12-02');
  assert.equal(repository.get()!.booking.topic, 'PayAssure');
  assert.equal(repository.get()!.stage, 'AWAITING_TIME_SELECTION');
});

test('duplicate inbound message IDs return the original response without repeating calendar lookup', async () => {
  const { service, calendar } = setup();
  const first = await send(service, initialBooking, { messageId: 'wamid.initial' });
  const duplicate = await send(service, initialBooking, { messageId: 'wamid.initial' });

  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.response, first.response);
  assert.equal(calendar.listCalls.length, 1);
});

test('calendar lookup failure is surfaced without claiming availability', async () => {
  const calendar = new FakeCalendar();
  calendar.failLookup = true;
  const { service, repository } = setup({ calendar });

  const result = await send(service, initialBooking);

  assert.match(result.response!, /can’t confirm whether that time is open/i);
  assert.doesNotMatch(result.response!, /available at/);
  assert.equal(repository.get()!.stage, 'FAILED');
});

test('a failed calendar lookup can be retried without losing the booking details', async () => {
  const calendar = new FakeCalendar();
  calendar.failLookup = true;
  const { service, repository } = setup({ calendar });
  await send(service, initialBooking);

  calendar.failLookup = false;
  const result = await send(service, 'Try again');

  assert.equal(result.handled, true);
  assert.equal(repository.get()!.booking.date, '2026-12-02');
  assert.equal(repository.get()!.booking.durationMinutes, 15);
  assert.equal(repository.get()!.stage, 'AWAITING_TIME_SELECTION');
});

test('a successful calendar lookup with no conflict-free slots offers no invented times', async () => {
  const calendar = new FakeCalendar();
  calendar.events = [{
    start: '2026-12-02T00:00:00.000Z',
    end: '2026-12-03T00:00:00.000Z',
  }];
  const { service, repository } = setup({ calendar });

  const result = await send(service, initialBooking);

  assert.match(result.response!, /couldn't find a conflict-free/);
  assert.equal(repository.get()!.offeredSlots.length, 0);
  assert.equal(repository.get()!.stage, 'AWAITING_TIME_SELECTION');
});

test('confirmed booking is created once and duplicate confirmation delivery is idempotent', async () => {
  const { service, repository, calendar } = setup();
  await send(service, 'I want to book a 15-minute session about PayAssure tomorrow afternoon.');
  await send(service, '12 PM');
  const confirmation = await send(service, 'Yes', { messageId: 'wamid.confirm' });
  const duplicate = await send(service, 'Yes', { messageId: 'wamid.confirm' });

  assert.match(confirmation.response!, /I’ve booked your 15-minute session/);
  assert.equal(duplicate.duplicate, true);
  assert.equal(calendar.created.length, 1);
  assert.equal(repository.get()!.stage, 'BOOKED');
});

test('simultaneous confirmations from separate senders cannot reserve the same slot twice', async () => {
  const { service, repository, calendar } = setup();
  await send(service, 'I want to book a 15-minute session about PayAssure tomorrow afternoon.', {
    sender: '254700000001',
  });
  await send(service, 'I want to book a 15-minute session about PayAssure tomorrow afternoon.', {
    sender: '254700000002',
  });
  await send(service, '12 PM', { sender: '254700000001' });
  await send(service, '12 PM', { sender: '254700000002' });

  const results = await Promise.all([
    send(service, 'Yes', { sender: '254700000001' }),
    send(service, 'Yes', { sender: '254700000002' }),
  ]);

  assert.equal(calendar.created.length, 1);
  assert.equal(results.filter((result) => /booked/.test(result.response ?? '')).length, 1);
  assert.ok([...repository.states.values()].some((state) => state.stage === 'AWAITING_TIME_SELECTION'));
});

test('relative date resolution follows the owner local date in Africa/Nairobi', async () => {
  const lateEvening = new Date('2026-12-01T20:30:00.000Z');
  const { service, repository, calendar } = setup({ now: lateEvening });
  await send(service, initialBooking);

  assert.equal(repository.get()!.booking.date, '2026-12-02');
  assert.equal(calendar.listCalls[0]!.startDate, '2026-12-02');
  const start = repository.get()!.offeredSlots[0]!.start;
  assert.equal(new Intl.DateTimeFormat('en', {
    timeZone: 'Africa/Nairobi',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(start)), '12:00');
});

test('relative dates use the inbound WhatsApp timestamp when processing crosses local midnight', async () => {
  const { service, repository, calendar } = setup({
    now: new Date('2026-12-01T22:30:00.000Z'),
  });
  await send(service, initialBooking, {
    receivedAt: '2026-12-01T20:30:00.000Z',
  });

  assert.equal(repository.get()!.booking.date, '2026-12-02');
  assert.equal(calendar.listCalls[0]!.startDate, '2026-12-02');
});

test('an expired pending booking is not reused for a short reply', async () => {
  const repository = new MemoryBookingRepository();
  let now = NOW;
  const { service } = setup({ repository, nowProvider: () => now, expirationMs: 60_000 });
  await send(service, initialBooking);
  now = new Date(NOW.getTime() + 61_000);

  const result = await service.handleMessage({
    ownerUserId: OWNER,
    senderPhone: SENDER,
    message: 'PayAssure',
  });

  assert.equal(result.handled, true);
  assert.match(result.response!, /meeting request has expired/);
  assert.equal(repository.get()!.stage, 'EXPIRED');
});
