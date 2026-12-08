import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AiProviderInput } from '../src/modules/ai/provider.js';
import { composeReply, type ComposeReplySummary } from '../src/modules/whatsapp/compose-reply.js';
import {
  ConversationMemoryService,
  type ConversationMemoryRepository,
} from '../src/modules/conversation/conversation-memory.service.js';
import {
  EMPTY_CONVERSATION_BOOKING_STATE,
  type ConversationBookingState,
  type ConversationContext,
  type ConversationMessage,
} from '../src/modules/conversation/types.js';

class InMemoryConversationRepository implements ConversationMemoryRepository {
  private readonly conversations = new Map<string, {
    history: ConversationMessage[];
    summary: string;
    bookingState: ConversationBookingState;
  }>();

  private key(ownerUserId: string, conversationKey: string) {
    return `${ownerUserId}:${conversationKey}`;
  }

  async load(ownerUserId: string, conversationKey: string) {
    const stored = this.conversations.get(this.key(ownerUserId, conversationKey));
    return stored
      ? {
          ...stored,
          history: [...stored.history],
        }
      : undefined;
  }

  async saveTurn(input: {
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    assistantReply: string;
    bookingState: ConversationBookingState;
    summary: string;
  }) {
    const key = this.key(input.ownerUserId, input.conversationKey);
    const stored = this.conversations.get(key);
    const history = stored?.history ?? [];
    this.conversations.set(key, {
      history: [
        ...history,
        { role: 'user', content: input.customerMessage },
        { role: 'assistant', content: input.assistantReply },
      ],
      summary: input.summary,
      bookingState: input.bookingState,
    });
  }

  async clear(ownerUserId: string, conversationKey: string) {
    this.conversations.delete(this.key(ownerUserId, conversationKey));
  }
}

const now = new Date('2026-12-07T09:00:00.000Z');
const timeZone = 'Africa/Nairobi';

function createMemory() {
  return new ConversationMemoryService(new InMemoryConversationRepository(), () => now);
}

test('same-key follow-up keeps date and duration while changing the proposed time', async () => {
  const memory = createMemory();
  const firstTurn = await memory.prepareTurn(
    'owner-1',
    'test-001',
    'Is Wilfred available tomorrow at noon for 30 minutes?',
    timeZone,
  );
  assert.deepEqual(firstTurn.bookingState, {
    date: '2026-12-08',
    time: '12:00',
    durationMinutes: 30,
    meetingType: null,
    status: 'none',
  });
  await memory.saveTurn({
    ownerUserId: 'owner-1',
    conversationKey: 'test-001',
    customerMessage: 'Is Wilfred available tomorrow at noon for 30 minutes?',
    assistantReply: 'Yes, tomorrow at 12pm works. Shall I book you in?',
    bookingState: firstTurn.bookingState,
  });

  const followUp = await memory.prepareTurn(
    'owner-1',
    'test-001',
    'Can we do 14:30 instead?',
    timeZone,
  );
  assert.deepEqual(followUp.bookingState, {
    date: '2026-12-08',
    time: '14:30',
    durationMinutes: 30,
    meetingType: null,
    status: 'proposed',
  });
  assert.deepEqual(followUp.history, [
    { role: 'user', content: 'Is Wilfred available tomorrow at noon for 30 minutes?' },
    { role: 'assistant', content: 'Yes, tomorrow at 12pm works. Shall I book you in?' },
  ]);
  assert.match(followUp.summary, /2026-12-08, 14:30, 30 minutes/);

  const requests: AiProviderInput[] = [];
  const summary: ComposeReplySummary = {
    intent: 'calendar_scheduling',
    requestedTime: 'tomorrow at 2:30pm',
    isFree: true,
    alternatives: [],
    bookingStatus: followUp.bookingState.status,
  };
  await composeReply({
    provider: {
      async generateReply(input) {
        requests.push(input);
        return {
          provider: 'test',
          model: 'test',
          content: "We're available tomorrow at 2:30pm Nairobi time. Would you like us to schedule?",
        };
      },
    },
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Can we do 14:30 instead?',
    summary,
    conversationHistory: followUp.history,
    conversationSummary: followUp.summary,
    bookingState: followUp.bookingState,
  });
  assert.equal(requests[0]?.conversationHistory?.[0]?.content, 'Is Wilfred available tomorrow at noon for 30 minutes?');
  assert.equal(requests[0]?.conversationHistory?.[1]?.role, 'assistant');
  assert.deepEqual(requests[0]?.bookingState, followUp.bookingState);
  assert.equal(requests[0]?.conversationSummary, followUp.summary);
});

test('booking state uses the resolved date for a weekday named in next week', async () => {
  const monday = new ConversationMemoryService(
    new InMemoryConversationRepository(),
    () => new Date('2026-12-07T06:00:00.000Z'),
  );
  const wednesday = new ConversationMemoryService(
    new InMemoryConversationRepository(),
    () => new Date('2026-12-09T06:00:00.000Z'),
  );

  const mondayState = await monday.prepareTurn(
    'owner-1',
    'monday-weekday',
    'Any slot next week Tuesday?',
    timeZone,
  );
  const wednesdayState = await wednesday.prepareTurn(
    'owner-1',
    'wednesday-weekday',
    'Any slot next week Tuesday?',
    timeZone,
  );

  assert.equal(mondayState.bookingState.date, '2026-12-15');
  assert.equal(wednesdayState.bookingState.date, '2026-12-15');
});

