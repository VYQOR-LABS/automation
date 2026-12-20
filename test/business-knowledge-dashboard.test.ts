import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import type {
  BusinessKnowledgeGap,
  BusinessKnowledgeServiceContract,
} from '../src/modules/organization/business-knowledge.service.js';

const whatWeOfferContent = [
  '## What we offer',
  '[SHAREABLE] Business summary: We build practical software for growing businesses.',
  '[SHAREABLE] Services overview: Our services include retail POS systems and custom websites.',
  '[SHAREABLE] Product or service: Retail POS',
  'Description: The POS brings sales and stock workflows into one place. It helps teams track inventory and issue clear receipts.',
  'For: Retail shops and pharmacies.',
  'Helps with: Managing stock and recording sales.',
  'Getting started: Arrange a product demo with our team.',
].join('\n');

test('dashboard can edit validated business knowledge and resolve a gap with an approved fact', async () => {
  const originalToken = config.dashboardToken;
  config.dashboardToken = 'business-knowledge-test-token';
  let content = '';
  let gaps: BusinessKnowledgeGap[] = [{
    id: '84c71db3-cab7-4af0-9c38-850947604707',
    question: 'Does your POS work offline?',
    occurrences: 3,
    firstSeenAt: new Date('2026-12-01T10:00:00.000Z'),
    lastSeenAt: new Date('2026-12-08T10:00:00.000Z'),
  }];
  const knowledgeService: BusinessKnowledgeServiceContract = {
    async getContent() {
      return content;
    },
    async saveContent(value) {
      content = value;
    },
    async recordGap() {},
    async listOpenGaps() {
      return gaps;
    },
    async saveFactForGap(input) {
      const gapExists = gaps.some(({ id }) => id === input.gapId);
      if (!gapExists) return false;
      content = `${content ? `${content}\n\n` : ''}## ${input.section}\n[${input.status.replace('_', ' ').toUpperCase()}] ${input.content}`;
      gaps = gaps.filter(({ id }) => id !== input.gapId);
      return { content };
    },
  };
  const app = await buildApp({ businessKnowledgeService: knowledgeService });

  try {
    const headers = { authorization: `Bearer ${config.dashboardToken}` };
    const read = await app.inject({
      method: 'GET',
      url: '/api/dashboard/knowledge-base',
      headers,
    });
    assert.equal(read.statusCode, 200);
    assert.deepEqual(read.json(), { content: '', whatWeOfferEmpty: true });

    const invalid = await app.inject({
      method: 'PUT',
      url: '/api/dashboard/knowledge-base',
      headers,
      payload: { content: '## Products\nThe POS supports receipts.' },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(content, '');

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/dashboard/knowledge-base',
      headers,
      payload: { content: whatWeOfferContent },
    });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json(), { saved: true });
    assert.equal(content, whatWeOfferContent);

    const savedRead = await app.inject({
      method: 'GET',
      url: '/api/dashboard/knowledge-base',
      headers,
    });
    assert.deepEqual(savedRead.json(), {
      content: whatWeOfferContent,
      whatWeOfferEmpty: false,
    });

    const emptied = await app.inject({
      method: 'PUT',
      url: '/api/dashboard/knowledge-base',
      headers,
      payload: { content: '## What we offer' },
    });
    assert.equal(emptied.statusCode, 200);
    const emptyRead = await app.inject({
      method: 'GET',
      url: '/api/dashboard/knowledge-base',
      headers,
    });
    assert.deepEqual(emptyRead.json(), {
      content: '## What we offer',
      whatWeOfferEmpty: true,
    });

    await app.inject({
      method: 'PUT',
      url: '/api/dashboard/knowledge-base',
      headers,
      payload: { content: whatWeOfferContent },
    });

    const gapList = await app.inject({
      method: 'GET',
      url: '/api/dashboard/knowledge-gaps',
      headers,
    });
    assert.equal(gapList.statusCode, 200);
    assert.equal(gapList.json<{ gaps: BusinessKnowledgeGap[] }>().gaps[0]?.occurrences, 3);

    const resolved = await app.inject({
      method: 'POST',
      url: `/api/dashboard/knowledge-gaps/${gaps[0]?.id}/fact`,
      headers,
      payload: {
        section: 'Products',
        status: 'needs_team',
        content: 'Confirm offline transaction support with the team.',
      },
    });
    assert.equal(resolved.statusCode, 200);
    assert.match(resolved.json<{ content: string }>().content, /\[NEEDS TEAM\]/);
    assert.match(content, /\[NEEDS TEAM\] Confirm offline transaction support with the team/);
    assert.deepEqual(gaps, []);
  } finally {
    await app.close();
    config.dashboardToken = originalToken;
  }
});
