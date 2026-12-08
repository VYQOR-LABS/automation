import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IntelligenceService, fuzzySimilarity } from '../src/modules/intelligence/intelligence.service.js';
import { interpretGmailMessage } from '../src/modules/google/gmail-result-interpreter.js';

const intelligence = new IntelligenceService();

test('recognizes exact birthday lookup and calendar retrieval terms', () => {
  const result = intelligence.understand("When is Maryam's birthday?");
  assert.equal(result.intent, 'birthday_lookup');
  assert.deepEqual(result.tools, ['calendar_lookup']);
  assert.equal(result.clarificationRequired, false);
  assert.ok(result.searchTerms.includes('maryam'));
});

test('classifies natural-language availability, calendar, email, memory, and direct requests', () => {
  const cases = [
    {
      message: 'hello is wilfred available in the noon',
      intent: 'calendar_availability',
      tools: ['calendar_lookup'],
      person: 'wilfred',
      time: 'noon',
    },
    {
      message: 'Is Wilfred free tomorrow?',
      intent: 'calendar_availability',
      tools: ['calendar_lookup'],
      person: 'wilfred',
      time: 'tomorrow',
    },
    {
      message: 'Can Mary attend a meeting this afternoon?',
      intent: 'calendar_availability',
      tools: ['calendar_lookup'],
      person: 'mary',
      time: 'this afternoon',
    },
    {
      message: 'When is John available?',
      intent: 'calendar_availability',
      tools: ['calendar_lookup'],
      person: 'john',
    },
    {
      message: 'Do I have any free time today?',
      intent: 'calendar_availability',
      tools: ['calendar_lookup'],
      time: 'today',
    },
    {
      message: 'Check whether I am available at 2 PM',
      intent: 'calendar_availability',
      tools: ['calendar_lookup'],
      time: 'at 2 pm',
    },
    {
      message: 'What meetings do I have tomorrow?',
      intent: 'calendar_lookup',
      tools: ['calendar_lookup'],
      time: 'tomorrow',
    },
    {
      message: 'What is the location of my meeting tomorrow?',
      intent: 'calendar_event_details',
      tools: ['calendar_lookup'],
      time: 'tomorrow',
    },
    {
      message: 'Search my emails about PayAssure',
      intent: 'gmail_search',
      tools: ['gmail_search'],
    },
    {
      message: 'What do you remember about my project?',
      intent: 'memory_search',
      tools: ['memory_search'],
    },
    {
      message: 'Hello VICO, how are you?',
      intent: 'direct_conversation',
      tools: [],
    },
  ] as const;

  for (const example of cases) {
    const result = intelligence.understand(example.message);
    assert.equal(result.intent, example.intent, example.message);
    assert.deepEqual(result.tools, example.tools, example.message);
    if ('person' in example) assert.equal(result.requestedPerson, example.person);
    if ('time' in example) assert.ok(result.timeExpressions.includes(example.time), example.message);
  }
});

test('classifies customer intent before selecting a lookup path', () => {
  const cases = [
    {
      message: 'Is Wilfred free tomorrow at noon?',
      customerIntent: 'availability_booking',
    },
    {
      message: 'Hello, when were you supposed to submit the SafariMan project?',
      customerIntent: 'information_lookup',
    },
    {
      message: 'Hello VICO, how are you?',
      customerIntent: 'general',
    },
    {
      message: 'What price did we agree in the SafariMan contract?',
      customerIntent: 'out_of_scope_sensitive',
    },
  ] as const;

  for (const example of cases) {
    const result = intelligence.understand(example.message);
    assert.equal(result.customerIntent, example.customerIntent, example.message);
    if (example.customerIntent === 'availability_booking') {
      assert.equal(result.intent, 'calendar_availability');
    }
    if (example.customerIntent === 'out_of_scope_sensitive') {
      assert.deepEqual(result.tools, []);
      assert.equal(result.intent, 'direct_conversation');
    }
  }
});

