import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AiProviderInput } from '../src/modules/ai/provider.js';
import {
  AI_DISCLOSURE_FOOTER,
  COMPOSE_REPLY_EXAMPLES,
  appendAiDisclosureFooter,
  composeReply,
  type ComposeReplySummary,
} from '../src/modules/whatsapp/compose-reply.js';

const summary: ComposeReplySummary = {
  intent: 'calendar_scheduling',
  requestedTime: 'tomorrow at noon',
  isFree: true,
  alternatives: ['tomorrow at 12:30pm', 'tomorrow at 1pm', 'tomorrow at 2pm'],
  bookingStatus: 'not_booked',
};

function providerWithReplies(replies: string[], requests: AiProviderInput[] = []) {
  let index = 0;
  return {
    requests,
    provider: {
      async generateReply(input: AiProviderInput) {
        requests.push(input);
        const content = replies[Math.min(index, replies.length - 1)] ?? '';
        index += 1;
        return { provider: 'test', model: 'test', content };
      },
    },
  };
}

test('composeReply keeps all prompt examples customer-friendly and adds the AI disclosure', async () => {
  const bannedWords = /\b(?:calendar|UTC|recorded|conflicts?|records|tools|systems)\b/i;
  for (const example of COMPOSE_REPLY_EXAMPLES) {
    const { provider } = providerWithReplies([example.reply]);
    const reply = await composeReply({
      provider,
      userId: 'owner-1',
      ownerName: 'Wilfred Muriuki',
      customerMessage: example.customer,
      summary,
    });
    const message = reply.replace(`\n${AI_DISCLOSURE_FOOTER}`, '');

    assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
    assert.equal((message.match(/\n/g) ?? []).length, 0);
    assert.equal(bannedWords.test(message), false, example.customer);
  }
});

test('composeReply sends only the customer text and bounded structured summary to the final prompt', async () => {
  const { provider, requests } = providerWithReplies(['Yes, tomorrow at 12pm works. Shall I book it?']);
  await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Can I book tomorrow at noon?',
    summary,
  });

  assert.equal(requests[0]?.temperature, 0.7);
  assert.equal(requests[0]?.maxTokens, 120);
  const payload = JSON.parse(requests[0]!.message) as {
    customerMessage: string;
    structuredSummary: ComposeReplySummary;
  };
  assert.equal(payload.customerMessage, 'Can I book tomorrow at noon?');
  assert.deepEqual(payload.structuredSummary.alternatives, summary.alternatives.slice(0, 2));
  assert.equal('toolResults' in payload, false);
  assert.match(requests[0]!.systemPrompt ?? '', /You are Vico AI, the virtual assistant for MR VYQOR LAB and Wilfred/);
  assert.match(requests[0]!.systemPrompt ?? '', /Customer: "Habari/);
});

test('composeReply uses the model to confirm an already-created booking', async () => {
  const { provider, requests } = providerWithReplies([
    'Would you like me to book it?',
  ]);
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred Muriuki',
    customerMessage: 'If you are free tomorrow at noon, schedule the session.',
    summary: { ...summary, bookingStatus: 'booked' },
  });

  assert.equal(requests.length, 2);
  assert.match(reply, /session is booked for tomorrow at noon/i);
  assert.match(reply, /team will reach out soon to confirm the final details/i);
  assert.doesNotMatch(reply, /would you like|shall i book/i);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('composeReply regenerates once when generated text breaks the customer-facing rules', async () => {
  const { provider, requests } = providerWithReplies([
    'I checked your calendar and recorded conflicts.',
    'Sure, tomorrow at 9am works. Shall I book it?',
  ]);
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Can we meet tomorrow morning?',
    summary,
  });

  assert.equal(requests.length, 2);
  assert.match(requests[1]!.systemPrompt ?? '', /Reminder: Follow every rule above/);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
  assert.doesNotMatch(reply, /\bcalendar\b/i);
});