test('different conversation keys start with independent empty history and booking state', async () => {
  const memory = createMemory();
  const first = await memory.prepareTurn('owner-1', 'test-001', 'Book 30 minutes tomorrow at noon.', timeZone);
  await memory.saveTurn({
    ownerUserId: 'owner-1',
    conversationKey: 'test-001',
    customerMessage: 'Book 30 minutes tomorrow at noon.',
    assistantReply: 'I can do tomorrow at noon.',
    bookingState: first.bookingState,
  });

  const otherKey = await memory.prepareTurn('owner-1', 'test-002', 'Can we do 14:30 instead?', timeZone);
  assert.deepEqual(otherKey.history, []);
  assert.deepEqual(otherKey.bookingState, {
    ...EMPTY_CONVERSATION_BOOKING_STATE,
    time: '14:30',
    status: 'none',
  });
  assert.match(otherKey.summary, /14:30/);
});

test('clearing a conversation key removes its history and resets its booking state', async () => {
  const memory = createMemory();
  const turn = await memory.prepareTurn('owner-1', 'test-001', 'Book tomorrow at noon.', timeZone);
  await memory.saveTurn({
    ownerUserId: 'owner-1',
    conversationKey: 'test-001',
    customerMessage: 'Book tomorrow at noon.',
    assistantReply: 'Tomorrow at noon works.',
    bookingState: turn.bookingState,
  });

  await memory.clear('owner-1', 'test-001');
  const reset = await memory.prepareTurn('owner-1', 'test-001', 'Can we talk?', timeZone);
  assert.deepEqual(reset.history, []);
  assert.deepEqual(reset.bookingState, EMPTY_CONVERSATION_BOOKING_STATE);
  assert.equal(reset.summary, '');
});

test('long histories are bounded to the last 20 messages with booking details summarized', async () => {
  const repository = new InMemoryConversationRepository();
  const memory = new ConversationMemoryService(repository, () => now);
  let context: ConversationContext = await memory.prepareTurn(
    'owner-1',
    'test-long',
    'Book 30 minutes tomorrow at noon online.',
    timeZone,
  );
  for (let turn = 0; turn < 12; turn += 1) {
    await memory.saveTurn({
      ownerUserId: 'owner-1',
      conversationKey: 'test-long',
      customerMessage: `Customer message ${turn}`,
      assistantReply: `Assistant reply ${turn}`,
      bookingState: context.bookingState,
    });
    context = await memory.prepareTurn('owner-1', 'test-long', `Customer message ${turn + 1}`, timeZone);
  }
  assert.equal(context.history.length, 20);
  assert.equal(context.history[0]?.content, 'Customer message 2');
  assert.match(context.summary, /online/);
});

test('availability is not treated as booking consent, and yes only consents to continue scheduling', async () => {
  const memory = createMemory();
  const proposal = await memory.prepareTurn(
    'owner-1',
    'test-001',
    'Is Wilfred available tomorrow at noon for 30 minutes?',
    timeZone,
  );
  assert.equal(proposal.bookingState.status, 'none');
  await memory.saveTurn({
    ownerUserId: 'owner-1',
    conversationKey: 'test-001',
    customerMessage: 'Is Wilfred available tomorrow at noon for 30 minutes?',
    assistantReply: 'We are available tomorrow at 12pm. Would you like us to schedule a meeting?',
    bookingState: proposal.bookingState,
  });

  test('a payment follow-up does not replace a pending meeting date with yesterday', async () => {
    const memory = createMemory();
    await memory.saveTurn({
      ownerUserId: 'owner-1',
      conversationKey: 'payment-follow-up',
      customerMessage: 'Can we meet tomorrow at 10?',
      assistantReply: 'Tomorrow at 10am works. Shall I book it?',
      bookingState: {
        date: '2026-12-08',
        time: '10:00',
        durationMinutes: 30,
        meetingType: null,
        status: 'proposed',
      },
    });

    const payment = await memory.prepareTurn(
      'owner-1',
      'payment-follow-up',
      'Wilfred are you there? I sent the payment yesterday',
      timeZone,
    );

    assert.deepEqual(payment.bookingState, {
      date: '2026-12-08',
      time: '10:00',
      durationMinutes: 30,
      meetingType: null,
      status: 'proposed',
    });
  });
  const confirmation = await memory.prepareTurn(
    'owner-1',
    'test-001',
    'Yes please, make it online.',
    timeZone,
  );
  assert.deepEqual(confirmation.bookingState, {
    date: '2026-12-08',
    time: '12:00',
    durationMinutes: 30,
    meetingType: 'online',
    status: 'consented',
  });
});