test('detects multiple customer intents while keeping payment follow-ups out of Calendar', () => {
  const payment = intelligence.understand('Wilfred are you there? I sent the payment yesterday');
  assert.deepEqual(payment.customerIntents, [
    'greeting_or_presence_check',
    'payment_or_invoice_follow_up',
  ]);
  assert.deepEqual(payment.tools, []);

  const multiIntent = intelligence.understand(
    'I am switching to your POS. How much is it per month, and can someone show me a demo?',
  );
  assert.ok(multiIntent.customerIntents.includes('sales_enquiry'));
  assert.ok(multiIntent.customerIntents.includes('pricing_question'));
  assert.ok(multiIntent.customerIntents.includes('demo_or_meeting_request'));
});

test('does not classify a general product or service question as Calendar availability', () => {
  for (const message of [
    'What do you sell?',
    'Do you work with pharmacies?',
    'Do you develop websites as well?',
  ]) {
    const result = intelligence.understand(message);
    assert.deepEqual(result.tools, [], message);
    assert.notEqual(result.intent, 'calendar_availability', message);
  }
});

test('classifies a composite customer message across payment, support, expansion, visit, and contact intents', () => {
  const result = intelligence.understand(
    "Hi, it's a customer from a hardware shop. I paid the deposit last week Friday through M-Pesa but haven't received a receipt or confirmation. The system keeps logging me out during a sale and I lost two customers today. I'm thinking of adding a second shop, how much would it cost, and can someone come physically to set it up? I'm free Thursday morning or Friday, but not Saturday. Please call me on my other number [REDACTED].",
  );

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
    assert.ok(result.customerIntents.includes(intent), `missing intent: ${intent}`);
  }
  assert.notEqual(result.customerIntent, 'out_of_scope_sensitive');
});

test('does not suppress ordinary customer payment and quote enquiries as sensitive requests', () => {
  for (const message of [
    'I paid the deposit last Friday but have not received a receipt.',
    'How much would it cost to add another shop?',
  ]) {
    assert.notEqual(
      intelligence.understand(message).customerIntent,
      'out_of_scope_sensitive',
      message,
    );
  }
});

test('routes project status questions to both sources and preserves the named project', () => {
  const message = 'What is the status of the safariman project?';
  const result = intelligence.understand(message);

  assert.equal(result.customerIntent, 'information_lookup');
  assert.equal(result.projectStatusRequest, true);
  assert.equal(result.projectName, 'safariman');
  assert.deepEqual(result.tools, ['gmail_search', 'calendar_lookup']);
});

test('extracts natural time phrases without treating them as people', () => {
  for (const expression of [
    'noon',
    'midnight',
    'this morning',
    'this afternoon',
    'this weekend',
    'next Monday',
    'next week',
    'in two hours',
    'at 2 PM',
    'between 10 AM and noon',
  ]) {
    const result = intelligence.understand(`Check my availability ${expression}.`);
    assert.ok(
      result.timeExpressions.includes(expression.toLowerCase()),
      `Missing time expression: ${expression}`,
    );
    assert.equal(result.requestedPerson, undefined);
  }
});

test('recognizes scheduling intent without requiring an explicit calendar keyword', () => {
  for (const message of [
    'Schedule a meeting with Mary tomorrow at 10 AM.',
    'Arrange an appointment next Friday.',
    'Book a meeting when both participants are available.',
  ]) {
    const result = intelligence.understand(message);
    assert.equal(result.intent, 'calendar_scheduling', message);
    assert.deepEqual(result.tools, ['calendar_scheduling_lookup'], message);
  }
});

test('extracts noon and midnight as explicit booking times', () => {
  for (const [message, expectedTime] of [
    ['i want to book a session tomorrow noon', '12:00'],
    ['Book a meeting tomorrow at noon', '12:00'],
    ['Schedule an appointment tomorrow midday', '12:00'],
    ['Book a session tomorrow at midnight', '00:00'],
  ] as const) {
    const result = intelligence.understand(message);

    assert.equal(result.intent, 'calendar_scheduling', message);
    assert.equal(result.booking?.dateExpression, 'tomorrow', message);
    assert.equal(result.booking?.preferredTime, expectedTime, message);
  }
});

test('asks for clarification when memory contains multiple people with the requested name', () => {
  const memory = [
    { factText: 'Wilfred Smith is a coworker.' },
    { factText: 'Wilfred Jones is a client.' },
  ].map((record, index) => ({
    id: `memory-${index}`,
    userId: 'user-1',
    factText: record.factText,
    memoryDomain: 'work' as const,
    confidence: 0.9,
    sourceType: 'conversation',
    createdAt: new Date(0).toISOString(),
  }));
  const result = intelligence.understand('Is Wilfred available tomorrow?', memory);

  assert.equal(result.clarificationRequired, true);
  assert.match(result.clarification ?? '', /Wilfred Smith or Wilfred Jones/);
});

