import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AiProviderInput } from '../src/modules/ai/provider.js';
import {
  createCustomerSituationBrief,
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
import type { RejectedBusinessClaim } from '../src/modules/organization/business-claim-grounding.js';
import type { VerifiedCompanyFacts } from '../src/modules/organization/company-facts.js';
import { holdModelFailureForHuman } from '../src/app/routes/model-failure.js';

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
    conversationHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
    conversationSummary?: string;
    companyFacts?: VerifiedCompanyFacts;
    onClaimRejection?: (claims: RejectedBusinessClaim[]) => Promise<void> | void;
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
    onClaimRejection: options.onClaimRejection,
  });
}

test('unsupported high-stakes business claims are logged and rewritten as unknowns', async () => {
  const { provider, requests } = providerWithReplies([
    'Our POS records every price change with a timestamp and user ID, printed sales cannot be removed, our contract has no early-exit penalties, several customers switched to us, and your vendor cannot enforce its contract.',
    'We cannot confirm the audit controls, whether printed sales can be deleted, contract penalties, customer-switching history, or any position on your vendor’s legal action; the team can clarify each point directly. I cannot comment on that legal dispute.',
  ]);
  const rejected: RejectedBusinessClaim[][] = [];
  const reply = await compose(provider, [
    'Does the POS keep an audit log of price changes with users and timestamps?',
    'Can printed sales be deleted?',
    'What are the contract penalties?',
    'Have customers switched from another provider?',
    'Our current vendor is threatening legal action.',
  ].join(' '), {
    summary: { ...defaultSummary, intent: 'organizational_enquiry' },
    organizationalKnowledge: [
      '[KNOWLEDGE GAP] No approved Shareable fact answers the specific question.',
    ],
    onClaimRejection: (claims) => { rejected.push(claims); },
  });

  assert.equal(requests.length, 2);
    assert.equal(rejected.length, 1);
    assert.match(requests[1]!.systemPrompt ?? '', /Fix exactly these issues/);
  assert.deepEqual(
    [...new Set(rejected[0]!.map(({ topic }) => topic))].sort(),
    [
      'client_switching_history',
      'contract_penalties_or_exit_terms',
      'price_change_audit_logging',
      'printed_sale_deletion_control',
      'third_party_vendor_legal_dispute',
    ],
  );
  assert.match(requests[1]!.systemPrompt ?? '', /Unsupported business claims/);
  assert.doesNotMatch(reply, /records every price change|cannot be removed|no early-exit penalties|customers switched/i);
  assert.match(reply, /cannot confirm/i);
});

test('high-stakes feature claims need exact supporting details and reject stronger wording', async () => {
  const { provider, requests } = providerWithReplies([
    'Our audit log records every price change with timestamps and user IDs.',
    'Our audit log records price changes with timestamps. We cannot confirm whether it also shows who made each change; the team can clarify that audit detail directly.',
  ]);
  const rejected: RejectedBusinessClaim[][] = [];
  const reply = await compose(provider, 'Does your audit log record price changes and who made them?', {
    summary: { ...defaultSummary, intent: 'organizational_enquiry' },
    organizationalKnowledge: [
      '[SHAREABLE | Audit Logging] The audit log records price changes with timestamps.',
    ],
    onClaimRejection: (claims) => { rejected.push(claims); },
  });

  assert.equal(requests.length, 2);
  assert.equal(rejected[0]?.[0]?.topic, 'price_change_audit_logging');
    assert.match(requests[1]!.systemPrompt ?? '', /Keep answering every point/);
  assert.doesNotMatch(reply, /every price change|user IDs/i);
  assert.match(reply, /records price changes with timestamps/i);
});

test('a faithful supported high-stakes statement is not needlessly rewritten', async () => {
  const { provider, requests } = providerWithReplies([
    'Our audit log records price changes with timestamps. Printed sales cannot be deleted.',
  ]);
  const reply = await compose(provider, 'Does your audit log record price changes? Can printed sales be deleted?', {
    summary: { ...defaultSummary, intent: 'organizational_enquiry' },
    organizationalKnowledge: [
      '[SHAREABLE | Audit Logging] The audit log records price changes with timestamps.',
      '[SHAREABLE | Sales Controls] Printed sales cannot be deleted.',
    ],
  });

  assert.equal(requests.length, 1);
  assert.match(reply, /records price changes with timestamps/i);
  assert.match(reply, /printed sales cannot be deleted/i);
});

