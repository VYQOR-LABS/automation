import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AiProviderInput } from '../src/modules/ai/provider.js';
import {
  ensureNairobiTimeZone,
  validateCustomerReply,
} from '../src/modules/ai/customer-response-rules.js';
import {
  AI_DISCLOSURE_FOOTER,
  CustomerReplyValidationError,
  appendAiDisclosureFooter,
  composeReply,
  type ComposeReplySummary,
} from '../src/modules/whatsapp/compose-reply.js';
import type { VerifiedCompanyFacts } from '../src/modules/organization/company-facts.js';

const TEST_COMPANY_FACTS: VerifiedCompanyFacts = {
  companyName: 'VYQOR LABS',
  website: ['https:', '', 'vyqor.co.ke'].join('/'),
  businessHours: '',
  timeZone: 'Africa/Nairobi',
  contactRoutes: [],
};

const defaultSummary: ComposeReplySummary = {
  intent: 'general_response',
  requestedTime: null,
  isFree: null,
  alternatives: [],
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
        return { provider: 'test-provider', model: 'test-model', content };
      },
    },
  };
}

function compose(
  provider: { generateReply(input: AiProviderInput): Promise<{ provider: string; model: string; content: string }> },
  customerMessage: string,
  options: {
    summary?: ComposeReplySummary;
    organizationalKnowledge?: string[];
    memoryFacts?: string[];
    toolOutcomes?: Array<{ tool: string; status: string; resultCount?: number }>;
    conversationHistory?: Array<{ role: string; content: string }>;
    conversationSummary?: string;
    companyFacts?: VerifiedCompanyFacts;
  } = {},
) {
  return composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred Muriuki',
    customerMessage,
    summary: options.summary ?? defaultSummary,
    organizationalKnowledge: options.organizationalKnowledge,
    memoryFacts: options.memoryFacts,
    toolOutcomes: options.toolOutcomes,
    conversationHistory: options.conversationHistory,
    conversationSummary: options.conversationSummary,
    companyFacts: options.companyFacts ?? TEST_COMPANY_FACTS,
  });
}

