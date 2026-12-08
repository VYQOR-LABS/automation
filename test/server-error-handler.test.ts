import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHttpServer } from '../src/app/server.js';

test('reports nested dependency connection failures as a safe 503 response', async (t) => {
  const app = await createHttpServer();
  t.after(() => app.close());
  app.get('/test/dependency-unavailable', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
    });
    throw new Error('Database query failed.', { cause });
  });

  const response = await app.inject({
    method: 'GET',
    url: '/test/dependency-unavailable',
  });
  const body = response.json() as { code?: string; message?: string };

  assert.equal(response.statusCode, 503);
  assert.equal(body.code, 'DEPENDENCY_UNAVAILABLE');
  assert.equal(
    body.message,
    'A required service is temporarily unavailable. Please try again shortly.',
  );
  assert.doesNotMatch(JSON.stringify(body), /ECONNREFUSED|127\.0\.0\.1|Database query failed/);
});
