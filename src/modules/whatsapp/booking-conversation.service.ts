import { createHash, randomUUID } from 'node:crypto';
import type { calendar_v3 } from 'googleapis';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { getCalendarLookupTimeRange } from '../google/calendar/time-range.js';
import { extractDurationMinutes } from '../ai/booking-fields.js';
import {
  detectCustomerIntents,
  hasNonSchedulingCustomerIntent,
} from '../intelligence/intelligence.service.js';
import type { ComposeReplySummary } from './compose-reply.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY = 12;

export type BookingStage =
  | 'IDLE'
  | 'COLLECTING_INFORMATION'
  | 'CHECKING_AVAILABILITY'
  | 'AWAITING_BOOKING_CONSENT'
  | 'AWAITING_TIME_SELECTION'
  | 'AWAITING_REQUIRED_DETAILS'
  | 'AWAITING_CONFIRMATION'
  | 'BOOKING'
  | 'BOOKED'
  | 'FAILED'
  | 'EXPIRED';

export type BookingSlot = {
  date: string;
  time: string;
  start: string;
  end: string;
};

export type BookingConversationState = {
  intent: 'calendar_scheduling';
  stage: BookingStage;
  booking: {
    id: string;
    attendee: 'owner';
    date?: string;
    timeWindow?: {
      start: string;
      end: string;
      preference?: 'morning' | 'afternoon' | 'evening';
    };
    durationMinutes?: number;
    topic?: string;
    timezone: string;
    status: string;
    selectedSlot?: BookingSlot;
    eventId?: string;
  };
  offeredSlots: BookingSlot[];
  missingFields: string[];
  awaitingFields: string[];
  lastQuestion?: string;
  history: Array<{ role: 'customer' | 'assistant'; content: string; at: string }>;
  lastUpdated: string;
};

export const bookingConversationStateSchema = z.object({
  intent: z.literal('calendar_scheduling'),
  stage: z.enum([
    'IDLE',
    'COLLECTING_INFORMATION',
    'CHECKING_AVAILABILITY',
    'AWAITING_BOOKING_CONSENT',
    'AWAITING_TIME_SELECTION',
    'AWAITING_REQUIRED_DETAILS',
    'AWAITING_CONFIRMATION',
    'BOOKING',
    'BOOKED',
    'FAILED',
    'EXPIRED',
  ]),
  booking: z.object({
    id: z.string().uuid(),
    attendee: z.literal('owner'),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    timeWindow: z.object({
      start: z.string().regex(/^\d{2}:\d{2}$/),
      end: z.string().regex(/^\d{2}:\d{2}$/),
      preference: z.enum(['morning', 'afternoon', 'evening']).optional(),
    }).optional(),
    durationMinutes: z.number().int().positive().max(480).optional(),
    topic: z.string().max(160).optional(),
    timezone: z.string().min(1),
    status: z.string().min(1),
    selectedSlot: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      time: z.string().regex(/^\d{2}:\d{2}$/),
      start: z.string().datetime(),
      end: z.string().datetime(),
    }).optional(),
    eventId: z.string().optional(),
  }).strict(),
  offeredSlots: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    time: z.string().regex(/^\d{2}:\d{2}$/),
    start: z.string().datetime(),
    end: z.string().datetime(),
  })).max(3),
  missingFields: z.array(z.string()),
  awaitingFields: z.array(z.string()),
  lastQuestion: z.string().optional(),
  history: z.array(z.object({
    role: z.enum(['customer', 'assistant']),
    content: z.string(),
    at: z.string().datetime(),
  })).max(MAX_HISTORY),
  lastUpdated: z.string().datetime(),
}).strict();

export type BookingConversationResult = {
  handled: boolean;
  response?: string;
  duplicate?: boolean;
  pending?: boolean;
};

export type BookingConversationKey = {
  ownerUserId: string;
  senderPhone: string;
};

export interface BookingConversationRepository {
  withMessageLock(
    key: BookingConversationKey,
    messageId: string | undefined,
    handler: (
      state: BookingConversationState | undefined,
    ) => Promise<{
      state?: BookingConversationState;
      result: BookingConversationResult;
    }>,
  ): Promise<BookingConversationResult>;
  withOwnerCalendarLock<T>(ownerUserId: string, operation: () => Promise<T>): Promise<T>;
}

type CalendarEvent = {
  start?: string;
  end?: string;
  status?: string;
};

export type BookingCalendar = {
  listEvents(options: {
    startDate: string;
    endDate: string;
    timeZone: string;
  }): Promise<CalendarEvent[]>;
  createEvent(event: calendar_v3.Schema$Event): Promise<calendar_v3.Schema$Event>;
  getEvent(eventId: string): Promise<calendar_v3.Schema$Event>;
};

type BookingConversationOptions = {
  repository: BookingConversationRepository;
  calendar: BookingCalendar;
  approval: {
    evaluate(action: {
      userId: string;
      toolName: string;
      payload: Record<string, unknown>;
    }): Promise<{ approved: boolean; message?: string }>;
  };
  composeReply?: (input: {
    customerMessage: string;
    summary: ComposeReplySummary;
    draftResponse: string;
    conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  }) => Promise<string>;
  resolveUserTimeZone?: (userId: string) => Promise<string | undefined>;
  now?: () => Date;
  expirationMs?: number;
};

function isValidTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format(new Date());
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

function localParts(date: Date, timeZone: string) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
  return values as Record<'year' | 'month' | 'day' | 'hour' | 'minute', string>;
}

