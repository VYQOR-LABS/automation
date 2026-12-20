import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extractBusinessKnowledgeGapQuestion,
  hasApprovedOffer,
  parseBusinessKnowledge,
  retrieveBusinessKnowledge,
  validateBusinessKnowledge,
} from '../src/modules/organization/business-knowledge.js';

const WHAT_WE_OFFER = [
  '## What we offer',
  '[SHAREABLE] Business summary: We build practical software for growing businesses.',
  '[SHAREABLE] Services overview: Our services include retail POS systems and custom websites.',
  '[SHAREABLE] Product or service: Retail POS',
  'Description: The POS brings sales and stock workflows into one place. It helps teams track inventory and issue clear receipts.',
  'For: Retail shops and pharmacies.',
  'Helps with: Managing stock and recording sales.',
  'Getting started: Arrange a product demo with our team.',
  '[INTERNAL] Product or service: Private internal tool',
  'Description: This item is only for internal operations. It is not available to customers.',
  'For: Internal team members.',
  'Helps with: Internal workflows.',
  'Getting started: Contact the internal team.',
].join('\n');

test('knowledge parser requires a status for every fact and preserves sections', () => {
  const facts = parseBusinessKnowledge([
    '## Products',
    '[SHAREABLE] The POS supports inventory sync and receipts.',
    '[INTERNAL] Till details are not public.',
    '[NEEDS TEAM] Confirm offline sales processing.',
  ].join('\n'));

  assert.deepEqual(facts.map(({ section, status }) => ({ section, status })), [
    { section: 'Products', status: 'shareable' },
    { section: 'Products', status: 'internal' },
    { section: 'Products', status: 'needs_team' },
  ]);
  assert.throws(() => parseBusinessKnowledge('## Products\nThe POS supports receipts.'), /needs a .* status/);
});

test('What we offer has a required layout and complete, explicitly approved entries', () => {
  assert.throws(
    () => validateBusinessKnowledge('## Products\n[SHAREABLE] The POS supports receipts.'),
    /must include a "## What we offer" section/,
  );
  assert.throws(
    () => validateBusinessKnowledge([
      '## What we offer',
      '[SHAREABLE] Business summary: We build software.',
      '[SHAREABLE] Services overview: We build websites.',
      '[INTERNAL] Product or service: POS',
      'Description: This is only one sentence.',
      'For: Shops.',
      'Helps with: Stock.',
      'Getting started: Book a demo.',
    ].join('\n')),
    /two or three sentences/,
  );

  assert.equal(validateBusinessKnowledge(WHAT_WE_OFFER).hasApprovedOffer, true);
  assert.equal(hasApprovedOffer(WHAT_WE_OFFER), true);
  assert.equal(
    hasApprovedOffer(WHAT_WE_OFFER.replace(
      '[SHAREABLE] Product or service: Retail POS',
      '[INTERNAL] Product or service: Retail POS',
    )),
    false,
  );
  assert.equal(validateBusinessKnowledge('## What we offer').hasApprovedOffer, false);
});

test('retrieval exposes only relevant shareable facts and never includes internal text', () => {
  const result = retrieveBusinessKnowledge('What does your POS do?', [
    '## Products',
    '[SHAREABLE] Our POS supports inventory sync, receipts, and real-time reporting.',
    '[INTERNAL] Our private till number is 123456.',
    '[SHAREABLE] Our websites support online stores and marketplaces.',
  ].join('\n'));

  assert.equal(result.isOrganizationalEnquiry, true);
  assert.equal(result.knowledgeGapRequired, false);
  assert.ok(result.facts.some((fact) => /POS supports inventory sync/.test(fact)));
  assert.equal(result.facts.some((fact) => /website|marketplaces/.test(fact)), false);
  assert.equal(result.facts.some((fact) => /123456/.test(fact)), false);
  assert.equal(result.hasInternalMatch, false);
});

