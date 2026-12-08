import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client.js';
import {
  aiConversationMessages,
  aiConversations,
  heldCustomerMessages,
} from '../../db/schema.js';
import { extractDurationMinutes } from '../ai/booking-fields.js';
import {
  detectCustomerIntents,
  hasNonSchedulingCustomerIntent,
} from '../intelligence/intelligence.service.js';
import { resolveWeekdayCalendarDate } from '../google/calendar/time-range.js';
import {
  EMPTY_CONVERSATION_BOOKING_STATE,
  type ConversationBookingState,
  type ConversationContext,
  type ConversationMessage,
  type CustomerConversationContext,
} from './types.js';

const HISTORY_LIMIT = 20;

export function customerConversationKey(senderPhone: string) {
  const normalizedPhone = senderPhone.replace(/\D/g, '');
  if (!normalizedPhone) throw new Error('Customer phone number must contain digits.');
  return `whatsapp-customer:${normalizedPhone}`;
}

const bookingStateSchema = z.object({
  date: z.string().nullable(),
  time: z.string().regex(/^\d{2}:\d{2}$/).nullable(),
  durationMinutes: z.number().int().positive().max(480).nullable(),
  meetingType: z.enum(['in_person', 'online']).nullable(),
  status: z.enum(['none', 'proposed', 'consented', 'confirmed', 'cancelled']),
}).strict();

export type ConversationMemoryRepository = {
  load(ownerUserId: string, conversationKey: string): Promise<{
    history: ConversationMessage[];
    summary: string;
    bookingState: ConversationBookingState;
  } | undefined>;
  saveTurn(input: {
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    assistantReply: string;
    bookingState: ConversationBookingState;
    summary: string;
  }): Promise<void>;
  holdCustomerMessage?(input: {
    id: string;
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    reason: string;
    executionId: string;
  }): Promise<void>;
  listHeldCustomerMessages?(ownerUserId: string): Promise<Array<{
    id: string;
    conversationKey: string;
    customerMessage: string;
    reason: string;
    executionId: string;
    status: string;
    retryCount: number;
    createdAt: Date;
  }>>;
  getHeldCustomerMessage?(ownerUserId: string, id: string): Promise<{
    id: string;
    conversationKey: string;
    customerMessage: string;
    reason: string;
    executionId: string;
    status: string;
    retryCount: number;
  } | undefined>;
  resolveHeldCustomerMessage?(ownerUserId: string, id: string): Promise<void>;
  claimHeldCustomerMessage?(ownerUserId: string, id: string): Promise<boolean>;
  clear(ownerUserId: string, conversationKey: string): Promise<void>;
};