test('composeReply retries provider failures and returns a safe fallback after exhaustion', async () => {
  let attempts = 0;
  const reply = await composeReply({
    provider: {
      async generateReply() {
        attempts += 1;
        throw new Error('Provider unavailable');
      },
    },
    userId: 'owner-1',
    ownerName: 'Wilfred Muriuki',
    customerMessage: 'Can I book tomorrow at noon?',
    summary: { ...summary, isFree: null },
  });

  assert.equal(attempts, 3);
  assert.match(reply, /I'll ask the team shortly and they will get back to you/);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
  assert.doesNotMatch(reply, /\b(?:calendar|UTC|conflict|records)\b/i);
});

test('composeReply distinguishes owner-specific and team-wide uncertainty', async () => {
  const ownerResult = await composeReply({
    provider: { async generateReply() { throw new Error('Provider unavailable'); } },
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Can Wilfred confirm tomorrow’s opening time?',
    summary: { ...summary, isFree: null },
  });
  assert.match(ownerResult, /Wilfred will get back to you shortly/);

  const teamResult = await composeReply({
    provider: { async generateReply() { throw new Error('Provider unavailable'); } },
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'What time does the organization open tomorrow?',
    summary: { ...summary, isFree: null },
  });
  assert.match(teamResult, /I'll ask the team shortly and they will get back to you/);
});

test('composeReply answers availability and asks whether the customer wants to schedule', async () => {
  const { provider, requests } = providerWithReplies(['I will check and get back to you.']);
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Any slot next week Tuesday?',
    summary: { ...summary, intent: 'calendar_availability', requestedTime: 'next Tuesday', isFree: true, alternatives: [], lookupStatus: 'completed' },
  });
  assert.match(reply, /We are available next Tuesday/i);
  assert.match(reply, /would you like us to schedule/i);
  assert.doesNotMatch(reply, /team will reach out/i);
  assert.equal(requests.length, 2);
});

test('composeReply uses the model to answer when the calendar is occupied', async () => {
  const requests: AiProviderInput[] = [];
  const provider = {
    async generateReply(input: AiProviderInput) {
      requests.push(input);
      return { provider: 'test', model: 'test', content: 'I will ask the team.' };
    },
  };
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Is tomorrow at noon available?',
    summary: {
      ...summary,
      intent: 'calendar_availability',
      requestedTime: 'tomorrow at noon',
      isFree: false,
      alternatives: [],
      lookupStatus: 'completed',
    },
  });

  assert.match(reply, /We are not available tomorrow at noon/i);
  assert.match(reply, /would you like us to check another time/i);
  assert.equal(requests.length, 2);
});

test('composeReply uses resolved date and two suggested times for a free slot', async () => {
  const reply = await composeReply({
    provider: { async generateReply() { throw new Error('Provider unavailable'); } },
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Any slot next week Tuesday?',
    summary: {
      ...summary,
      intent: 'calendar_availability',
      resolvedDate: '2026-12-15',
      requestedTime: 'Tuesday 15 December',
      isFree: true,
      alternatives: ['Tuesday 15 December at 9am', 'Tuesday 15 December at 9:30am'],
      suggestedTimes: ['Tuesday 15 December at 9am', 'Tuesday 15 December at 9:30am'],
      eventCount: 0,
      lookupStatus: 'completed',
    },
  });

  assert.match(reply, /available Tuesday,? 15 December/i);
  assert.match(reply, /9am or 9:30am/i);
  assert.match(reply, /would you like us to schedule one/i);
  assert.doesNotMatch(reply, /calendar|UTC|looked|searched|found/i);
});