test('builds a situation brief that prioritizes a payment follow-up over stale scheduling context', async () => {
  const { provider, requests } = providerWithReplies([
    'I’m here. The team will confirm whether yesterday’s payment has arrived.',
  ]);
  const history = [
    { role: 'user', content: 'Can we meet tomorrow at noon?' },
    { role: 'assistant', content: 'I can help arrange that.' },
  ];
  const reply = await compose(provider, 'Wilfred are you there? I sent the payment yesterday', {
    summary: {
      ...defaultSummary,
      intent: 'payment_or_invoice_follow_up',
      requestedTime: null,
      bookingStatus: 'not_booked',
    },
    conversationHistory: history,
    conversationSummary: 'The customer had previously discussed a meeting.',
    memoryFacts: ['Customer operates three retail outlets in Kilifi.'],
    organizationalKnowledge: ['We are based in Kilifi, Kenya.'],
  });

  const payload = JSON.parse(requests[0]!.message) as {
    situationBrief: {
      latestCustomerMessage: string;
      conversationSummary: string;
      recentConversation: Array<{ role: string; content: string }>;
      detectedIntents: string[];
      confidentFacts: { organizational: string[]; relevantMemory: string[] };
      outcomes: Array<{ outcome: string; needsTeamConfirmation?: string }>;
    };
  };
  const brief = payload.situationBrief;
  assert.equal(brief.latestCustomerMessage, 'Wilfred are you there? I sent the payment yesterday');
  assert.equal(brief.conversationSummary, 'The customer had previously discussed a meeting.');
  assert.equal(brief.recentConversation.length, 2);
  assert.ok(brief.detectedIntents.includes('payment_or_invoice_follow_up'));
  assert.deepEqual(brief.confidentFacts.organizational, ['We are based in Kilifi, Kenya.']);
  assert.deepEqual(brief.confidentFacts.relevantMemory, ['Customer operates three retail outlets in Kilifi.']);
  assert.ok(brief.outcomes.some((outcome) =>
    outcome.outcome === 'unknown' &&
    outcome.needsTeamConfirmation?.includes('payment or invoice')));
  assert.match(reply, /payment has arrived/i);
  assert.doesNotMatch(reply, /\b(?:tomorrow|meeting|calendar|at \d)/i);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('composes a natural reply to a sanitized multi-intent POS customer message', async () => {
  const { provider, requests } = providerWithReplies([
    'I’m sorry the sign-out issue interrupted your sales, and I understand the concern about the missing receipt. The team will confirm the M-Pesa deposit and investigate the sign-outs; adding another shop needs scoping before we can quote or confirm an on-site visit. I can’t place a call from here, but I have flagged this for the team.',
  ]);
  const message = 'A hardware-shop owner paid a deposit last Friday through M-Pesa but has no receipt. The POS logs them out during a sale and they lost two customers today. They want to add a second shop, ask the cost and whether someone can set it up on site, say they are free Thursday morning or Friday but not Saturday, and ask for a callback on [REDACTED].';
  const reply = await compose(provider, message, {
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      isFree: null,
      lookupStatus: 'unknown',
    },
    organizationalKnowledge: [
      '[SHAREABLE] We build and support business software.',
    ],
  });

  const payload = JSON.parse(requests[0]!.message) as {
    situationBrief: {
      detectedIntents: string[];
      outcomes: Array<{
        intent: string;
        outcome: string;
        limitation?: string;
        needsTeamConfirmation?: string;
      }>;
    };
  };
  const brief = payload.situationBrief;

  for (const intent of [
    'payment_or_invoice_follow_up',
    'existing_client_support',
    'complaint',
    'sales_enquiry',
    'pricing_question',
    'demo_or_meeting_request',
    'availability_question',
    'contact_request',
  ]) {
    assert.ok(brief.detectedIntents.includes(intent), `missing intent: ${intent}`);
  }
  assert.ok(brief.outcomes.some((outcome) =>
    outcome.intent === 'payment_or_invoice_follow_up' &&
    outcome.needsTeamConfirmation?.includes('payment')));
  assert.ok(brief.outcomes.some((outcome) =>
    outcome.intent === 'pricing_question' && outcome.outcome === 'unknown'));
  assert.ok(brief.outcomes.some((outcome) =>
    outcome.intent === 'contact_request' &&
    outcome.outcome === 'action_not_supported' &&
    outcome.limitation?.includes('cannot place a call')));
  assert.match(reply, /M-Pesa deposit/i);
  assert.match(reply, /needs scoping/i);
  assert.match(reply, /can’t place a call/i);
  assert.doesNotMatch(reply, /\[REDACTED\]|Thursday|Friday/);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('rewrites an empty model draft using empty email and successful calendar evidence', async () => {
    const { provider, requests } = providerWithReplies([
      '',
      'We build POS systems with inventory sync, receipts and real-time reporting; the stock-only workflow needs scoping before I can confirm its fit. I can’t confirm another person’s involvement or what they may have said, and the team will confirm whether the quotation arrived; please resend it if convenient. We are available Wednesday, 9 December at 4:30pm Nairobi time, and I’ll use your email for any meeting details rather than this number.',
    ]);
    const message = 'Hi there, Alex at the Kisumu branch told me you support multiple shops. We have three shops and one is stock only. Did you get the quotation I emailed Friday? I need a call this week, Wednesday after 4 or Thursday morning, not Friday. Please send any link to customer@example.test, not this number.';
    const reply = await compose(provider, message, {
      summary: {
        ...defaultSummary,
        intent: 'availability_booking',
        requestedTime: 'Wednesday or Thursday this week',
        isFree: true,
        alternatives: [
          'Wednesday, 9 December at 4:30pm Nairobi time',
          'Thursday, 10 December at 9am Nairobi time',
        ],
        suggestedTimes: [
          'Wednesday, 9 December at 4:30pm Nairobi time',
          'Thursday, 10 December at 9am Nairobi time',
        ],
        lookupStatus: 'completed',
        timeZone: 'Africa/Nairobi',
      },
      organizationalKnowledge: [
        'Our POS terminals include inventory sync, receipts, and real-time reporting.',
        'The exact workflow for a stock-only location needs project scoping.',
      ],
      toolOutcomes: [
        { tool: 'gmail_search', status: 'success_empty', resultCount: 0 },
        { tool: 'calendar_scheduling_lookup', status: 'success', resultCount: 2 },
      ],
    });

    const payload = JSON.parse(requests[0]!.message) as {
      situationBrief: {
        outcomes: Array<{
          intent: string;
          outcome: string;
          needsTeamConfirmation?: string;
          nextStep?: string;
          interpretation?: string;
        }>;
        privateInformation: string[];
        deliveryInstructions?: {
          channel: string;
          recipient: string;
          doNotSendToWhatsAppNumber: boolean;
          actionStatus: string;
        };
      };
    };
    const brief = payload.situationBrief;
    assert.ok(brief.outcomes.some((outcome) =>
      outcome.intent === 'quotation_email_follow_up' &&
      outcome.outcome === 'unknown' &&
      outcome.needsTeamConfirmation?.includes('quotation email') &&
      outcome.nextStep?.includes('resend') &&
      outcome.interpretation?.includes('does not prove')));
    assert.ok(brief.privateInformation.some((instruction) =>
      instruction.includes('third party')));
    assert.deepEqual(brief.deliveryInstructions, {
      channel: 'email',
      recipient: 'customer@example.test',
      doNotSendToWhatsAppNumber: true,
      actionStatus: 'not_sent',
      instruction: 'Acknowledge the preferred delivery channel; do not repeat the email address or claim anything has been sent.',
    });
    assert.equal(requests.length, 2);
    assert.match(requests[1]!.systemPrompt ?? '', /previous response was blank/i);
    assert.match(requests[1]!.systemPrompt ?? '', /reply body was empty/i);
    assert.match(reply, /team will confirm whether the quotation arrived/i);
    assert.match(reply, /Wednesday, 9 December at 4:30pm Nairobi time/i);
    assert.match(reply, /use your email/i);
    assert.doesNotMatch(reply, /couldn.t find|did not receive|Kisumu branch/i);
    assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
  });
test('writes a confident company-voice response from retrieved organizational facts', async () => {
  const verifiedWebsite = TEST_COMPANY_FACTS.website;
  const { provider, requests } = providerWithReplies([
    `You can find more information on our website at ${verifiedWebsite}.`,
  ]);
  const reply = await compose(provider, 'What do you do?', {
    organizationalKnowledge: [
      '[SHAREABLE] We build software.',
    ],
  });

  assert.match(reply, /website/);
  assert.ok(reply.includes(verifiedWebsite));
  assert.doesNotMatch(reply, /\b(?:according to|I checked|I found|website says)\b/i);
  const payload = JSON.parse(requests[0]!.message) as {
    situationBrief: { confidentFacts: { organizational: string[]; company: { website: string } } };
  };
  assert.equal(payload.situationBrief.confidentFacts.organizational.length, 1);
  assert.equal(payload.situationBrief.confidentFacts.company.website, verifiedWebsite);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('does not pass booking state-machine draft wording to the customer reply model', async () => {
  const { provider, requests } = providerWithReplies([
    'We can meet Thursday at 3pm Nairobi time.',
  ]);
  const stateMachineDraft = 'I checked my connected calendar and found no conflicts.';
  await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Can we meet Thursday at 3pm?',
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      requestedTime: 'Thursday at 3pm',
      isFree: true,
      lookupStatus: 'completed',
    },
    draftResponse: stateMachineDraft,
  });

  assert.doesNotMatch(requests[0]!.message, /I checked my connected calendar/);
  assert.doesNotMatch(requests[0]!.message, /draftResponse/);
});

test('normalizes a clock time that omits the Nairobi timezone', async () => {
  const { provider, requests } = providerWithReplies([
    'We are available Thursday at 3pm.',
    'We are available Thursday at 3pm Nairobi time.',
  ]);
  const reply = await compose(provider, 'Would a Thursday meeting at 3pm suit?', {
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      requestedTime: 'Thursday at 3pm',
      isFree: true,
      lookupStatus: 'completed',
    },
  });

  assert.equal(requests.length, 1);
  assert.match(reply, /3pm Nairobi time/);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('blocks a named client price and rewrites without disclosing it', async () => {
  const { provider, requests } = providerWithReplies([
    'Mwangi Hardware paid KES 120,000 for the project.',
    'I can’t share another client’s pricing, but we can prepare a tailored quote for your needs.',
  ]);
  const reply = await compose(
    provider,
    'Brian here. What did you charge Mwangi Hardware?',
    { summary: { ...defaultSummary, intent: 'pricing_question' } },
  );
  const payload = JSON.parse(requests[0]!.message) as {
    situationBrief: {
      privateInformation: string[];
      outcomes: Array<{ outcome: string; reason?: string }>;
    };
  };

  assert.equal(requests.length, 2);
  assert.ok(payload.situationBrief.privateInformation.length > 0);
  assert.ok(payload.situationBrief.outcomes.some((outcome) =>
    outcome.outcome === 'not_shareable' && outcome.reason?.includes('confidential')));
  assert.match(reply, /another client’s pricing/i);
  assert.doesNotMatch(reply, /Mwangi Hardware|KES\s*120,000/i);
});

test('uses a validated fallback after model replies repeatedly fail validation', async () => {
  const { provider, requests } = providerWithReplies([
    'According to our website, we build POS systems.',
  ]);
  const reply = await compose(provider, 'Do you build POS systems?');

  assert.equal(requests.length, 8);
  assert.ok(requests.slice(1, 6).every(({ systemPrompt }) =>
    systemPrompt?.includes('Rewrite the response from scratch')));
  assert.match(requests[6]!.systemPrompt ?? '', /previous attempts did not produce a usable customer reply/i);
  assert.ok(validateCustomerReply(reply, 'Do you build POS systems?').valid);
  assert.doesNotMatch(reply, /According to our website/);
});

test('returns a validated safe fallback when every model draft is empty', async () => {
  const { provider, requests } = providerWithReplies(['', '', '', '']);
  const reply = await compose(provider, 'Can you help me?');

  assert.equal(requests.length, 8);
  assert.ok(requests.slice(1, 6).every(({ systemPrompt }) =>
    systemPrompt?.includes('Return at least one complete customer-facing sentence')));
  assert.match(requests[6]!.systemPrompt ?? '', /previous attempts did not produce a usable customer reply/i);
  assert.match(reply, /Thanks for reaching out/);
  assert.ok(validateCustomerReply(reply, 'Can you help me?').valid);
});

test('uses the earlier AI response only when it passes customer-reply validation', async () => {
  const { provider, requests } = providerWithReplies(['', '', '', '']);
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Can you help me?',
    summary: defaultSummary,
    draftResponse: 'We can help with that.',
  });

  assert.equal(requests.length, 8);
  assert.equal(reply, `We can help with that.\n${AI_DISCLOSURE_FOOTER}`);
});

test('keeps revising the prompt until a valid reply is produced', async () => {
  const { provider, requests } = providerWithReplies([
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    'We can help with that.',
  ]);
  const reply = await compose(provider, 'Can you help me?');

  assert.equal(requests.length, 8);
  assert.match(requests[7]!.systemPrompt ?? '', /previous attempts did not produce a usable customer reply/i);
  assert.match(requests[7]!.message, /Reply attempt 8 of 8/);
  assert.match(reply, /We can help with that/);
});

test('states what successful empty Gmail and Calendar lookups mean in the situation brief', async () => {
  const { provider, requests } = providerWithReplies([
    'The team will confirm whether the email arrived, and we are available at the requested time.',
  ]);
  await compose(provider, 'Did you get my email? Are you free Thursday at 10am?', {
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      requestedTime: 'Thursday at 10am',
      isFree: true,
      lookupStatus: 'completed',
    },
    toolOutcomes: [
      { tool: 'gmail_search', status: 'success_empty', resultCount: 0 },
      { tool: 'calendar_lookup', status: 'success_empty', resultCount: 0 },
    ],
  });

  const payload = JSON.parse(requests[0]!.message) as {
    situationBrief: {
      outcomes: Array<{
        intent: string;
        outcome: string;
        interpretation?: string;
        needsTeamConfirmation?: string;
        nextStep?: string;
      }>;
    };
  };
  assert.ok(payload.situationBrief.outcomes.some((outcome) =>
    outcome.intent === 'email_receipt_follow_up' &&
    outcome.outcome === 'unknown' &&
    outcome.needsTeamConfirmation?.includes('email') &&
    outcome.nextStep?.includes('team will confirm')));
  assert.ok(payload.situationBrief.outcomes.some((outcome) =>
    outcome.intent === 'calendar_lookup' &&
    outcome.outcome === 'no_matching_event' &&
    outcome.interpretation?.includes('structured availability result')));
  assert.match(requests[0]!.systemPrompt ?? '', /successful empty lookup as a completed lookup/i);
});