test('does not turn a prior Maryam memory into a name clarification for an unrelated cross-source request', () => {
  const memory = [{
    id: 'memory-maryam',
    userId: 'user-1',
    factText: 'Maryam is a client contact.',
    memoryDomain: 'work' as const,
    confidence: 0.9,
    sourceType: 'conversation',
    createdAt: new Date(0).toISOString(),
  }];
  const result = intelligence.understand(
    'Find many client meeting requests in Gmail and compare them with my Calendar.',
    memory,
  );

  assert.deepEqual(result.tools, ['gmail_search', 'calendar_lookup']);
  assert.equal(result.clarificationRequired, false);
  assert.doesNotMatch(result.clarification ?? '', /maryam|mariam|meryam/i);
});

test('recognizes future meeting scheduling based on historical calendar patterns', () => {
  const result = intelligence.understand(
    "I think it's time we had another session with the AutoNest team. Check my calendar and see when we last met. I'd like to schedule another session next week, preferably at the same time we usually meet if that time is still available. Let me know what works best before adding anything to my calendar.",
  );

  assert.equal(result.intent, 'calendar_scheduling');
  assert.deepEqual(result.tools, ['calendar_scheduling_lookup']);
});

test('recognizes spelling variations as possible entity matches', () => {
  const result = intelligence.understand("When is Marriam's bday?");
  assert.equal(result.intent, 'birthday_lookup');
  assert.equal(result.normalizedMessage.includes('marriam'), true);
  assert.ok(result.entities.some((entity) =>
    entity.candidates.some((candidate) => candidate.value === 'maryam'),
  ));
});

test('resolves madam through an alias candidate set', () => {
  const result = intelligence.understand("When is madam's birthday?");
  assert.equal(result.intent, 'birthday_lookup');
  assert.ok(result.entities.some((entity) =>
    entity.original === 'madam' &&
    entity.candidates.some((candidate) => candidate.value === 'maryam'),
  ));
});

test('ranks the strongest calendar match and leaves ambiguous ties visible', () => {
  const maryam = { summary: "Maryam's birthday", description: 'madam birthday', start: '2026-06-12' };
  const mary = { summary: "Mary's birthday", description: '', start: '2026-09-04' };
  const decision = intelligence.understand("When is Mary's birthday?");
  const matches = intelligence.rankCalendarEvents([mary, maryam], decision);
  assert.equal(matches.length, 2);
  assert.ok(matches[0].score >= matches[1].score);
  assert.ok(matches.every((match) => Array.isArray(match.evidence)));
});

test('recognizes Gmail spelling variations and payment search terms', () => {
  const result = intelligence.understand('Find that email John sent about the paymant');
  assert.equal(result.intent, 'gmail_search');
  assert.deepEqual(result.tools, ['gmail_search']);
  assert.ok(result.normalizedMessage.includes('payment'));
  assert.ok(result.searchTerms.includes('payment'));
});

test('does not search Gmail for preferred contact channels in a consultation request', () => {
  const result = intelligence.understand(
    'Can your team arrange a consultation next week? I am generally available after 4 PM, and I prefer receiving the initial communication through email or WhatsApp.',
  );

  assert.equal(result.intent, 'calendar_scheduling');
  assert.deepEqual(result.tools, ['calendar_scheduling_lookup']);
});

test('extracts a requested person for message-content search without relying on sender identity', () => {
  const result = intelligence.understand('Did Austine Jefwa send me anything recently?');
  assert.equal(result.intent, 'gmail_search');
  assert.equal(result.requestedPerson, 'austine jefwa');
  assert.ok(result.searchTerms.includes('austine'));
  assert.ok(result.searchTerms.includes('jefwa'));
});

