import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import {
  ExecutionTraceService,
  sanitizeTracePayload,
} from '../src/modules/observability/execution-trace.service.js';

test('dashboard bearer token comparison rejects missing, malformed, and incorrect credentials', () => {
  assert.equal(ExecutionTraceService.tokenMatches('secret-token', 'Bearer secret-token'), true);
  assert.equal(ExecutionTraceService.tokenMatches('secret-token', undefined), false);
  assert.equal(ExecutionTraceService.tokenMatches('secret-token', 'Basic secret-token'), false);
  assert.equal(ExecutionTraceService.tokenMatches('secret-token', 'Bearer other-token'), false);
  assert.equal(ExecutionTraceService.tokenMatches('', 'Bearer secret-token'), false);
});

test('execution traces redact secrets, email addresses, and message bodies', () => {
  const value = sanitizeTracePayload({
    access_token: 'oauth-secret',
    from: 'person@example.com',
    body: 'private email contents',
    prompt: '{"snippet":"private snippet","subject":"Project update"}',
  });
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes('oauth-secret'));
  assert.ok(!serialized.includes('person@example.com'));
  assert.ok(!serialized.includes('private email contents'));
  assert.ok(!serialized.includes('private snippet'));
  assert.ok(serialized.includes('[REDACTED]'));
  assert.ok(serialized.includes('[EMAIL_REDACTED]'));
  assert.ok(serialized.includes('[OMITTED]'));
  assert.ok(serialized.includes('Project update'));
});

test('dashboard pages are served and execution APIs require the configured token', async () => {
  const app = await buildApp();
  try {
    const page = await app.inject({ method: 'GET', url: '/dashboard' });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Vico Control/);
    assert.match(page.body, /dashboard\.js/);

    const response = await app.inject({
      method: 'GET',
      url: '/api/dashboard/executions',
      headers: { authorization: 'Bearer invalid-token' },
    });
    assert.equal(response.statusCode, config.dashboardToken ? 401 : 503);
  } finally {
    await app.close();
  }
});