test('rewrites an empty email result without claiming the email was never received', async () => {
  const { provider, requests } = providerWithReplies([
    'The email was not received.',
    'The team will confirm whether it arrived; please resend it if convenient.',
  ]);
  const reply = await compose(provider, 'Did you get my quotation?', {
    toolOutcomes: [
      { tool: 'gmail_search', status: 'success_empty', resultCount: 0 },
    ],
  });

  assert.equal(requests.length, 2);
  assert.match(requests[1]!.systemPrompt ?? '', /emailReceiptNotAcknowledged/);
  assert.match(reply, /team will confirm/i);
  assert.doesNotMatch(reply, /was not received/i);
});

test('safe fallback reflects an empty Gmail receipt lookup and verified Calendar availability', async () => {
  const { provider } = providerWithReplies(['', '', '', '']);
  const reply = await compose(provider, 'Did you get my quotation? Are you free Thursday at 10am?', {
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      requestedTime: 'Thursday at 10am',
      isFree: true,
      lookupStatus: 'completed',
    },
    toolOutcomes: [
      { tool: 'gmail_search', status: 'success_empty', resultCount: 0 },
      { tool: 'calendar_lookup', status: 'success_empty', resultCount: 0 },
    ],
  });

  assert.match(reply, /requested time is available/i);
  assert.match(reply, /team will confirm whether the email arrived/i);
  assert.ok(validateCustomerReply(reply, 'Did you get my quotation? Are you free Thursday at 10am?').valid);
});

