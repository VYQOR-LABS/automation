import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extractBusinessKnowledgeGapQuestion,
  parseBusinessKnowledge,
  retrieveBusinessKnowledge,
} from '../src/modules/organization/business-knowledge.js';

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

test('unknown and internal-only questions require team confirmation', () => {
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