test('extracts a person from a related-to request and separates relevance strength', () => {
  const decision = intelligence.understand('Find recent emails related to Austine Jefwa');
  assert.equal(decision.requestedPerson, 'austine jefwa');
  const matches = intelligence.rankGmailResults([
    { from: 'Austine Jefwa <austine@example.test>', subject: 'Project update' },
    interpretGmailMessage({
      from: 'Google Sheets <noreply@example.test>',
      body: 'Austine Jefwa (austine@example.test) has invited you to edit a sheet.',
    }),
    interpretGmailMessage({
      from: 'LinkedIn <updates@example.test>',
      body: 'Austine Jefwa posted a post about PayAssure.',
    }),
    { from: 'Newsletter <news@example.test>', body: 'Austine attended the event.' },
  ], decision);

  assert.deepEqual(matches.map(({ relevance }) => relevance), [
    'direct_match',
    'strong_contextual_match',
    'strong_contextual_match',
    'weak_mention',
  ]);
});

test('keeps task instructions out of Gmail entities and search terms', () => {
  const decision = intelligence.understand(
    'Review my recent emails and LinkedIn notifications from the last 30 days. Identify messages related to PayAssure, VYQOR Labs, business operations, taxation, software development and business opportunities.',
  );
  const entities = decision.entities.map(({ original }) => original.toLowerCase());

  assert.equal(entities.includes('review'), false);
  assert.equal(decision.searchTerms.includes('review'), false);
  assert.ok(entities.includes('payassure'));
  assert.ok(entities.includes('vyqor labs'));
});

test('does not extract sentence starters as entities in cross-source questions', () => {
  const decision = intelligence.understand(
    'Check my recent emails and calendar events. Is there anything scheduled in my calendar that relates to a meeting, task or commitment mentioned in my emails? Identify the closest upcoming event, explain the connection, and tell me if there is anything I need to prepare. If you cannot find a clear connection, say so rather than guessing.',
  );
  const entities = decision.entities.map(({ original }) => original.toLowerCase());

  assert.deepEqual(decision.tools, ['gmail_search', 'calendar_lookup']);
  assert.equal(entities.some((entity) => ['is', 'i', 'if'].includes(entity)), false);
});

test('rejects unrelated recent messages for cross-source email and calendar questions', () => {
  const decision = intelligence.understand(
    'Check my recent emails and calendar events. Is there anything scheduled in my calendar that relates to a meeting, task or commitment mentioned in my emails?',
  );
  const messages = [
    interpretGmailMessage({
      subject: 'Google device setup notification',
      from: 'Google <no-reply@example.test>',
      body: 'Please finish setting up your device today.',
    }),
    interpretGmailMessage({
      subject: 'Finance Assistant job alert',
      from: 'LinkedIn Job Alerts <updates@example.test>',
      body: 'A new finance assistant role is available. Apply now.',
    }),
    interpretGmailMessage({
      subject: 'Meeting request',
      from: 'Organizer <organizer@example.test>',
      body: 'Please confirm your meeting on December 4 and bring the signed agreement.',
    }),
  ];

  const ranked = intelligence.rankGmailResults(messages, decision);

  assert.equal(ranked.find(({ value }) => value === messages[0])?.relevance, 'unrelated');
  assert.equal(ranked.find(({ value }) => value === messages[1])?.relevance, 'unrelated');
  assert.equal(ranked.find(({ value }) => value === messages[2])?.relevance, 'related_mention');
});

test('project status relevance accepts ordinary updates that lack meeting or deadline signals', () => {
  const decision = intelligence.understand('What is the status of the safariman project?');
  const update = interpretGmailMessage({
    id: 'project-update',
    subject: 'Safariman implementation progress',
    body: 'The authentication work is complete and the interface is now in review.',
  });
  const [ranked] = intelligence.rankGmailResults(
    [update],
    decision,
    ['safariman'],
    ['safariman'],
  );

  assert.equal(ranked?.relevance, 'direct_match');
  assert.ok(ranked?.score > 0);
});