test('unsupported general product claims are also rejected without approved Shareable facts', async () => {
  const { provider, requests } = providerWithReplies([
    'Our POS keeps processing sales offline and syncs them after reconnection.',
    'We cannot confirm whether the POS can process sales offline or sync them after reconnection without an approved product fact, so the team can clarify both offline processing and synchronization for your setup.',
  ]);
  const rejected: RejectedBusinessClaim[][] = [];
  const reply = await compose(provider, 'Does your POS work offline?', {
    summary: { ...defaultSummary, intent: 'organizational_enquiry' },
    organizationalKnowledge: [
      '[KNOWLEDGE GAP] No approved Shareable fact answers the specific question.',
    ],
    onClaimRejection: (claims) => { rejected.push(claims); },
  });

  assert.equal(requests.length, 2);
  assert.equal(rejected[0]?.[0]?.topic, 'unmatched_business_claim');
  assert.doesNotMatch(reply, /keeps processing sales offline|syncs them after reconnection/i);
  assert.match(reply, /cannot confirm/i);
});

test('builds a situation brief that prioritizes a payment follow-up over stale scheduling context', async () => {
  const { provider, requests } = providerWithReplies([
    'I’m here, Wilfred. The team will confirm whether the payment arrived.',
  ]);
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [
    { role: 'user', content: 'Can we meet tomorrow at noon?' },
    { role: 'assistant', content: 'I can help arrange that.' },
  ];
  const reply = await compose(provider, 'Wilfred are you there? I sent the payment', {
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
  assert.equal(brief.latestCustomerMessage, 'Wilfred are you there? I sent the payment');
  assert.equal(brief.conversationSummary, 'The customer had previously discussed a meeting.');
  assert.equal(brief.recentConversation.length, 2);
  assert.ok(brief.detectedIntents.includes('payment_or_invoice_follow_up'));
  assert.deepEqual(brief.confidentFacts.organizational, ['We are based in Kilifi, Kenya.']);
  assert.deepEqual(brief.confidentFacts.relevantMemory, ['Customer operates three retail outlets in Kilifi.']);
  assert.ok(brief.outcomes.some((outcome) =>
    outcome.outcome === 'unknown' &&
    outcome.needsTeamConfirmation?.includes('payment or invoice')));
  assert.match(reply, /payment arrived/i);
  assert.doesNotMatch(reply, /\b(?:tomorrow|meeting|calendar|at \d)/i);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('composes a natural reply to a sanitized multi-intent POS customer message', async () => {
  const { provider, requests } = providerWithReplies([
    'I’m sorry the sign-out issue interrupted your sales, and I understand the concern about the missing receipt. The team will confirm the M-Pesa deposit and investigate the sign-outs; we cannot confirm the cost or setup for another shop until it is scoped. We cannot confirm the proposed call times next week, and I cannot place a call here; please use the team route for the callback request.',
  ]);
  const message = 'A hardware-shop owner paid a deposit last Friday through M-Pesa but has no receipt. The POS logs them out during a sale and they lost two customers today. They want to add a second shop, ask the cost and whether someone can set it up on site, say they are free next Thursday morning or Friday but not Saturday, and ask for a callback on [REDACTED].';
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
  assert.match(reply, /until it is scoped/i);
  assert.match(reply, /cannot place a call/i);
  assert.doesNotMatch(reply, /\[REDACTED\]|Thursday|Friday/);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('rewrites an empty model draft using empty email and successful calendar evidence', async () => {
    const { provider, requests } = providerWithReplies([
      '',
      'We build POS systems with inventory sync, receipts and real-time reporting. I can’t confirm whether the system suits multiple shops or the stock-only workflow; both need scoping. I can’t confirm another person’s involvement or what they may have said, and the team will confirm whether the quotation arrived; please resend it if convenient. We are available Wednesday, 16 December 2026 at 4:30pm Nairobi time or Thursday, 17 December 2026 at 9am Nairobi time, and I’ll use your email for any meeting details rather than this number.',
    ]);
    const message = 'Hi there, Alex at the Kisumu branch told me you support multiple shops. We have three shops and one is stock only. Did you get the quotation email? I need a call on 2026-12-16 after 4 or 2026-12-17 morning. Please send any link to customer@example.test, not this number.';
    const reply = await compose(provider, message, {
      summary: {
        ...defaultSummary,
        intent: 'availability_booking',
        requestedTime: 'Wednesday or Thursday next week',
        isFree: true,
        alternatives: [
          'Wednesday, 16 December 2026 at 4:30pm Nairobi time',
          'Thursday, 17 December 2026 at 9am Nairobi time',
        ],
        suggestedTimes: [
          'Wednesday, 16 December 2026 at 4:30pm Nairobi time',
          'Thursday, 17 December 2026 at 9am Nairobi time',
        ],
        lookupStatus: 'completed',
        timeZone: 'Africa/Nairobi',
      },
      organizationalKnowledge: [
        '[SHAREABLE] Our POS terminals include inventory sync, receipts, and real-time reporting.',
        '[NEEDS TEAM] The exact workflow for a stock-only location needs project scoping.',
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
    assert.match(requests[1]!.systemPrompt ?? '', /Fix exactly these issues/);
    assert.match(requests[1]!.systemPrompt ?? '', /Keep answering every point/);
    assert.match(requests[1]!.systemPrompt ?? '', /reply body was empty/i);
    assert.match(reply, /team will confirm whether the quotation arrived/i);
    assert.match(reply, /Wednesday, 16 December 2026 at 4:30pm Nairobi time/i);
    assert.match(reply, /Thursday, 17 December 2026 at 9am Nairobi time/i);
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
    'We can meet Thursday, 17 December 2026 at 3pm Nairobi time for the requested discussion.',
  ]);
  const stateMachineDraft = 'I checked my connected calendar and found no conflicts.';
  await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'Can we meet on 2026-12-17 at 3pm?',
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      requestedTime: '3pm',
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
    'We are available Thursday, 17 December 2026 at 3pm Nairobi time for the requested meeting.',
  ]);
  const reply = await compose(provider, 'Would a meeting on 2026-12-17 at 3pm suit?', {
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      requestedTime: '3pm',
      isFree: true,
      lookupStatus: 'completed',
    },
  });

  assert.equal(requests.length, 2);
  assert.match(reply, /Thursday, 17 December 2026 at 3pm Nairobi time/);
  assert.equal(reply.split('\n').at(-1), AI_DISCLOSURE_FOOTER);
});

test('does not send a repeated generic draft across varied customer requests', async () => {
  const topics = [
    'inventory', 'delivery', 'payments', 'onboarding', 'support',
    'integration', 'reporting', 'training', 'invoices', 'availability',
  ];
  const prefixes = [
    'Can you advise me about',
    'Could you explain the options for',
    'Please tell me what happens with',
    'I would like details about',
    'What can you confirm about',
  ];
  const customerMessages = prefixes.flatMap((prefix) =>
    topics.map((topic) => `${prefix} ${topic}?`));
  const sentReplies: Array<{ customerMessage: string; reply: string }> = [];

  for (const customerMessage of customerMessages) {
    const { provider } = providerWithReplies(['We are ready to help.']);
    try {
      sentReplies.push({ customerMessage, reply: await compose(provider, customerMessage) });
    } catch (error) {
      assert.ok(error instanceof CustomerReplyValidationError);
    }
  }

  const sentenceCustomers = new Map<string, Set<string>>();
  for (const { customerMessage, reply } of sentReplies) {
    for (const sentence of reply.split(/(?<=[.!?])\s+/)) {
      const normalized = sentence.toLowerCase().replace(/\s+/g, ' ').trim();
      const customers = sentenceCustomers.get(normalized) ?? new Set<string>();
      customers.add(customerMessage);
      sentenceCustomers.set(normalized, customers);
    }
  }
  assert.ok([...sentenceCustomers.values()].every((customers) => customers.size < 2));
  assert.equal(sentReplies.length, 0);
});

test('blocks a named client price and rewrites without disclosing it', async () => {
  const { provider, requests } = providerWithReplies([
    'Mwangi Hardware paid KES 120,000 for the project.',
    'I can’t share another client’s pricing, but the team can explain how to prepare a quote for your hardware project.',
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

test('holds repeated validation failures with the best draft attached', async () => {
  const { provider, requests } = providerWithReplies([
    'According to our website, we build POS systems.',
  ]);
  await assert.rejects(
    compose(provider, 'Do you build POS systems?'),
    (error: unknown) => {
      assert.ok(error instanceof CustomerReplyValidationError);
      assert.equal(error.bestDraft, 'According to our website, we build POS systems.');
      assert.equal(error.drafts.length, 8);
      assert.ok(error.drafts.every(({ failedChecks }) => failedChecks.length > 0));
      return true;
    },
  );

  assert.equal(requests.length, 8);
  assert.ok(requests.slice(1).every(({ systemPrompt }) =>
    systemPrompt?.includes('Keep answering every point')));
});

test('holds when every model draft is empty instead of sending a fallback', async () => {
  const { provider, requests } = providerWithReplies(['', '', '', '']);
  await assert.rejects(
    compose(provider, 'Can you help me?'),
    (error: unknown) => {
      assert.ok(error instanceof CustomerReplyValidationError);
      assert.equal(error.bestDraft, '');
      assert.equal(error.drafts.length, 8);
      return true;
    },
  );
  assert.equal(requests.length, 8);
  assert.ok(requests.slice(1).every(({ systemPrompt }) =>
    systemPrompt?.includes('Keep answering every point')));
});

test('persists exhausted rewrite attempts for human review with the best draft', async () => {
  const error = new CustomerReplyValidationError(
    ['pointCoverage'],
    'A draft that needs a human review.',
    [{ content: 'A draft that needs a human review.', failedChecks: ['pointCoverage'] }],
  );
  error.executionId = 'execution-1';
  let held: Record<string, unknown> | undefined;

  const handled = await holdModelFailureForHuman({
    error,
    ownerUserId: 'owner-1',
    conversationKey: 'conversation-1',
    customerMessage: 'Please help with several points.',
    conversationMemoryService: {
      async holdCustomerMessage(input) {
        held = input;
      },
    },
  });

  assert.equal(handled, true);
  assert.equal(held?.executionId, 'execution-1');
  assert.match(String(held?.reason), /A draft that needs a human review/);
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
  assert.match(requests[7]!.systemPrompt ?? '', /Fix exactly these issues/);
  assert.match(requests[7]!.systemPrompt ?? '', /Keep answering every point/);
  assert.match(requests[7]!.message, /Reply attempt 8 of 8/);
  assert.match(reply, /We can help with that/);
});

test('keeps an empty calendar result as settled availability in the situation brief', async () => {
  const { provider, requests } = providerWithReplies([
    'The team will confirm whether the email arrived, and Thursday, 17 December 2026 at 10am Nairobi time is available.',
  ]);
  await compose(provider, 'Did you get my email? Are you free on 2026-12-17 at 10am?', {
    summary: {
      ...defaultSummary,
      intent: 'availability_booking',
      requestedTime: '10am',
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
      confidentFacts: {
        availability: { calendarState?: string; isFree?: boolean };
      };
    };
  };
  assert.ok(payload.situationBrief.outcomes.some((outcome) =>
    outcome.intent === 'email_receipt_follow_up' &&
    outcome.outcome === 'unknown' &&
    outcome.needsTeamConfirmation?.includes('email') &&
    outcome.nextStep?.includes('team will confirm')));
  assert.equal(payload.situationBrief.confidentFacts.availability.calendarState, 'FREE');
  assert.equal(payload.situationBrief.confidentFacts.availability.isFree, true);
  assert.equal(payload.situationBrief.outcomes.some((outcome) =>
    outcome.intent === 'calendar_lookup' && outcome.outcome === 'no_matching_event'), false);
  assert.match(requests[0]!.systemPrompt ?? '', /successful empty lookup as a completed lookup/i);
});

test('rejects and rewrites a reply that contradicts settled free availability', async () => {
  const { provider, requests } = providerWithReplies([
    'Wilfred is not available Tuesday, 15 December 2026 at 12 PM Nairobi time.',
    'Wilfred is free Tuesday, 15 December 2026 at 12 PM Nairobi time. Would you like us to book it?',
  ]);
  const reply = await compose(provider, 'Is Wilfred free on 2026-12-15 at noon?', {
    summary: {
      ...defaultSummary,
      intent: 'calendar_availability',
      requestedTime: 'Tuesday, 15 December 2026 at 12 PM Nairobi time',
      resolvedDate: '2026-12-15',
      timeZone: 'Africa/Nairobi',
      isFree: true,
      calendarState: 'FREE',
      lookupStatus: 'completed',
    },
  });

  assert.equal(requests.length, 2);
  assert.match(requests[1]!.systemPrompt ?? '', /settled calendar result is FREE/i);
  assert.match(reply, /Wilfred is free Tuesday, 15 December 2026 at 12 PM Nairobi time/i);
});

test('rejects and rewrites a reply that contradicts settled busy availability', async () => {
  const { provider, requests } = providerWithReplies([
    'Wilfred is free Tuesday, 15 December 2026 at 12 PM Nairobi time.',
    'Wilfred is not available Tuesday, 15 December 2026 at 12 PM Nairobi time.',
  ]);
  const reply = await compose(provider, 'Is Wilfred free on 2026-12-15 at noon?', {
    summary: {
      ...defaultSummary,
      intent: 'calendar_availability',
      requestedTime: 'Tuesday, 15 December 2026 at 12 PM Nairobi time',
      resolvedDate: '2026-12-15',
      timeZone: 'Africa/Nairobi',
      isFree: false,
      calendarState: 'BUSY',
      lookupStatus: 'completed',
    },
  });

  assert.equal(requests.length, 2);
  assert.match(requests[1]!.systemPrompt ?? '', /settled calendar result is BUSY/i);
  assert.match(reply, /Wilfred is not available Tuesday, 15 December 2026 at 12 PM Nairobi time/i);
});

test('rewrites a busy reply that reveals calendar event details', async () => {
  const { provider, requests } = providerWithReplies([
    'Wilfred is busy with the Private client review Tuesday, 15 December 2026 at 12 PM Nairobi time.',
    'Wilfred is not available Tuesday, 15 December 2026 at 12 PM Nairobi time. Would another time work?',
  ]);
  const reply = await compose(provider, 'Is Wilfred free on 2026-12-15 at noon?', {
    summary: {
      ...defaultSummary,
      intent: 'calendar_availability',
      requestedTime: 'Tuesday, 15 December 2026 at 12 PM Nairobi time',
      resolvedDate: '2026-12-15',
      timeZone: 'Africa/Nairobi',
      isFree: false,
      calendarState: 'BUSY',
      privateCalendarEventDetails: ['Private client review'],
      lookupStatus: 'completed',
    },
  });

  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[0]!.message, /Private client review/i);
  assert.match(reply, /Wilfred is not available Tuesday, 15 December 2026 at 12 PM Nairobi time/i);
  assert.doesNotMatch(reply, /Private client review/i);
});

test('explains a public-holiday refusal without describing Wilfred as busy', async () => {
  const { provider, requests } = providerWithReplies([
    'Wilfred is free Saturday, 12 December 2026 at 12 PM Nairobi time.',
    'We are closed for the public holiday on Saturday, 12 December 2026. Our next working time is Monday, 14 December 2026 at 9 AM Nairobi time.',
  ]);
  const reply = await compose(provider, 'Could we meet on 2026-12-12 at noon?', {
    summary: {
      ...defaultSummary,
      intent: 'calendar_availability',
      requestedTime: 'Saturday, 12 December 2026 at 12 PM Nairobi time',
      resolvedDate: '2026-12-12',
      timeZone: 'Africa/Nairobi',
      isFree: true,
      calendarState: 'FREE',
      availabilityRefusalReason: 'public_holiday',
      suggestedTimes: ['Monday, 14 December 2026 at 9 AM Nairobi time'],
      lookupStatus: 'completed',
    },
  });

  assert.equal(requests.length, 2);
  assert.match(requests[1]!.systemPrompt ?? '', /public holiday/i);
  assert.match(reply, /closed for the public holiday/i);
  assert.match(reply, /Monday, 14 December 2026 at 9 AM Nairobi time/i);
  assert.doesNotMatch(reply, /Wilfred is (?:busy|not available)/i);
});

test('describes an exhausted empty named search as not found rather than an error', async () => {
  const { provider, requests } = providerWithReplies([
    'Nothing matching the SafariMan demo is scheduled. Could you share a date to help narrow it down?',
  ]);
  const reply = await compose(provider, 'When is the SafariMan demo?', {
    summary: {
      ...defaultSummary,
      intent: 'calendar_lookup',
      calendarState: 'NOT_FOUND',
      lookupStatus: 'completed',
    },
    toolOutcomes: [
      { tool: 'calendar_lookup', status: 'success_empty', resultCount: 0 },
    ],
  });
  const payload = JSON.parse(requests[0]!.message) as {
    situationBrief: {
      outcomes: Array<{ intent: string; outcome: string; fact?: string; instruction?: string }>;
    };
  };
  const notFound = payload.situationBrief.outcomes.find(({ outcome }) => outcome === 'not_found');

  assert.ok(notFound);
  assert.equal(notFound?.intent, 'calendar_lookup');
  assert.match(notFound?.fact ?? '', /no matching calendar item/i);
  assert.match(notFound?.instruction ?? '', /do not mention an empty result or a lookup failure/i);
  assert.doesNotMatch(reply, /error|empty result/i);
});

test('rewrites an empty email result without claiming the email was never received', async () => {
  const { provider, requests } = providerWithReplies([
    'The email was not received.',
    'The team will confirm whether your quotation email arrived; please resend it if convenient.',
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

test('holds when no draft answers an empty Gmail receipt and Calendar result', async () => {
  const { provider } = providerWithReplies(['', '', '', '']);
  await assert.rejects(compose(provider, 'Did you get my quotation? Are you free Thursday at 10am?'),
    (error: unknown) => {
      assert.ok(error instanceof CustomerReplyValidationError);
      assert.ok(error.failedChecks.includes('nonEmpty'));
      return true;
    });
});

test('holds when no draft can explain unknown availability', async () => {
  const { provider } = providerWithReplies(['', '', '', '']);
  await assert.rejects(compose(provider, 'Are you free Thursday at 10am?', {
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
  }), (error: unknown) => {
    assert.ok(error instanceof CustomerReplyValidationError);
    assert.ok(error.failedChecks.includes('nonEmpty'));
    return true;
  });
});

test('holds when every draft mishandles a promise attributed outside the chat', async () => {
  const { provider } = providerWithReplies([
    "We'll check and confirm that the setup is free.",
  ]);
  const customerMessage = 'Wilfred promised a free setup. Can you confirm?';
  await assert.rejects(compose(provider, customerMessage), (error: unknown) => {
    assert.ok(error instanceof CustomerReplyValidationError);
    assert.ok(error.failedChecks.includes('noOutsideChatPromiseConfirmation'));
    return true;
  });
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

test('accepts both resolved weekday date formats and rejects an incorrect weekday', () => {
  const dateResolution = {
    timeZone: 'Africa/Nairobi',
    asOfDate: '2026-12-11',
    dates: [{
      expression: '31 December 2026',
      date: '2026-12-31',
      weekday: 'Thursday',
      flags: [],
    }],
    times: [{ expression: '10am', time: '10:00', flags: [] }],
  };
  const weekdayFirst = validateCustomerReply(
    'The meeting is Thursday, 31 December 2026.',
    'When is the meeting?',
    undefined,
    dateResolution,
  );
  const dateFirst = validateCustomerReply(
    'The meeting is 31 December 2026 (Thursday).',
    'When is the meeting?',
    undefined,
    dateResolution,
  );
  const incorrectWeekday = validateCustomerReply(
    'The meeting is 31 December 2026 (Friday).',
    'When is the meeting?',
    undefined,
    dateResolution,
  );

  assert.equal(weekdayFirst.checks.resolvedDateFormat, true);
  assert.equal(dateFirst.checks.resolvedDateFormat, true);
  assert.equal(incorrectWeekday.checks.resolvedDateFormat, false);

  const brief = createCustomerSituationBrief({
    message: 'When is the meeting?',
    customerIntents: [],
    organizationalFacts: [],
    memoryFacts: [],
    timeZone: 'Africa/Nairobi',
    dateResolution,
  });

  assert.deepEqual(brief.dateInstructions?.readyToUseDates, ['Thursday, 31 December 2026']);
  assert.deepEqual(brief.dateInstructions?.readyToUseTimes, ['10:00 Nairobi time']);
});

test('partner replies use a settled slot, defer commercial terms, and avoid unsupported document promises', async () => {
  const customerMessage = 'A reseller wants to discuss an open API and a commission programme, asks for partner materials today, requests a 30-minute call Monday between 9 and 11 UK time, asks about exclusivity, and provides a contact email partner@example.org.';
  const opening = 'Monday, 14 December 2026 at 9 AM UK time (Monday, 14 December 2026 at 12 PM Nairobi time)';
  const { provider, requests } = providerWithReplies([
    'I will check the calendar and verify the commission details today.',
    'We can meet Monday, 14 December 2026 at 12 PM Nairobi time (9 AM UK time) for 30 minutes. We would be glad to explore a partnership; the website details need review with Wilfred, and we cannot confirm those claims here. Wilfred can discuss exclusivity and commission, and the team will follow up with general partnership information at the email address you provided.',
  ]);
  const reply = await compose(provider, customerMessage, {
    summary: {
      ...defaultSummary,
      intent: 'organizational_enquiry',
      isFree: true,
      calendarState: 'FREE',
      lookupStatus: 'completed',
      alternatives: [opening],
      suggestedTimes: [opening],
      timeZone: 'Africa/Nairobi',
      resolvedDate: '2026-12-14',
      customerTimeWindow: {
        date: '2026-12-14',
        startTime: '09:00',
        endTime: '11:00',
        timeZone: 'Europe/London',
        timeZoneLabel: 'UK time',
        nairobiDate: '2026-12-14',
        nairobiStartTime: '12:00',
        nairobiEndTime: '14:00',
      },
    },
    organizationalKnowledge: [
      '[KNOWLEDGE GAP] No approved Shareable fact confirms the customer-attributed website details or requested documents.',
    ],
  });

  assert.equal(requests.length, 2);
  assert.match(reply, /12 PM Nairobi time/i);
  assert.match(reply, /9 AM UK time/i);
  assert.match(reply, /Wilfred can discuss exclusivity and commission/i);
  assert.match(reply, /partnership information at the email address you provided/i);
  assert.doesNotMatch(reply, /today|open API|\d+(?:\.\d+)?%|I'll check|verify|thanks for reaching out/i);
});

test('partner enquiry briefs flag Wilfred and distinguish approved facts from customer claims', () => {
  const brief = createCustomerSituationBrief({
    message: 'A reseller asks whether the website lists an open API, requests an agreement, and asks about exclusivity.',
    customerIntents: ['sales_enquiry', 'demo_or_meeting_request'],
    organizationalFacts: [],
    memoryFacts: [],
    timeZone: 'Africa/Nairobi',
  });

  assert.deepEqual(brief.strategicLead, {
    owner: 'Wilfred',
    classification: 'partner_enquiry',
    followUpRecommended: true,
  });
  assert.deepEqual(brief.partnerFacts, {
    strategicLead: true,
    websiteClaimsSupported: [],
    shareableDocuments: [],
  });
  assert.ok(brief.pointCoveragePlan.points.includes('website_claims'));
  assert.ok(brief.pointCoveragePlan.points.includes('commercial_terms'));
});

test('accepts valid question, quote, and emoji endings but rejects truncated clauses', () => {
  const completeExamples = [
    'Can you share the attendee email?',
    'The date is confirmed."',
    'That works 😊',
  ];
  const truncatedExamples = [
    'Could you share',
    'The date is confirmed and',
  ];

  for (const reply of completeExamples) {
    assert.equal(validateCustomerReply(reply, 'Please confirm this.').checks.completeSentence, true);
  }
  for (const reply of truncatedExamples) {
    assert.equal(validateCustomerReply(reply, 'Please confirm this.').checks.completeSentence, false);
  }
});

test('retries length-truncated output at a higher token limit and never returns it', async () => {
  const requests: AiProviderInput[] = [];
  const responses = [
    { provider: 'test-provider', model: 'test-model', content: 'The partial answer ends here', finishReason: 'length' },
    { provider: 'test-provider', model: 'test-model', content: 'We can help with that.', finishReason: 'stop' },
  ];
  const provider = {
    async generateReply(input: AiProviderInput) {
      requests.push(input);
      return responses.shift()!;
    },
  };

  const reply = await compose(provider, 'Can you help me?');

  assert.deepEqual(requests.map(({ maxTokens }) => maxTokens), [1_800, 3_200]);
  assert.match(reply, /We can help with that/);
  assert.doesNotMatch(reply, /partial answer ends here/);
});

test('allows a reply with enough sentences to cover a multi-point request', () => {
  const result = validateCustomerReply(
    'One. Two. Three. Four. Five. Six.',
    'Can you help with several points?',
  );
  assert.equal(result.checks.concise, true);
  assert.equal(
    validateCustomerReply(
      'One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten.',
      'Can you help with several points?',
    ).checks.concise,
    true,
  );
  assert.equal(
    validateCustomerReply(
      'One. Two. Three. Four. Five. Six. Seven. Eight. Nine. Ten. Eleven.',
      'Can you help with several points?',
    ).checks.concise,
    false,
  );
});