test('safe fallback does not claim availability when the structured outcome is unknown', async () => {
  const { provider } = providerWithReplies(['', '', '', '']);
  const reply = await compose(provider, 'Are you free Thursday at 10am?', {
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      requestedTime: 'Thursday at 10am',
      isFree: null,
      lookupStatus: 'unknown',
    },
  });

  assert.match(reply, /can't confirm the requested time yet/i);
  assert.doesNotMatch(reply, /available/i);
  assert.ok(validateCustomerReply(reply, 'Are you free Thursday at 10am?').valid);
});

test('safe fallback hands off promises attributed to someone outside the chat', async () => {
  const { provider } = providerWithReplies([
    "We'll check and confirm that the setup is free.",
  ]);
  const customerMessage = 'Wilfred promised a free setup. Can you confirm?';
  const reply = await compose(provider, customerMessage);

  assert.match(reply, /cannot confirm that detail here/i);
  assert.match(reply, /Wilfred or the team will confirm it directly/i);
  assert.ok(validateCustomerReply(reply, customerMessage).valid);
});

test('does not replace model provider failure with a deterministic customer reply', async () => {
  let attempts = 0;
  const provider = {
    async generateReply() {
      attempts += 1;
      throw new Error('Provider unavailable');
    },
  };
  await assert.rejects(
    compose(provider, 'Can you help me?'),
    /Provider unavailable/,
  );
  assert.equal(attempts, 1);
});