test('lead questions always retrieve approved What we offer facts and never internal entries', () => {
  const messages = [
    'what are the services that you offer ?',
    'What do you do?',
    'do u sell POS',
    'tell me about your company',
    'which products do you have',
    "hi, what's your business about?",
    'What are your servces?',
    'is this the POS number',
    'hello',
  ];

  for (const message of messages) {
    const result = retrieveBusinessKnowledge(message, WHAT_WE_OFFER);
    assert.equal(result.isOrganizationalEnquiry, true, message);
    assert.equal(result.isProjectEnquiry, true, message);
    assert.equal(result.knowledgeGapRequired, message.includes('number'), message);
    assert.ok(result.facts.some((fact) => /Services overview: Our services include retail POS systems/.test(fact)), message);
    assert.ok(result.facts.some((fact) => /For: Retail shops and pharmacies/.test(fact)), message);
    assert.doesNotMatch(result.facts.join('\n'), /Private internal tool|Internal team members/);
  }

  const returningGreeting = retrieveBusinessKnowledge(
    'hello',
    WHAT_WE_OFFER,
    [{ role: 'user', content: 'Hi there.' }],
  );
  assert.equal(returningGreeting.isOrganizationalEnquiry, false);
  assert.deepEqual(returningGreeting.facts, []);

  const emptyKnowledge = retrieveBusinessKnowledge('What services do you offer?', '');
  assert.equal(emptyKnowledge.knowledgeGapRequired, true);
  assert.ok(emptyKnowledge.facts.some((fact) => /KNOWLEDGE GAP/.test(fact)));
});

test('unknown and internal-only questions require team confirmation', () => {
  const highStakesUnknown = retrieveBusinessKnowledge(
    'Does the POS keep an audit log of price changes and who made them?',
    '',
  );
  assert.equal(highStakesUnknown.isOrganizationalEnquiry, true);
  assert.equal(highStakesUnknown.isProjectEnquiry, true);
  assert.equal(highStakesUnknown.knowledgeGapRequired, true);
  assert.ok(highStakesUnknown.facts.some((fact) => /KNOWLEDGE GAP/.test(fact)));

  const unknown = retrieveBusinessKnowledge('What are your business hours?', '');
  assert.equal(unknown.knowledgeGapRequired, true);
  assert.ok(unknown.facts.some((fact) => /team will confirm that point/.test(fact)));

  const internal = retrieveBusinessKnowledge('What is your till number?', [
    '## Payment',
    '[INTERNAL] Till number is 123456.',
  ].join('\n'));
  assert.equal(internal.hasInternalMatch, true);
  assert.equal(internal.facts.some((fact) => /123456/.test(fact)), false);
  assert.ok(internal.facts.some((fact) => /INTERNAL RESTRICTION/.test(fact)));
  assert.equal(internal.knowledgeGapRequired, true);
});

test('needs-team facts provide a confirmation instruction without exposing their stored text', () => {
  const result = retrieveBusinessKnowledge('What does your POS do offline?', [
    '## Products',
    '[NEEDS TEAM] We might support offline sales synchronization after reconnecting.',
  ].join('\n'));

  assert.equal(result.knowledgeGapRequired, true);
  assert.ok(result.facts.some((fact) => /team confirmation/.test(fact)));
  assert.doesNotMatch(result.facts.join('\n'), /offline sales synchronization/);
});

test('business facts are not added to unrelated customer messages', () => {
  const result = retrieveBusinessKnowledge('Thanks, that sounds good.', [
    '## Products',
    '[SHAREABLE] Our POS supports inventory sync.',
  ].join('\n'));

  assert.equal(result.isOrganizationalEnquiry, false);
  assert.deepEqual(result.facts, []);
});

test('team knowledge gaps exclude calendar claims and urgency when other details need confirmation', () => {
  const question = extractBusinessKnowledgeGapQuestion(
    'Wilfred promised a free setup. He held our pharmacy demo slot for Thursday at 2pm. Is the dispensing module ready? Staff are waiting.',
  );

  assert.match(question, /promised a free setup/i);
  assert.match(question, /dispensing module ready/i);
  assert.doesNotMatch(question, /Thursday|2pm|slot|staff are waiting/i);
  assert.match(
    extractBusinessKnowledgeGapQuestion('The dispensing module should be ready next Thursday.'),
    /next Thursday/i,
  );
});