function localDate(now: Date, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function parseDate(message: string, currentDate: string) {
  const iso = /\b(20\d{2}-\d{2}-\d{2})\b/.exec(message)?.[1];
  if (iso && Number.isFinite(Date.parse(`${iso}T00:00:00.000Z`))) return iso;
  const lower = message.toLowerCase();
  const offset = /\bday after tomorrow\b/.test(lower)
    ? 2
    : /\btomorrow\b/.test(lower)
      ? 1
      : /\btoday\b/.test(lower)
        ? 0
        : undefined;
  if (offset !== undefined) {
    const date = new Date(`${currentDate}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() + offset);
    return date.toISOString().slice(0, 10);
  }

  const weekdayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const weekday = weekdayNames.findIndex((name) => new RegExp(`\\b${name}\\b`, 'i').test(message));
  if (weekday >= 0) {
    const date = new Date(`${currentDate}T00:00:00.000Z`);
    const difference = (weekday - date.getUTCDay() + 7) % 7 || 7;
    date.setUTCDate(date.getUTCDate() + difference);
    return date.toISOString().slice(0, 10);
  }

  const monthDate = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\b/i.exec(message);
  if (!monthDate) return undefined;
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const month = months.indexOf(monthDate[1]!.slice(0, 3).toLowerCase()) + 1;
  const currentYear = Number(currentDate.slice(0, 4));
  let year = monthDate[3] ? Number(monthDate[3]) : currentYear;
  let date = `${year}-${String(month).padStart(2, '0')}-${String(Number(monthDate[2])).padStart(2, '0')}`;
  if (!monthDate[3] && date < currentDate) {
    year += 1;
    date = `${year}-${String(month).padStart(2, '0')}-${String(Number(monthDate[2])).padStart(2, '0')}`;
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
    ? date
    : undefined;
}

function parseTime(message: string, previousTime: string | null) {
  const twentyFourHour = /\b([01]\d|2[0-3]):([0-5]\d)\b/.exec(message);
  if (twentyFourHour) return `${twentyFourHour[1]}:${twentyFourHour[2]}`;

  const twelveHour = /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i.exec(message);
  if (twelveHour) {
    const hour = Number(twelveHour[1]) % 12 + (/p/i.test(twelveHour[3]!) ? 12 : 0);
    return `${String(hour).padStart(2, '0')}:${twelveHour[2] ?? '00'}`;
  }
  if (/\bnoon\b/i.test(message)) return '12:00';
  if (/\bmidnight\b/i.test(message)) return '00:00';

  const bareTime = /\b(?:at|for|do|make it)\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?\b/i.exec(message);
  const shortSelection = /^\s*(1[0-2]|0?[1-9])(?::([0-5]\d))?(?:\s+(?:is fine|works|is good))?[.!]?\s*$/i.exec(message);
  const selectedTime = bareTime ?? shortSelection;
  if (!selectedTime) return undefined;
  const hour = Number(selectedTime[1]);
  const previousHour = previousTime ? Number(previousTime.slice(0, 2)) : undefined;
  const isPm = previousHour !== undefined && previousHour >= 12;
  return `${String(hour % 12 + (isPm ? 12 : 0)).padStart(2, '0')}:${selectedTime[2] ?? '00'}`;
}

function updateBookingState(
  previous: ConversationBookingState,
  message: string,
  now: Date,
  timeZone: string,
): ConversationBookingState {
  const customerIntents = detectCustomerIntents(message);
  const hasSchedulingIntent = customerIntents.some((intent) =>
    intent === 'demo_or_meeting_request' || intent === 'availability_question');
  const pendingBooking = previous.status === 'proposed' || previous.status === 'consented';
  const shortSchedulingContinuation = pendingBooking &&
    !hasNonSchedulingCustomerIntent(customerIntents) &&
    message.trim().length <= 80 &&
    /^(?:around\s+)?(?:at\s+)?(?:\d{1,2}(?::[0-5]\d)?(?:\s*[ap]\.?m\.?)?|tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|yes|yep|yeah|sure|that works)\b/i
      .test(message.trim());
  if (!hasSchedulingIntent && !shortSchedulingContinuation) return previous;

  const parsedDate = resolveWeekdayCalendarDate(message, timeZone, now) ??
    parseDate(message, localDate(now, timeZone));
  const parsedTime = parseTime(message, previous.time);
  const durationMinutes = extractDurationMinutes(message) ?? previous.durationMinutes;
  const meetingType = /\b(?:online|virtual|video|zoom|meet(?:ing)? link)\b/i.test(message)
    ? 'online'
    : /\b(?:in[- ]person|in person|onsite|on-site)\b/i.test(message)
      ? 'in_person'
      : previous.meetingType;
  const cancelled = /\b(?:cancel|cancelled|canceled|call it off)\b/i.test(message);
  const confirmation = /^(?:yes|yep|yeah|sure|confirmed|confirm|book it|that works|that is fine|that's fine|5 is fine)\b/i
    .test(message.trim());
  const rejection = /^(?:no|no thanks|not now|maybe later|don't book|do not book)[.! ]*$/i
    .test(message.trim());
  const bookingIntent = /\b(?:book|schedule|arrange|set up|reschedule|move)\b|\b(?:can|could|would) we meet\b|\bI (?:want|need|would like) to meet\b/i
    .test(message);
  const hasBookingDetails = Boolean(
    parsedDate || parsedTime || durationMinutes || meetingType || previous.date || previous.time,
  );
  const status = cancelled
    ? 'cancelled'
    : rejection && previous.status === 'proposed'
      ? 'cancelled'
      : confirmation && previous.status === 'proposed'
        ? 'consented'
        : bookingIntent && hasBookingDetails
        ? 'proposed'
        : previous.status;
  return {
    date: parsedDate ?? previous.date,
    time: parsedTime ?? previous.time,
    durationMinutes,
    meetingType,
    status,
  };
}

export function summarizeBookingState(state: ConversationBookingState) {
  if (
    state.status === 'none' &&
    !state.date &&
    !state.time &&
    state.durationMinutes === null &&
    !state.meetingType
  ) return '';
  const details = [
    state.date,
    state.time,
    state.durationMinutes ? `${state.durationMinutes} minutes` : undefined,
    state.meetingType?.replace('_', ' '),
  ].filter(Boolean).join(', ');
  return `Booking ${state.status}${details ? `: ${details}` : ''}.`;
}

export class ConversationMemoryService {
  constructor(
    private readonly repository: ConversationMemoryRepository = new PostgresConversationMemoryRepository(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async prepareTurn(
    ownerUserId: string,
    conversationKey: string,
    message: string,
    timeZone: string,
  ): Promise<ConversationContext> {
    const stored = await this.repository.load(ownerUserId, conversationKey);
    const previousState = stored
      ? bookingStateSchema.parse(stored.bookingState)
      : EMPTY_CONVERSATION_BOOKING_STATE;
    const bookingState = updateBookingState(previousState, message, this.now(), timeZone);
    return {
      history: stored?.history.slice(-HISTORY_LIMIT) ?? [],
      summary: summarizeBookingState(bookingState) || stored?.summary || '',
      bookingState,
    };
  }

  async prepareCustomerTurn(
    ownerUserId: string,
    conversationKey: string,
  ): Promise<CustomerConversationContext> {
    const stored = await this.repository.load(ownerUserId, conversationKey);
    return {
      history: stored?.history.slice(-HISTORY_LIMIT) ?? [],
      summary: stored?.summary ?? '',
    };
  }

  async saveCustomerTurn(input: {
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    assistantReply: string;
  }) {
    const stored = await this.repository.load(input.ownerUserId, input.conversationKey);
    await this.repository.saveTurn({
      ...input,
      bookingState: EMPTY_CONVERSATION_BOOKING_STATE,
      summary: stored?.summary ?? '',
    });
  }

  holdCustomerMessage(input: {
    id: string;
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    reason: string;
    executionId: string;
  }) {
    if (!this.repository.holdCustomerMessage) {
      throw new Error('Held-message persistence is not configured.');
    }
    return this.repository.holdCustomerMessage(input);
  }

  listHeldCustomerMessages(ownerUserId: string) {
    if (!this.repository.listHeldCustomerMessages) {
      throw new Error('Held-message listing is not configured.');
    }
    return this.repository.listHeldCustomerMessages(ownerUserId);
  }

  getHeldCustomerMessage(ownerUserId: string, id: string) {
    if (!this.repository.getHeldCustomerMessage) {
      throw new Error('Held-message lookup is not configured.');
    }
    return this.repository.getHeldCustomerMessage(ownerUserId, id);
  }

  resolveHeldCustomerMessage(ownerUserId: string, id: string) {
    if (!this.repository.resolveHeldCustomerMessage) {
      throw new Error('Held-message resolution is not configured.');
    }
    return this.repository.resolveHeldCustomerMessage(ownerUserId, id);
  }

  claimHeldCustomerMessage(ownerUserId: string, id: string) {
    if (!this.repository.claimHeldCustomerMessage) {
      throw new Error('Held-message retry is not configured.');
    }
    return this.repository.claimHeldCustomerMessage(ownerUserId, id);
  }

  async saveTurn(input: {
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    assistantReply: string;
    bookingState: ConversationBookingState;
  }) {
    const bookingState = bookingStateSchema.parse(
      input.bookingState.status === 'none' &&
        /\b(?:would you like|shall we|shall i|do you want)\b.{0,50}\b(?:schedule|book|arrange)\b/i
          .test(input.assistantReply)
        ? { ...input.bookingState, status: 'proposed' }
        : input.bookingState,
    );
    await this.repository.saveTurn({
      ...input,
      bookingState,
      summary: summarizeBookingState(bookingState),
    });
  }

  clear(ownerUserId: string, conversationKey: string) {
    return this.repository.clear(ownerUserId, conversationKey);
  }
}

export class PostgresConversationMemoryRepository implements ConversationMemoryRepository {
  async load(ownerUserId: string, conversationKey: string) {
    const [conversation] = await db.select({
      id: aiConversations.id,
      summary: aiConversations.summary,
      bookingState: aiConversations.bookingState,
    })
      .from(aiConversations)
      .where(and(
        eq(aiConversations.ownerUserId, ownerUserId),
        eq(aiConversations.conversationKey, conversationKey),
      ))
      .limit(1);
    if (!conversation) return undefined;
    const rows = await db.select({
      role: aiConversationMessages.role,
      content: aiConversationMessages.content,
    })
      .from(aiConversationMessages)
      .where(eq(aiConversationMessages.conversationId, conversation.id))
      .orderBy(desc(aiConversationMessages.id))
      .limit(HISTORY_LIMIT);
    return {
      history: rows.reverse().map(({ role, content }) => ({
        role: role === 'assistant' ? 'assistant' as const : 'user' as const,
        content,
      })),
      summary: conversation.summary,
      bookingState: bookingStateSchema.parse(conversation.bookingState),
    };
  }

  async saveTurn(input: {
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    assistantReply: string;
    bookingState: ConversationBookingState;
    summary: string;
  }) {
    await db.transaction(async (transaction) => {
      const [conversation] = await transaction.insert(aiConversations)
        .values({
          ownerUserId: input.ownerUserId,
          conversationKey: input.conversationKey,
          summary: input.summary,
          bookingState: input.bookingState,
        })
        .onConflictDoUpdate({
          target: [aiConversations.ownerUserId, aiConversations.conversationKey],
          set: {
            summary: input.summary,
            bookingState: input.bookingState,
            updatedAt: new Date(),
          },
        })
        .returning({ id: aiConversations.id });
      if (!conversation) throw new Error('Conversation could not be persisted.');
      await transaction.insert(aiConversationMessages).values([
        {
          conversationId: conversation.id,
          role: 'user',
          content: input.customerMessage,
          sentByAi: false,
        },
        {
          conversationId: conversation.id,
          role: 'assistant',
          content: input.assistantReply,
          sentByAi: true,
        },
      ]);
    });
  }

  async clear(ownerUserId: string, conversationKey: string) {
    await db.delete(aiConversations)
      .where(and(
        eq(aiConversations.ownerUserId, ownerUserId),
        eq(aiConversations.conversationKey, conversationKey),
      ));
  }

  async holdCustomerMessage(input: {
    id: string;
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    reason: string;
    executionId: string;
  }) {
    await db.insert(heldCustomerMessages)
      .values({
        ...input,
        status: 'held_for_human_reply',
      })
      .onConflictDoUpdate({
        target: heldCustomerMessages.id,
        set: {
          reason: input.reason,
          executionId: input.executionId,
          status: 'held_for_human_reply',
          retryCount: sql`${heldCustomerMessages.retryCount} + 1`,
          updatedAt: new Date(),
        },
      });
  }

  listHeldCustomerMessages(ownerUserId: string) {
    return db.select({
      id: heldCustomerMessages.id,
      conversationKey: heldCustomerMessages.conversationKey,
      customerMessage: heldCustomerMessages.customerMessage,
      reason: heldCustomerMessages.reason,
      executionId: heldCustomerMessages.executionId,
      status: heldCustomerMessages.status,
      retryCount: heldCustomerMessages.retryCount,
      createdAt: heldCustomerMessages.createdAt,
    })
      .from(heldCustomerMessages)
      .where(and(
        eq(heldCustomerMessages.ownerUserId, ownerUserId),
        eq(heldCustomerMessages.status, 'held_for_human_reply'),
      ))
      .orderBy(desc(heldCustomerMessages.createdAt))
      .limit(50);
  }

  async getHeldCustomerMessage(ownerUserId: string, id: string) {
    const [message] = await db.select({
      id: heldCustomerMessages.id,
      conversationKey: heldCustomerMessages.conversationKey,
      customerMessage: heldCustomerMessages.customerMessage,
      reason: heldCustomerMessages.reason,
      executionId: heldCustomerMessages.executionId,
      status: heldCustomerMessages.status,
      retryCount: heldCustomerMessages.retryCount,
    })
      .from(heldCustomerMessages)
      .where(and(
        eq(heldCustomerMessages.ownerUserId, ownerUserId),
        eq(heldCustomerMessages.id, id),
        eq(heldCustomerMessages.status, 'held_for_human_reply'),
      ))
      .limit(1);
    return message;
  }

  async resolveHeldCustomerMessage(ownerUserId: string, id: string) {
    await db.update(heldCustomerMessages)
      .set({
        status: 'resolved',
        updatedAt: new Date(),
      })
      .where(and(
        eq(heldCustomerMessages.ownerUserId, ownerUserId),
        eq(heldCustomerMessages.id, id),
        eq(heldCustomerMessages.status, 'held_for_human_reply'),
      ));
  }

  async claimHeldCustomerMessage(ownerUserId: string, id: string) {
    const [claimed] = await db.update(heldCustomerMessages)
      .set({
        status: 'retrying',
        retryCount: sql`${heldCustomerMessages.retryCount} + 1`,
        updatedAt: new Date(),
      })
      .where(and(
        eq(heldCustomerMessages.ownerUserId, ownerUserId),
        eq(heldCustomerMessages.id, id),
        eq(heldCustomerMessages.status, 'held_for_human_reply'),
      ))
      .returning({ id: heldCustomerMessages.id });
    return Boolean(claimed);
  }
}
