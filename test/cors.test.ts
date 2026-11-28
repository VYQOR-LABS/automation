import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.js';

test('allows CORS from the configured local frontend origin', async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/',
      headers: {
        origin: 'http://127.0.0.1:3000',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    assert.equal(response.statusCode, 204);
    assert.equal(
      response.headers['access-control-allow-origin'],
      'http://127.0.0.1:3000',
    );
    assert.match(
      response.headers['access-control-allow-methods'] ?? '',
      /\bPOST\b/,
    );
  } finally {
    await app.close();
  }
});

test('does not allow CORS from other origins', async () => {
  const app = await buildApp();
  try {
    const response = await app.inject({
      method: 'GET',
      url: '/',
      headers: { origin: 'http://localhost:3000' },
    });

    assert.equal(response.headers['access-control-allow-origin'], undefined);
  } finally {
    await app.close();
  }
});