function localDate(date: Date, timeZone: string) {
  const parts = localParts(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function zonedDateTime(date: string, time: string, timeZone: string) {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const target = Date.UTC(year!, month! - 1, day!, hour!, minute!);
  let timestamp = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = localParts(new Date(timestamp), timeZone);
    const represented = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
    );
    timestamp += target - represented;
  }
  return new Date(timestamp).toISOString();
}

function validDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return parsed.toISOString().slice(0, 10) === value;
}

function nextWeekday(now: Date, timeZone: string, weekday: string, strictlyNext: boolean) {
  const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const currentDate = localDate(now, timeZone);
  const [year, month, day] = currentDate.split('-').map(Number);
  const currentDay = new Date(Date.UTC(year!, month! - 1, day!)).getUTCDay();
  const targetDay = weekdays.indexOf(weekday.toLowerCase());
  const distance = (targetDay - currentDay + 7) % 7;
  const offset = strictlyNext && distance === 0 ? 7 : distance;
  const result = new Date(Date.UTC(year!, month! - 1, day! + offset));
  return result.toISOString().slice(0, 10);
}

function extractDate(message: string, timeZone: string, now: Date) {
  const explicit = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(message)?.[1];
  if (explicit && validDate(explicit)) return explicit;

  const monthDate = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\b/i.exec(message);
  if (monthDate?.[1] && monthDate[2]) {
    const monthNames = [
      'jan', 'feb', 'mar', 'apr', 'may', 'jun',
      'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
    ];
    const month = monthNames.indexOf(monthDate[1].slice(0, 3).toLowerCase()) + 1;
    let year = monthDate[3] ? Number(monthDate[3]) : Number(localDate(now, timeZone).slice(0, 4));
    const day = Number(monthDate[2]);
    let candidate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (!validDate(candidate)) return undefined;
    if (!monthDate[3] && candidate < localDate(now, timeZone)) {
      year += 1;
      candidate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return candidate;
  }

  const numericDate = /\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/.exec(message);
  if (numericDate) {
    const candidate = `${numericDate[3]}-${String(Number(numericDate[1])).padStart(2, '0')}-${String(Number(numericDate[2])).padStart(2, '0')}`;
    if (validDate(candidate)) return candidate;
  }

  const relative = /\b(today|tomorrow)\b/i.exec(message)?.[1]?.toLowerCase();
  if (relative) {
    const range = getCalendarLookupTimeRange({
      period: relative === 'today' ? 'today' : 'tomorrow',
      timeZone,
      now,
    });
    return range.timeMin ? localDate(new Date(range.timeMin), timeZone) : undefined;
  }

  const weekday = /\b(?:(next|this)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.exec(message);
  if (weekday?.[2]) {
    return nextWeekday(now, timeZone, weekday[2], weekday[1]?.toLowerCase() === 'next');
  }
  return undefined;
}

function toMinutes(value: string) {
  const [hours, minutes] = value.split(':').map(Number);
  return hours! * 60 + minutes!;
}

function formatTime(minutes: number) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function parseClock(value: string, meridiem: string) {
  const [hourText, minuteText] = value.split(':');
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (hour < 1 || hour > 12 || minute > 59) return undefined;
  hour %= 12;
  if (meridiem.toLowerCase().startsWith('p')) hour += 12;
  return formatTime(hour * 60 + minute);
}

function extractTimeWindow(message: string) {
  const lower = message.toLowerCase();
  const dayPart = /\b(morning|afternoon|evening)\b/.exec(lower)?.[1] as
    | keyof typeof config.bookingTimeWindows
    | undefined;
  if (dayPart) {
    const window = config.bookingTimeWindows[dayPart];
    return { start: window.start, end: window.end, preference: dayPart };
  }

  if (/\b(?:at\s+)?(?:noon|midday)\b/.test(lower)) {
    return { start: '12:00', end: '12:30' };
  }
  if (/\b(?:at\s+)?midnight\b/.test(lower)) {
    return { start: '00:00', end: '00:30' };
  }

  const range = /\b(?:between|from)\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\s+(?:and|to)\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i.exec(message);
  if (range) {
    const start = parseClock(`${range[1]}${range[2] ? `:${range[2]}` : ''}`, range[3]!);
    const end = parseClock(`${range[4]}${range[5] ? `:${range[5]}` : ''}`, range[6]!);
    if (start && end && toMinutes(end) > toMinutes(start)) return { start, end };
  }

  const exact = /\b(?:at|around|about|near)?\s*(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i.exec(message);
  if (!exact) return undefined;
  const start = parseClock(`${exact[1]}${exact[2] ? `:${exact[2]}` : ''}`, exact[3]!);
  if (!start) return undefined;
  return { start, end: formatTime(Math.min(toMinutes(start) + 30, 24 * 60)) };
}

function extractDuration(message: string) {
  return extractDurationMinutes(message);
}

function extractTopic(message: string) {
  const explicit = /\b(?:discuss|talk about|about|regarding|topic(?:\s+is)?|change the topic to)\s+(.+?)(?:[?.!,]|$)/i.exec(message);
  const topic = explicit?.[1]?.trim().replace(/\s+/g, ' ');
  return topic && topic.length <= 160 ? topic : undefined;
}

function isBookingIntent(message: string) {
  return /\b(?:book|schedule|arrange|set up|setup)\b.{0,100}\b(?:meeting|session|appointment|event)\b|\b(?:book|schedule|arrange)\s+(?:a|an)\s+(?:meeting|session|appointment)\b/i
    .test(message);
}

function isSpecificAvailabilityQuestion(message: string) {
  return /\b(?:free|available|open)\b/i.test(message) &&
    (/\?/.test(message) || /^(?:is|are|am|can|could|would|do you know|any)\b/i.test(message.trim()));
}

function authorizesBookingIfAvailable(message: string) {
  return (
    /\bif\b.{0,60}\b(?:free|available|open)\b.{0,60}\b(?:book|schedule|arrange|set up)\b/i.test(message) ||
    /\b(?:book|schedule|arrange|set up)\b.{0,60}\bif\b.{0,60}\b(?:free|available|open)\b/i.test(message)
  );
}

function isConfirmation(message: string) {
  return /^(?:yes(?:,?\s+please)?|yeah|yep|correct|confirm|confirmed|please do|go ahead|that works|sounds good)[.! ]*$/i
    .test(message.trim());
}

function isRejection(message: string) {
  return /^(?:no|nope|cancel|never mind|nevermind|don't book)[.! ]*$/i.test(message.trim());
}

function looksLikeUnrelatedQuestion(message: string) {
  return /[?]/.test(message) ||
    /^(?:what|when|where|why|who|how|can|could|would|do|does|did|is|are|tell me|hi|hello)\b/i
      .test(message.trim());
}

function formatSlot(slot: BookingSlot, timeZone: string) {
  return new Intl.DateTimeFormat('en', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(slot.start));
}

function formatSlotForReply(
  date: string,
  time: string | undefined,
  timeZone: string,
  now: Date,
) {
  const today = localDate(now, timeZone);
  const difference = (Date.parse(`${date}T00:00:00.000Z`) -
    Date.parse(`${today}T00:00:00.000Z`)) / DAY_MS;
  const day = difference === 0
    ? 'today'
    : difference === 1
      ? 'tomorrow'
      : new Intl.DateTimeFormat('en', {
          weekday: 'long',
          timeZone: 'UTC',
        }).format(new Date(`${date}T00:00:00.000Z`));
  if (!time) return day;
  const [hour, minute] = time.split(':').map(Number);
  const timeLabel = `${hour! % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''}${hour! < 12 ? 'am' : 'pm'}`;
  return `${day} at ${timeLabel}`;
}

function isSlotAvailable(slotStart: number, slotEnd: number, events: CalendarEvent[], timeZone: string) {
  return !events.some((event) => {
    if (!event.start || !event.end || event.status === 'cancelled') return false;
    const eventStart = /^\d{4}-\d{2}-\d{2}$/.test(event.start)
      ? Date.parse(zonedDateTime(event.start, '00:00', timeZone))
      : Date.parse(event.start);
    const eventEnd = /^\d{4}-\d{2}-\d{2}$/.test(event.end)
      ? Date.parse(zonedDateTime(event.end, '00:00', timeZone))
      : Date.parse(event.end);
    return Number.isFinite(eventStart) && Number.isFinite(eventEnd) &&
      eventStart < slotEnd && eventEnd > slotStart;
  });
}

function isCalendarEventNotFound(error: unknown) {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as {
    code?: unknown;
    status?: unknown;
    response?: { status?: unknown };
  };
  return record.code === 404 ||
    record.code === '404' ||
    record.status === 404 ||
    record.response?.status === 404;
}

function slotsFromCalendar(
  date: string,
  window: { start: string; end: string },
  durationMinutes: number,
  events: CalendarEvent[],
  timeZone: string,
  now: Date,
  preferredTime?: string,
) {
  const startMinute = toMinutes(window.start);
  const endMinute = toMinutes(window.end);
  const slots: BookingSlot[] = [];
  for (let minute = startMinute; minute + durationMinutes <= endMinute; minute += 30) {
    const start = zonedDateTime(date, formatTime(minute), timeZone);
    const end = new Date(Date.parse(start) + durationMinutes * 60_000).toISOString();
    if (Date.parse(start) <= now.getTime()) continue;
    if (!isSlotAvailable(Date.parse(start), Date.parse(end), events, timeZone)) continue;
    slots.push({ date, time: formatTime(minute), start, end });
  }
  return slots.sort((left, right) =>
    Number(right.time === preferredTime) - Number(left.time === preferredTime) ||
    left.time.localeCompare(right.time)).slice(0, 3);
}

function createEventId(bookingId: string) {
  const hash = createHash('sha256').update(bookingId).digest('hex');
  return `a${hash.slice(0, 39)}`;
}

function getMissingFields(state: BookingConversationState) {
  const missing: string[] = [];
  if (!state.booking.date) missing.push('date');
  if (!state.booking.timeWindow) missing.push('time_window');
  if (!state.booking.durationMinutes) missing.push('duration_minutes');
  return missing;
}

function questionForMissing(field: string) {
  if (field === 'date') return 'What day would you like to meet?';
  if (field === 'time_window') return 'What time of day works best for you?';
  return 'How long should the session be?';
}

function isActive(state: BookingConversationState) {
  return !['IDLE', 'BOOKED', 'EXPIRED'].includes(state.stage);
}

export class BookingConversationService {
  private readonly now: () => Date;
  private readonly expirationMs: number;

  constructor(private readonly options: BookingConversationOptions) {
    this.now = options.now ?? (() => new Date());
    this.expirationMs = options.expirationMs ?? DAY_MS;
  }

  async handleMessage(input: BookingConversationKey & {
    message: string;
    messageId?: string;
    receivedAt?: string;
  }): Promise<BookingConversationResult> {
    const text = input.message.trim();
    if (!text) return { handled: false };
    const intents = detectCustomerIntents(text);
    const meaningfulIntents = intents.filter((intent) =>
      !['greeting_or_presence_check', 'thanks_or_acknowledgement'].includes(intent));
    if (
      hasNonSchedulingCustomerIntent(meaningfulIntents) &&
      intents.some((intent) =>
        ['availability_question', 'demo_or_meeting_request'].includes(intent))
    ) {
      return { handled: false };
    }
    const senderPhone = input.senderPhone.replace(/\D/g, '');
    if (!senderPhone) throw new Error('WhatsApp sender phone must contain digits.');
    const now = this.now();
    const receivedAt = input.receivedAt ? new Date(input.receivedAt) : now;
    if (!Number.isFinite(receivedAt.getTime())) {
      throw new Error('WhatsApp message receivedAt must be a valid timestamp.');
    }
    const resolvedTimeZone = await this.options.resolveUserTimeZone?.(input.ownerUserId);
    if (resolvedTimeZone && !isValidTimeZone(resolvedTimeZone)) {
      throw new Error('The authenticated owner has an invalid time zone configured.');
    }
    const timeZone = resolvedTimeZone ?? config.appTimeZone;

    return this.options.repository.withMessageLock(
      { ownerUserId: input.ownerUserId, senderPhone },
      input.messageId,
      async (existing) => {
        let state = existing;
        const hadActiveState = Boolean(state && isActive(state));
        if (
          hadActiveState &&
          hasNonSchedulingCustomerIntent(meaningfulIntents)
        ) {
          return { state, result: { handled: false, pending: true } };
        }
        if (state && isActive(state) && now.getTime() - Date.parse(state.lastUpdated) > this.expirationMs) {
          state = {
            ...state,
            stage: 'EXPIRED',
            booking: { ...state.booking, status: 'expired' },
            lastUpdated: now.toISOString(),
          };
        }

        if (state?.stage === 'EXPIRED' && !isBookingIntent(text)) {
          const likelyReply = !looksLikeUnrelatedQuestion(text) && (
            isConfirmation(text) ||
            isRejection(text) ||
            Boolean(extractDate(text, timeZone, receivedAt)) ||
            Boolean(extractTimeWindow(text)) ||
            Boolean(extractDuration(text)) ||
            text.length <= 100
          );
          if (likelyReply) {
            const response = await this.composeBookingResponse(text, {
              intent: 'calendar_scheduling',
              requestedTime: null,
              isFree: null,
              alternatives: [],
              bookingStatus: 'expired',
            }, 'That meeting request has expired. If you still want to meet, please share a new day, time, and duration.', [
              ...this.getModelConversationHistory(state),
              { role: 'user', content: text },
            ]);
            const updated = {
              ...state,
              lastUpdated: now.toISOString(),
              history: [...state.history, { role: 'assistant' as const, content: response, at: now.toISOString() }]
                .slice(-MAX_HISTORY),
            };
            return { state: updated, result: { handled: true, response } };
          }
        }

        if (state?.stage === 'FAILED' && /\b(?:retry|try again)\b/i.test(text)) {
          if (state.booking.selectedSlot && state.booking.topic) {
            return this.createBooking(state, input.ownerUserId, now);
          }
          return this.checkAvailability(state, now);
        }

        let availabilityOnlyInquiry = false;
        if (!state || state.stage === 'IDLE' || state.stage === 'EXPIRED' || state.stage === 'FAILED') {
          if (!isBookingIntent(text)) {
            const date = isSpecificAvailabilityQuestion(text)
              ? extractDate(text, timeZone, receivedAt)
              : undefined;
            const timeWindow = isSpecificAvailabilityQuestion(text)
              ? extractTimeWindow(text)
              : undefined;
            if (!date || !timeWindow || timeWindow.preference) {
              return { state, result: { handled: false } };
            }
            availabilityOnlyInquiry = true;
          }
          state = {
            intent: 'calendar_scheduling',
            stage: 'COLLECTING_INFORMATION',
            booking: {
              id: randomUUID(),
              attendee: 'owner',
              timezone: timeZone,
              status: availabilityOnlyInquiry
                ? 'checking_availability'
                : 'collecting_information',
            },
            offeredSlots: [],
            missingFields: [],
            awaitingFields: [],
            history: [],
            lastUpdated: now.toISOString(),
          };
        } else if (state.stage === 'BOOKED') {
          if (isBookingIntent(text)) {
            state = {
              intent: 'calendar_scheduling',
              stage: 'COLLECTING_INFORMATION',
              booking: {
                id: randomUUID(),
                attendee: 'owner',
                timezone: timeZone,
                status: 'collecting_information',
              },
              offeredSlots: [],
              missingFields: [],
              awaitingFields: [],
              history: [],
              lastUpdated: now.toISOString(),
            };
          } else if (isConfirmation(text) || extractTimeWindow(text) || extractDuration(text)) {
            const response = await this.composeBookingResponse(text, {
              intent: 'calendar_scheduling',
              requestedTime: null,
              isFree: null,
              alternatives: [],
              bookingStatus: 'already_booked',
            }, 'That session is already booked. If you need another one, tell me the day and time you have in mind.', [
              ...this.getModelConversationHistory(state),
              { role: 'user', content: text },
            ]);
            return {
              state,
              result: {
                handled: true,
                response,
              },
            };
          } else {
            return { state, result: { handled: false } };
          }
        } else if (!isActive(state)) {
          return { state, result: { handled: false } };
        }

        const history = [...state.history, {
          role: 'customer' as const,
          content: text,
          at: now.toISOString(),
        }].slice(-MAX_HISTORY);
        state = {
          ...state,
          booking: { ...state.booking, timezone: timeZone },
          history,
          lastUpdated: now.toISOString(),
        };

        if (
          hadActiveState &&
          looksLikeUnrelatedQuestion(text) &&
          !/\b(?:move|change|make it|reschedule|shift|instead)\b/i.test(text) &&
          !extractTopic(text) &&
          !isBookingIntent(text)
        ) {
          return { state, result: { handled: false, pending: true } };
        }

        if (isRejection(text)) {
          const nextState = {
            ...state,
            stage: 'IDLE' as const,
            booking: { ...state.booking, status: 'cancelled' },
            offeredSlots: [],
            awaitingFields: [],
            lastQuestion: undefined,
          };
          const response = await this.composeBookingResponse(text, {
            ...this.createReplySummary(nextState, now),
            bookingStatus: 'cancelled',
          }, 'No problem. We will leave the meeting unbooked; the customer can ask to schedule another time whenever they are ready.', this.getModelConversationHistory(state));
          return {
            state: {
              ...nextState,
              history: [...state.history, { role: 'assistant' as const, content: response, at: now.toISOString() }].slice(-MAX_HISTORY),
            },
            result: { handled: true, response },
          };
        }

        if (state.stage === 'AWAITING_BOOKING_CONSENT') {
          if (!isConfirmation(text)) {
            return { state, result: { handled: false, pending: true } };
          }
          if (!state.booking.selectedSlot) {
            const response = state.offeredSlots.length
              ? `Sure. Would one of these times work: ${state.offeredSlots.slice(0, 2).map((slot) => formatSlot(slot, timeZone)).join(' or ')}?`
              : 'Sure. What day and time would you like me to check?';
            return this.saveResponse(
              state,
              response,
              state.offeredSlots.length ? ['time_selection'] : ['date', 'time_window'],
              state.offeredSlots.length ? 'AWAITING_TIME_SELECTION' : 'COLLECTING_INFORMATION',
              now,
            );
          }
          state.booking.topic ??= 'Meeting';
          state.booking.status = 'booking_consent_given';
          state.stage = 'COLLECTING_INFORMATION';
          state.missingFields = getMissingFields(state);
          const response = state.missingFields.length
            ? questionForMissing(state.missingFields[0]!)
            : `Great. To confirm, should I book a ${state.booking.durationMinutes}-minute meeting for ${formatSlot(state.booking.selectedSlot, timeZone)}?`;
          return this.saveResponse(
            state,
            response,
            state.missingFields,
            state.missingFields.length ? 'COLLECTING_INFORMATION' : 'AWAITING_CONFIRMATION',
            now,
          );
        }

        const date = extractDate(text, timeZone, receivedAt);
        const extractedTimeWindow = extractTimeWindow(text);
        const duration = extractDuration(text);
        const explicitTopic = extractTopic(text);
        const conditionalBookingRequested = authorizesBookingIfAvailable(text);
        const selectedOfferedSlots =
          state.stage === 'AWAITING_TIME_SELECTION' &&
          extractedTimeWindow &&
          !date &&
          !duration
            ? state.offeredSlots.filter((slot) => slot.time === extractedTimeWindow.start)
            : [];
        const selectedOfferedSlot = selectedOfferedSlots.length === 1
          ? selectedOfferedSlots[0]
          : undefined;
        const timeWindow = selectedOfferedSlot ? undefined : extractedTimeWindow;
        let timingChanged = false;
        if (date && date !== state.booking.date) {
          state.booking.date = date;
          timingChanged = true;
        }
        if (timeWindow && (
          timeWindow.start !== state.booking.timeWindow?.start ||
          timeWindow.end !== state.booking.timeWindow?.end
        )) {
          state.booking.timeWindow = timeWindow;
          timingChanged = true;
        }
        if (duration && duration !== state.booking.durationMinutes) {
          state.booking.durationMinutes = duration;
          timingChanged = true;
        }
        if (explicitTopic) state.booking.topic = explicitTopic;
        if (conditionalBookingRequested && !state.booking.topic) {
          state.booking.topic = 'Session';
        }
        if (timingChanged) {
          state.booking.selectedSlot = undefined;
          state.offeredSlots = [];
        }

        if (selectedOfferedSlot) {
          state.booking.selectedSlot = selectedOfferedSlot;
        } else if (selectedOfferedSlots.length > 1) {
          const response = 'I found that time on more than one day. Which date did you mean?';
          return this.saveResponse(state, response, ['date'], 'AWAITING_TIME_SELECTION', now);
        }

        if (
          !state.booking.topic &&
          !explicitTopic &&
          state.stage === 'AWAITING_REQUIRED_DETAILS' &&
          !looksLikeUnrelatedQuestion(text) &&
          text.length <= 100 &&
          !extractTimeWindow(text) &&
          !extractDuration(text) &&
          !extractDate(text, timeZone, receivedAt)
        ) {
          state.booking.topic = text.replace(/[.!]+$/, '').trim();
        }

        if (
          !date &&
          !timeWindow &&
          !duration &&
          !explicitTopic &&
          !state.booking.selectedSlot &&
          !isConfirmation(text) &&
          !isRejection(text) &&
          !isBookingIntent(text)
        ) {
          return { state, result: { handled: false, pending: true } };
        }

        if (availabilityOnlyInquiry) {
          return this.checkAvailability(
            state,
            now,
            input.ownerUserId,
            false,
            config.businessHours.defaultMeetingMinutes,
            true,
          );
        }

        if (state.booking.selectedSlot) {
          if (!state.booking.durationMinutes) {
            const response = questionForMissing('duration_minutes');
            return this.saveResponse(state, response, ['duration_minutes'], 'COLLECTING_INFORMATION', now);
          }
          if (!state.booking.topic) {
            const response = 'What would you like us to discuss during the session?';
            return this.saveResponse(state, response, ['topic'], 'AWAITING_REQUIRED_DETAILS', now);
          }
          if (state.stage !== 'AWAITING_CONFIRMATION' || explicitTopic || timingChanged) {
            const response = `Please confirm: a ${state.booking.durationMinutes}-minute session about ${state.booking.topic} on ${formatSlot(state.booking.selectedSlot, timeZone)}. Should I add it to my calendar?`;
            return this.saveResponse(state, response, [], 'AWAITING_CONFIRMATION', now);
          }
          if (isConfirmation(text)) {
            return this.createBooking(state, input.ownerUserId, now);
          }
          if (state.stage === 'AWAITING_CONFIRMATION') {
            const response = 'Please reply yes to add the proposed session to my calendar, or no to cancel.';
            return this.saveResponse(state, response, [], 'AWAITING_CONFIRMATION', now);
          }
        }

        if (state.stage === 'AWAITING_CONFIRMATION' && isConfirmation(text)) {
          return this.createBooking(state, input.ownerUserId, now);
        }

        state.missingFields = getMissingFields(state);
        if (state.missingFields.length > 0) {
          const response = questionForMissing(state.missingFields[0]!);
          return this.saveResponse(
            state,
            response,
            [state.missingFields[0]!],
            'COLLECTING_INFORMATION',
            now,
          );
        }

        if (
          timingChanged ||
          state.offeredSlots.length === 0 ||
          state.stage === 'COLLECTING_INFORMATION' ||
          state.stage === 'CHECKING_AVAILABILITY'
        ) {
          return this.checkAvailability(
            state,
            now,
            input.ownerUserId,
            conditionalBookingRequested && Boolean(timeWindow && !timeWindow.preference),
            undefined,
            false,
            state.booking.status === 'booking_consent_given',
          );
        }

        if (state.stage === 'AWAITING_TIME_SELECTION') {
          const response = this.offerSlots(state);
          return this.saveResponse(state, response, ['time_selection'], 'AWAITING_TIME_SELECTION', now);
        }

        if (state.stage === 'AWAITING_REQUIRED_DETAILS' && state.booking.topic) {
          const response = `Please confirm: a ${state.booking.durationMinutes}-minute session about ${state.booking.topic} on ${state.booking.selectedSlot ? formatSlot(state.booking.selectedSlot, timeZone) : 'your chosen time'}. Should I add it to my calendar?`;
          return this.saveResponse(state, response, [], 'AWAITING_CONFIRMATION', now);
        }

        return { state, result: { handled: false, pending: true } };
      },
    );
  }

  private async checkAvailability(
    state: BookingConversationState,
    now: Date,
    ownerUserId?: string,
    bookExactRequestedTimeIfAvailable = false,
    durationOverride?: number,
    availabilityOnly = false,
    confirmExactRequestedTime = false,
  ) {
    state.stage = 'CHECKING_AVAILABILITY';
    state.booking.status = 'checking_availability';
    state.booking.selectedSlot = undefined;
    state.missingFields = [];
    try {
      const { date, timeWindow, timezone } = state.booking;
      const durationMinutes = state.booking.durationMinutes ?? durationOverride;
      if (!date || !timeWindow || !durationMinutes) {
        throw new Error('Booking availability requires a date, time window, and duration.');
      }
      const events = await this.options.calendar.listEvents({
        startDate: date,
        endDate: date,
        timeZone: timezone,
      });
      const slots = slotsFromCalendar(
        date,
        timeWindow,
        durationMinutes,
        events,
        timezone,
        now,
        timeWindow.preference ? undefined : timeWindow.start,
      );
      state.offeredSlots = slots;
      if (availabilityOnly) {
        const exactRequestedSlot = slots.find((slot) => slot.time === timeWindow.start);
        state.booking.selectedSlot = exactRequestedSlot;
        state.booking.status = 'awaiting_booking_consent';
        const requestedTime = formatSlotForReply(date, timeWindow.start, timezone, now);
        const response = exactRequestedSlot
          ? `We are available ${requestedTime}; we don't have any scheduled activity then. Would you like to schedule a meeting?`
          : slots.length
            ? `Sorry, we are not available ${requestedTime}, but we have other times available. Would you like to schedule one of them?`
            : `Sorry, we are not available ${requestedTime}. Would you like us to check another time?`;
        return this.saveResponse(
          state,
          response,
          ['booking_consent'],
          'AWAITING_BOOKING_CONSENT',
          now,
        );
      }
      if (slots.length === 0) {
        const when = timeWindow.preference ?? `between ${timeWindow.start} and ${timeWindow.end}`;
        const response = `I couldn't find a conflict-free ${durationMinutes}-minute slot on ${date} ${when} in my connected primary calendar. Would another time or day work?`;
        return this.saveResponse(state, response, ['time_window'], 'AWAITING_TIME_SELECTION', now);
      }
      const exactRequestedSlot = bookExactRequestedTimeIfAvailable
        ? slots.find((slot) => slot.time === timeWindow.start)
        : undefined;
      if (exactRequestedSlot && ownerUserId) {
        state.booking.selectedSlot = exactRequestedSlot;
        return this.createBooking(state, ownerUserId, now);
      }
      const selectedExactSlot = confirmExactRequestedTime &&
          !timeWindow.preference
        ? slots.find((slot) => slot.time === timeWindow.start)
        : undefined;
      if (selectedExactSlot) {
        state.booking.selectedSlot = selectedExactSlot;
        state.booking.topic ??= 'Meeting';
        const response = `To confirm, should I book a ${durationMinutes}-minute meeting for ${formatSlot(selectedExactSlot, timezone)}?`;
        return this.saveResponse(state, response, [], 'AWAITING_CONFIRMATION', now);
      }
      const response = this.offerSlots(state);
      return this.saveResponse(state, response, ['time_selection'], 'AWAITING_TIME_SELECTION', now);
    } catch (error) {
      logger.error({
        bookingId: state.booking.id,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }, 'WhatsApp booking availability lookup failed');
      const response = 'I can’t confirm whether that time is open right now. Could you share another time that works for you?';
      return this.saveResponse(state, response, [], 'FAILED', now);
    }
  }

  private offerSlots(state: BookingConversationState) {
    const slots = state.offeredSlots.map((slot) => formatSlot(slot, state.booking.timezone));
    if (slots.length === 0) {
      return 'I don’t have a conflict-free time in that window. What other day or time should I check?';
    }
    return `I checked my connected primary calendar and found no conflicts at ${slots.join(', or ')}. Which time works best for you?`;
  }

  private async composeBookingResponse(
    customerMessage: string,
    summary: ComposeReplySummary,
    draftResponse: string,
    conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [],
  ) {
    if (!this.options.composeReply) {
      throw new Error('Booking reply composition must be configured.');
    }
    return this.options.composeReply({
      customerMessage,
      summary,
      draftResponse,
      conversationHistory,
    });
  }

  private getModelConversationHistory(state: BookingConversationState) {
    return state.history.map(({ role, content }) => ({
      role: role === 'customer' ? 'user' as const : 'assistant' as const,
      content,
    }));
  }

  private createReplySummary(state: BookingConversationState, now: Date): ComposeReplySummary {
    const { booking, offeredSlots } = state;
    const exactRequestedSlot = booking.date && booking.timeWindow &&
      !booking.timeWindow.preference
      ? offeredSlots.find((slot) =>
          slot.date === booking.date && slot.time === booking.timeWindow!.start)
      : undefined;
    return {
      intent: 'calendar_scheduling',
      requestedTime: booking.selectedSlot
        ? formatSlotForReply(
            booking.selectedSlot.date,
            booking.selectedSlot.time,
            booking.timezone,
            now,
          )
        : booking.date && booking.timeWindow
          ? formatSlotForReply(
              booking.date,
              booking.timeWindow.start,
              booking.timezone,
              now,
            )
          : booking.date
            ? formatSlotForReply(booking.date, undefined, booking.timezone, now)
            : null,
      isFree: booking.selectedSlot
        ? true
        : state.stage === 'AWAITING_BOOKING_CONSENT'
          ? Boolean(exactRequestedSlot)
          : state.stage === 'AWAITING_TIME_SELECTION' &&
            booking.date &&
            booking.timeWindow &&
            !booking.timeWindow.preference
          ? Boolean(exactRequestedSlot)
          : null,
      alternatives: offeredSlots
        .filter((slot) =>
          state.stage === 'AWAITING_TIME_SELECTION' || slot !== exactRequestedSlot)
        .slice(0, 2)
        .map((slot) => formatSlotForReply(
          slot.date,
          slot.time,
          booking.timezone,
          now,
        )),
      bookingStatus: booking.status,
      timeZone: booking.timezone,
      ...(booking.durationMinutes ? { durationMinutes: booking.durationMinutes } : {}),
      awaitingFields: state.awaitingFields,
    };
  }

  private async saveResponse(
    state: BookingConversationState,
    draftResponse: string,
    awaitingFields: string[],
    stage: BookingStage,
    now: Date,
  ) {
    const customerMessage = [...state.history].reverse()
      .find(({ role }) => role === 'customer')?.content ?? '';
    const nextState: BookingConversationState = {
      ...state,
      stage,
      booking: {
        ...state.booking,
        status: state.booking.status === 'booking_consent_given' &&
            stage === 'COLLECTING_INFORMATION'
          ? state.booking.status
          : stage.toLowerCase(),
      },
      awaitingFields,
      lastUpdated: now.toISOString(),
    };
    const response = await this.composeBookingResponse(
      customerMessage,
      this.createReplySummary(nextState, now),
      draftResponse,
      this.getModelConversationHistory(nextState),
    );
    const updated: BookingConversationState = {
      ...nextState,
      lastQuestion: response,
      history: [...state.history, { role: 'assistant' as const, content: response, at: now.toISOString() }]
        .slice(-MAX_HISTORY),
    };
    return { state: updated, result: { handled: true, response, pending: isActive(updated) } };
  }

  private async createBooking(
    state: BookingConversationState,
    ownerUserId: string,
    now: Date,
  ): Promise<{ state: BookingConversationState; result: BookingConversationResult }> {
    const slot = state.booking.selectedSlot;
    const topic = state.booking.topic;
    const timeWindow = state.booking.timeWindow;
    const duration = state.booking.durationMinutes;
    if (!slot || !topic || !duration || !timeWindow) {
      const response = 'I’m missing a booking detail. Please choose a time and tell me what the session is about.';
      return this.saveResponse(state, response, ['time_selection', 'topic'], 'AWAITING_REQUIRED_DETAILS', now);
    }
    const eventId = createEventId(state.booking.id);
    const event: calendar_v3.Schema$Event = {
      id: eventId,
      summary: `Session: ${topic}`,
      description: 'Session arranged through VICO AI WhatsApp booking.',
      start: { dateTime: slot.start, timeZone: state.booking.timezone },
      end: { dateTime: slot.end, timeZone: state.booking.timezone },
      extendedProperties: { private: { vicoBookingId: state.booking.id } },
    };

    return this.options.repository.withOwnerCalendarLock(ownerUserId, async () => {
      let alreadyCreated: calendar_v3.Schema$Event | undefined;
      try {
        alreadyCreated = await this.options.calendar.getEvent(eventId);
      } catch (error) {
        if (!isCalendarEventNotFound(error)) {
          logger.error({
            bookingId: state.booking.id,
            errorName: error instanceof Error ? error.name : 'UnknownError',
          }, 'WhatsApp booking idempotency lookup failed');
          const response = 'I couldn’t safely verify whether this session is already on my calendar, so I did not create another one.';
          return this.saveResponse(state, response, [], 'FAILED', now);
        }
      }
      if (alreadyCreated) {
        if (alreadyCreated.extendedProperties?.private?.vicoBookingId !== state.booking.id) {
          const response = 'I couldn’t safely verify the existing calendar event, so I did not create another one.';
          return this.saveResponse(state, response, [], 'FAILED', now);
        }
        return this.markBooked(state, alreadyCreated, eventId, now);
      }

      let events: CalendarEvent[];
      try {
        events = await this.options.calendar.listEvents({
          startDate: slot.date,
          endDate: slot.date,
          timeZone: state.booking.timezone,
        });
      } catch (error) {
        logger.error({
          bookingId: state.booking.id,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }, 'WhatsApp booking final availability check failed');
        const response = 'I couldn’t recheck my calendar before booking, so I haven’t added anything. Please try again in a moment.';
        return this.saveResponse(state, response, [], 'FAILED', now);
      }

      if (
        Date.parse(slot.start) <= now.getTime() ||
        !isSlotAvailable(Date.parse(slot.start), Date.parse(slot.end), events, state.booking.timezone)
      ) {
        state.booking.selectedSlot = undefined;
        state.offeredSlots = slotsFromCalendar(
          slot.date,
          timeWindow,
          duration,
          events,
          state.booking.timezone,
          now,
        );
        const response = state.offeredSlots.length > 0
          ? `That time is no longer free of conflicts in my primary calendar. ${this.offerSlots(state)}`
          : 'That time is no longer free of conflicts in my primary calendar, and I found no other suitable time in that window. What other day or time should I check?';
        return this.saveResponse(state, response, ['time_selection'], 'AWAITING_TIME_SELECTION', now);
      }

      try {
        const approval = await this.options.approval.evaluate({
          userId: ownerUserId,
          toolName: 'calendar_create',
          payload: { calendarId: 'primary', event },
        });
        if (!approval.approved) {
          const response = approval.message ?? 'I can’t add that session because calendar approval is required.';
          return this.saveResponse(state, response, [], 'FAILED', now);
        }
        state.stage = 'BOOKING';
        state.booking.status = 'booking';
        let created: calendar_v3.Schema$Event;
        try {
          created = await this.options.calendar.createEvent(event);
        } catch (createError) {
          let existing: calendar_v3.Schema$Event;
          try {
            existing = await this.options.calendar.getEvent(eventId);
          } catch (lookupError) {
            if (isCalendarEventNotFound(lookupError)) throw createError;
            throw lookupError;
          }
          if (existing?.extendedProperties?.private?.vicoBookingId === state.booking.id) {
            created = existing;
          } else {
            throw createError;
          }
        }
        return this.markBooked(state, created, eventId, now);
      } catch (error) {
        logger.error({
          bookingId: state.booking.id,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }, 'WhatsApp booking calendar event creation failed');
        const response = 'I couldn’t add the session to my calendar. No booking was confirmed; please try again or choose another time.';
        return this.saveResponse(state, response, [], 'FAILED', now);
      }
    });
  }

  private async markBooked(
    state: BookingConversationState,
    event: calendar_v3.Schema$Event,
    eventId: string,
    now: Date,
  ) {
    const slot = state.booking.selectedSlot!;
    const topic = state.booking.topic!;
    const duration = state.booking.durationMinutes!;
    const formattedSlot = formatSlot(slot, state.booking.timezone);
    const draftResponse = topic === 'Meeting'
      ? `Your ${duration}-minute meeting is booked for ${formattedSlot}. Our team will reach out soon to confirm the final details.`
      : `I’ve booked your ${duration}-minute session about ${topic} for ${formattedSlot}. Our team will reach out soon to confirm the final details.`;
    const nextState: BookingConversationState = {
      ...state,
      stage: 'BOOKED',
      booking: { ...state.booking, status: 'booked', eventId: event.id ?? eventId },
      awaitingFields: [],
      missingFields: [],
      lastQuestion: undefined,
      lastUpdated: now.toISOString(),
    };
    const customerMessage = [...state.history].reverse()
      .find(({ role }) => role === 'customer')?.content ?? '';
    const response = await this.composeBookingResponse(
      customerMessage,
      this.createReplySummary(nextState, now),
      draftResponse,
      this.getModelConversationHistory(state),
    );
    const updated: BookingConversationState = {
      ...nextState,
      lastQuestion: response,
      history: [...state.history, { role: 'assistant' as const, content: response, at: now.toISOString() }]
        .slice(-MAX_HISTORY),
    };
    return { state: updated, result: { handled: true, response, pending: false } };
  }
}