test('keeps meeting requests and unanswered actionable conversations without interpretation metadata', () => {
  const decision = intelligence.understand(
    'Check my recent emails and calendar events. Find meeting requests and actionable client conversations.',
  );
  const meetingRequest = {
    subject: 'Meeting next Thursday?',
    body: 'Could we meet Thursday afternoon to discuss the project?',
  };
  const unansweredClientRequest = {
    from: 'Client <client@example.test>',
    subject: 'Revised proposal',
    body: 'Could you send the revised proposal when you have a chance?',
    conversation: { ownerRepliedAfterLatestIncoming: false },
  };
  const answeredClientRequest = {
    ...unansweredClientRequest,
    conversation: { ownerRepliedAfterLatestIncoming: true },
  };

  const ranked = intelligence.rankGmailResults(
    [meetingRequest, unansweredClientRequest, answeredClientRequest],
    decision,
  );

  assert.equal(ranked.find(({ value }) => value === meetingRequest)?.relevance, 'related_mention');
  assert.equal(ranked.find(({ value }) => value === unansweredClientRequest)?.relevance, 'related_mention');
  assert.equal(ranked.find(({ value }) => value === answeredClientRequest)?.relevance, 'unrelated');
});

test('ranks a body-only project meeting request above automated project notifications', () => {
  const decision = intelligence.understand(
    "Find the customer's meeting request in Gmail about the Safariman website project and check if I am available tomorrow at 10:00 AM.",
  );
  const clientRequest = interpretGmailMessage({
    id: 'client-request',
    from: 'Client <client@example.test>',
    subject: 'Re: Catch-up',
    body: 'I was hoping we could have a 30-minute session tomorrow at 10:00 AM to discuss the Safariman website project and next steps.',
  });
  const automatedNotification = interpretGmailMessage({
    id: 'search-console',
    from: 'Search Console <sc-noreply@google.com>',
    subject: 'Safariman Search Console weekly report',
    body: 'Your weekly Search Console performance report is ready for tomorrow at 10:00 AM.',
  });

  const ranked = intelligence.rankGmailResults(
    [clientRequest, automatedNotification],
    decision,
  );

  assert.equal(ranked.find(({ value }) => value === clientRequest)?.relevance, 'direct_match');
  assert.equal(ranked.find(({ value }) => value === automatedNotification)?.relevance, 'unrelated');
});

test('ranks older direct business evidence above recent unrelated security notifications', () => {
  const decision = intelligence.understand(
    'Review recent emails about PayAssure, VYQOR Labs, business operations, and taxation.',
  );
  const olderBusinessEmail = interpretGmailMessage({
    id: 'business-1',
    subject: 'PayAssure and VYQOR Labs settlement operations',
    body: 'The teams discussed merchant onboarding and taxation.',
    internalDate: '1794000000000',
  });
  const recentGoogleNotification = interpretGmailMessage({
    id: 'security-1',
    from: 'Google <no-reply@accounts.google.com>',
    subject: 'Google verification code',
    body: 'Your verification code is 123456.',
    internalDate: '1795600000000',
  });

  const ranked = intelligence.rankGmailResults(
    [recentGoogleNotification, olderBusinessEmail],
    decision,
    ['PayAssure', 'VYQOR Labs', 'business operations', 'taxation'],
  );

  assert.equal(ranked[0]?.value, olderBusinessEmail);
  assert.equal(ranked[0]?.relevance, 'direct_match');
  assert.equal(ranked[1]?.value, recentGoogleNotification);
  assert.equal(ranked[1]?.relevance, 'unrelated');
  assert.ok(ranked[0]?.evidence.some((item) => item.includes('requested entity')));
});

test('keeps an ambiguous next-week request advisory instead of forcing Calendar', () => {
  const result = intelligence.understand('What do I have next week?');
  assert.equal(result.intent, 'direct_conversation');
  assert.deepEqual(result.tools, []);
  assert.ok(result.timeExpressions.includes('next week'));
});

test('keeps direct conversation free of tool execution', () => {
  const result = intelligence.understand('Good morning, how are you?');
  assert.equal(result.intent, 'direct_conversation');
  assert.deepEqual(result.tools, []);
  assert.equal(result.clarificationRequired, false);
});

test('provides bounded deterministic fuzzy similarity', () => {
  assert.equal(fuzzySimilarity('maryam', 'maryam'), 1);
  assert.ok(fuzzySimilarity('marriam', 'maryam') > 0.8);
  assert.ok(fuzzySimilarity('john', 'server') < 0.8);
});

test('ranks Gmail results without executing integration calls', () => {
  const decision = intelligence.understand('Find that email John sent about the paymant');
  const matches = intelligence.rankGmailResults([
    { subject: 'Quarterly report', snippet: 'Nothing about payment' },
    { subject: 'Server subscription payment', snippet: 'Invoice attached' },
  ], decision);
  assert.ok(matches[0].score >= matches[1].score);
  assert.ok(matches[0].evidence.length > 0);
});

