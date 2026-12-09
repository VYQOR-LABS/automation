import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { getExecutionDiagnostics } from '../src/dashboard/execution-diagnostics.js';
import {
  ExecutionTraceService,
  sanitizeTracePayload,
} from '../src/modules/observability/execution-trace.service.js';

test('terminal request diagnostics are not overwritten by an earlier recovered stage error', () => {
  const diagnostics = getExecutionDiagnostics({
    status: 'failed',
    events: [
      {
        stage: 'request_planning',
        status: 'failed',
        output: { code: 'PLANNING_INVALID_SCHEMA', message: 'Planner output did not match schema.' },
      },
      {
        stage: 'planning_fallback',
        status: 'completed',
      },
      {
        stage: 'model_output',
        status: 'completed',
      },
      {
        stage: 'request',
        status: 'failed',
        output: {
          failureStage: 'model_output',
          code: 'EXECUTION_FAILED',
          message: '[OMITTED]',
        },
      },
    ],
  });

  assert.equal(diagnostics.failureStage, 'model_output');
  assert.equal(diagnostics.errorCode, 'EXECUTION_FAILED');
  assert.equal(diagnostics.errorMessage, '[OMITTED]');
});

test('dashboard bearer token comparison rejects missing, malformed, and incorrect credentials', () => {
  assert.equal(ExecutionTraceService.tokenMatches('secret-token', 'Bearer secret-token'), true);
  assert.equal(ExecutionTraceService.tokenMatches('secret-token', undefined), false);
  assert.equal(ExecutionTraceService.tokenMatches('secret-token', 'Basic secret-token'), false);
  assert.equal(ExecutionTraceService.tokenMatches('secret-token', 'Bearer other-token'), false);
  assert.equal(ExecutionTraceService.tokenMatches('', 'Bearer secret-token'), false);
});

test('execution traces redact all email addresses and message bodies', () => {
  const value = sanitizeTracePayload({
    access_token: 'oauth-secret',
    from: 'person@example.com',
    contact: 'public@example.test',
    body: 'private email contents',
    message: 'hypothetical customer email body',
    originalQuestion: 'Analyze this private message',
    prompt: '{"snippet":"private snippet","subject":"Project update"}',
  });
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes('oauth-secret'));
  assert.ok(!serialized.includes('person@example.com'));
  assert.ok(!serialized.includes('public@example.test'));
  assert.ok(!serialized.includes('private email contents'));
  assert.ok(!serialized.includes('hypothetical customer email body'));
  assert.ok(!serialized.includes('Analyze this private message'));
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
    assert.match(page.body, /Urgent conversations/);
    assert.match(page.body, /dashboard\.js/);

    const dashboardScript = await app.inject({ method: 'GET', url: '/dashboard.js' });
    assert.equal(dashboardScript.statusCode, 200);
    assert.match(dashboardScript.body, /execution-diagnostics\.js/);
    assert.match(dashboardScript.body, /Verified company facts/);
    assert.match(dashboardScript.body, /Save company facts/);

    const diagnosticsScript = await app.inject({
      method: 'GET',
      url: '/execution-diagnostics.js',
    });
    assert.equal(diagnosticsScript.statusCode, 200);
    assert.match(diagnosticsScript.headers['content-type'] ?? '', /javascript/);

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