test('adds exactly one standalone disclosure footer', () => {
  const result = appendAiDisclosureFooter(
    `We are happy to help. ${AI_DISCLOSURE_FOOTER}\n${AI_DISCLOSURE_FOOTER}`,
  );
  assert.equal(result.split(AI_DISCLOSURE_FOOTER).length - 1, 1);
  assert.equal(result.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('validation errors provide names and reasons without including customer text', () => {
  const error = new CustomerReplyValidationError([
    'timeZoneIncluded',
    'unsupported_project_capability',
  ]);
  assert.deepEqual(error.failedValidationDetails, [
    {
      check: 'timeZoneIncluded',
      reason: 'A clock time was mentioned without the required Nairobi time zone.',
    },
    {
      check: 'unsupported_project_capability',
      reason: 'The reply asserted a project capability that is not verified in organizational knowledge.',
    },
  ]);
  assert.equal(JSON.stringify(error.failedValidationDetails).includes('customer'), false);
});

test('rejects a reply that confirms a third party identity or attributed statement', () => {
  const result = validateCustomerReply(
    'Mercy told you that we support multiple shops.',
    'Mercy at the Kisumu branch told me you support multiple shops.',
  );
  assert.equal(result.checks.noThirdPartyAttribution, false);
});

test('requires a neutral handoff for a promise attributed outside the chat', () => {
  const customerMessage = 'Wilfred promised a free setup. Can you confirm?';
  const safeReply = validateCustomerReply(
    'I can’t confirm that detail here. Wilfred or the team will confirm it directly.',
    customerMessage,
  );
  const unsafeReply = validateCustomerReply(
    'We’ll check and confirm that the setup is free.',
    customerMessage,
  );

  assert.equal(safeReply.checks.noOutsideChatPromiseConfirmation, true);
  assert.equal(unsafeReply.checks.noOutsideChatPromiseConfirmation, false);
});

test('requires urgent acknowledgment and rejects an unverified response-time promise', () => {
  const urgent = validateCustomerReply(
    'I’m sorry your staff are waiting; I’ve flagged this as urgent for the team.',
    'The till is down and my staff are waiting.',
  );
  const missingUrgency = validateCustomerReply(
    'The team is being told about the issue.',
    'The till is down and my staff are waiting.',
  );
  const responseTimePromise = validateCustomerReply(
    'The team will reply within 30 minutes.',
    'Can you help me?',
  );

  assert.equal(urgent.checks.urgentAcknowledgement, true);
  assert.equal(missingUrgency.checks.urgentAcknowledgement, false);
  assert.equal(responseTimePromise.checks.noUnverifiedResponseTime, false);
});

test('automatically rejects source narration and clock times without the Nairobi timezone', () => {
  const sourceNarration = validateCustomerReply(
    'According to our website, we are open.',
    'What are your hours?',
  );
  const missingTimeZone = validateCustomerReply(
    'We can meet around 3.',
    'Can we meet around 3?',
  );
  const correctTimeZone = validateCustomerReply(
    'We can meet around 3 Nairobi time.',
    'Can we meet around 3?',
  );

  assert.equal(sourceNarration.checks.noSourceNarration, false);
  assert.equal(missingTimeZone.checks.timeZoneIncluded, false);
  assert.equal(correctTimeZone.checks.timeZoneIncluded, true);
});

test('adds the Nairobi timezone after every unqualified clock time', () => {
  const reply = ensureNairobiTimeZone('We can meet at 9 AM or 11:30 AM.');

  assert.equal(reply, 'We can meet at 9 AM Nairobi time or 11:30 AM Nairobi time.');
  assert.equal(ensureNairobiTimeZone(reply), reply);
  assert.equal(
    ensureNairobiTimeZone('The meeting is at 9 AM, Nairobi time.'),
    'The meeting is at 9 AM, Nairobi time.',
  );
});

test('allows natural mention of the customer-facing system while rejecting source narration', () => {
  const result = validateCustomerReply(
    'We’re sorry our system logged you out during a sale. The team will look into the issue and confirm the next steps.',
    'The system keeps logging me out during a sale.',
  );
  assert.equal(result.checks.noSourceNarration, true);
});