test('composeReply uses the model before falling back for an unknown availability lookup', async () => {
  let requests = 0;
  const reply = await composeReply({
    provider: {
      async generateReply() {
        requests += 1;
        throw new Error('Provider unavailable');
      },
    },
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Can we meet next week Tuesday?',
    summary: {
      ...summary,
      intent: 'calendar_availability',
      resolvedDate: '2026-12-15',
      requestedTime: 'Tuesday 15 December',
      isFree: null,
      alternatives: [],
      lookupStatus: 'unknown',
    },
  });

  assert.match(reply, /I'll confirm Tuesday 15 December with the team and get back to you/i);
  assert.equal(requests, 3);
});

test('composeReply follows booking state to request the missing duration and confirm before booking', async () => {
  const durationReply = await composeReply({
    provider: providerWithReplies(['We are available tomorrow at noon. Would you like us to schedule?']).provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Yes',
    summary: {
      ...summary,
      intent: 'calendar_scheduling',
      bookingStatus: 'collecting_information',
      requestedTime: 'tomorrow at noon',
      isFree: true,
      awaitingFields: ['duration_minutes'],
    },
  });
  assert.match(durationReply, /how long should the session be/i);

  const confirmationReply = await composeReply({
    provider: providerWithReplies(['We are available tomorrow. Would you like us to schedule?']).provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: '30 minutes',
    summary: {
      ...summary,
      intent: 'calendar_scheduling',
      bookingStatus: 'awaiting_confirmation',
      requestedTime: 'tomorrow at noon',
      durationMinutes: 30,
      isFree: true,
    },
  });
  assert.match(confirmationReply, /should i book a 30-minute meeting for tomorrow at noon/i);
});

test('composeReply treats consent to schedule as unbooked and requests missing duration', async () => {
  const reply = await composeReply({
    provider: providerWithReplies(['Your session is booked for tomorrow.']).provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Yes',
    summary: {
      ...summary,
      intent: 'calendar_scheduling',
      bookingStatus: 'consented',
      requestedTime: 'tomorrow at noon',
      durationMinutes: undefined,
      isFree: null,
    },
  });

  assert.match(reply, /how long should the session be/i);
  assert.doesNotMatch(reply, /\bbooked\b/i);
});

test('composeReply offers nearest alternatives when a specific noon request is busy', async () => {
  const reply = await composeReply({
    provider: { async generateReply() { throw new Error('Provider unavailable'); } },
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Tuesday at noon?',
    summary: {
      ...summary,
      intent: 'calendar_availability',
      resolvedDate: '2026-12-15',
      requestedTime: 'Tuesday 15 December at 12pm',
      isFree: false,
      alternatives: ['Tuesday 15 December at 10:30am', 'Tuesday 15 December at 1:30pm'],
      suggestedTimes: ['Tuesday 15 December at 10:30am', 'Tuesday 15 December at 1:30pm'],
      lookupStatus: 'completed',
    },
  });

  assert.match(reply, /not available/i);
  assert.match(reply, /10:30am or 1:30pm/i);
  assert.doesNotMatch(reply, /calendar|UTC|looked|searched|found/i);
});

test('composeReply identifies Vico AI as the VYQOR LABS team digital assistant', async () => {
  const { provider } = providerWithReplies(['I am the VYQOR LABS team digital assistant powered by Vico AI.']);
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Who are you?',
    summary: { ...summary, isFree: null },
  });
  assert.match(reply, /VYQOR LABS team digital assistant powered by Vico AI/);
});

test('composeReply replaces provider placeholder text with availability fallback', async () => {
  const { provider, requests } = providerWithReplies([
    'I could not generate a response right now.',
    'I could not generate a response right now.',
  ]);

  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred Muriuki',
    customerMessage: 'Is Wilfred free tomorrow at noon?',
    summary: { ...summary, lookupStatus: 'completed' },
  });

  assert.equal(requests.length, 2);
  assert.doesNotMatch(reply, /I could not generate a response right now/i);
  assert.match(reply, /We are available tomorrow at noon/i);
  assert.match(reply, /openings at 12:30pm or 1pm/i);
  assert.match(reply, /would you like us to schedule one/i);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('composeReply marks fallback only when deterministic fallback text is sent', async () => {
  let successfulFallbackUsed = false;
  await composeReply({
    provider: providerWithReplies([
      "We are available tomorrow at noon; we don't have any scheduled activity then, with openings at 12:30pm or 1pm. Would you like us to schedule one of those times?",
    ]).provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Are you free tomorrow?',
    summary: {
      ...summary,
      intent: 'calendar_availability',
      requestedTime: 'tomorrow',
      isFree: true,
      alternatives: [],
      suggestedTimes: [],
      lookupStatus: 'completed',
    },
    onFallbackUsed: () => {
      successfulFallbackUsed = true;
    },
  });
  assert.equal(successfulFallbackUsed, false);

  let failedFallbackUsed = false;
  await composeReply({
    provider: { async generateReply() { throw new Error('Provider unavailable'); } },
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Are you free tomorrow?',
    summary: {
      ...summary,
      intent: 'calendar_availability',
      requestedTime: 'tomorrow',
      isFree: true,
      alternatives: [],
      suggestedTimes: [],
      lookupStatus: 'completed',
    },
    onFallbackUsed: () => {
      failedFallbackUsed = true;
    },
  });
  assert.equal(failedFallbackUsed, true);
});

test('appendAiDisclosureFooter is idempotent and keeps the footer on its own line', () => {
  assert.equal(
    appendAiDisclosureFooter(`Hello!\n${AI_DISCLOSURE_FOOTER}`),
    `Hello!\n${AI_DISCLOSURE_FOOTER}`,
  );
});