test('ranks explicitly urgent Gmail messages above otherwise equivalent messages', () => {
  const urgent = interpretGmailMessage({
    subject: 'Meeting update',
    body: 'Urgent: please confirm your attendance today.',
  });
  const routine = interpretGmailMessage({
    subject: 'Meeting update',
    body: 'Please confirm your attendance today.',
  });
  const matches = intelligence.rankGmailResults([routine, urgent], intelligence.understand(''));

  assert.equal(matches[0].value, urgent);
  assert.ok(matches[0].evidence.includes('explicitly urgent'));
});

test('ranks a strong contextual human-initiator match above unrelated service messages', () => {
  const decision = intelligence.understand('Did Austine Jefwa send me anything recently?');
  const indirect = interpretGmailMessage({
    from: 'Google Drive <drive-shares-noreply@google.com>',
    subject: 'A spreadsheet was shared with you',
    body: 'Austine Jefwa (austinejefwa09@gmail.com) has invited you to edit the following spreadsheet.',
  });
  const unrelated = interpretGmailMessage({
    from: 'GitHub <notifications@github.com>',
    subject: 'Workflow completed',
    body: 'The build completed successfully.',
  });
  const matches = intelligence.rankGmailResults([unrelated, indirect], decision);

  assert.equal(matches[0]?.value, indirect);
  assert.equal(matches[0]?.relevance, 'strong_contextual_match');
  assert.ok(matches[0]?.evidence.includes(
    'message metadata identifies the requested person as the human initiator',
  ));
  assert.equal(matches[1]?.relevance, 'unrelated');
});

test('interprets a human who initiated a GitHub workflow notification', () => {
  const message = interpretGmailMessage({
    from: 'GitHub <notifications@github.com>',
    subject: 'Workflow run requested',
    body: 'A workflow run was requested by Austine Jefwa.',
  });

  test('identifies the author of a LinkedIn post without changing the notification sender', () => {
    const message = interpretGmailMessage({
      from: 'LinkedIn <updates-noreply@linkedin.com>',
      subject: 'Dojah recently posted',
      body: 'Austine Jefwa Katsinye shared a post: I made a 99-second pitch for PayAssure.',
    });

    assert.equal(message.from, 'LinkedIn <updates-noreply@linkedin.com>');
    assert.equal(message.interpretation.humanInitiator?.name, 'Austine Jefwa Katsinye');
    assert.match(message.interpretation.humanInitiator?.evidence ?? '', /shared a post/);
  });

  assert.equal(message.interpretation.humanInitiator?.name, 'Austine Jefwa');
  assert.equal(message.interpretation.humanInitiator?.confidence, 'high');
});

test('uses Gmail internalDate for Nairobi time and bounds cleaned HTML bodies', () => {
  const message = interpretGmailMessage({
    internalDate: '1795200000000',
    date: 'Fri, 20 Nov 2026 10:00:00 +0000',
    body: `<html><body><p>Austine Jefwa shared a file.</p><script>hidden secret</script>${' useful'.repeat(800)}</body></html>`,
  });

  assert.equal(message.receivedAt?.iso, new Date(1795200000000).toISOString());
  assert.equal(message.receivedAt?.timeZone, 'Africa/Nairobi');
  assert.equal(
    message.receivedAt?.local,
    new Intl.DateTimeFormat('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'Africa/Nairobi',
      timeZoneName: 'short',
    }).format(new Date(1795200000000)),
  );
  assert.equal(message.bodyTruncated, true);
  assert.ok((message.body?.length ?? 0) <= 3_500);
  assert.equal(message.body?.includes('hidden secret'), false);
});

test('bounds extracted Gmail evidence before it reaches model context', () => {
  const message = interpretGmailMessage({
    body: `${'Urgent meeting. Please confirm your attendance. '.repeat(100)}`,
  });
  const evidence = [
    ...message.interpretation.eventEvidence,
    ...message.interpretation.actionEvidence,
    ...message.interpretation.responseEvidence,
    ...message.interpretation.urgencyEvidence,
  ];

  assert.ok(evidence.length <= 8);
  assert.ok(evidence.every((sentence) => sentence.length <= 160));
});
