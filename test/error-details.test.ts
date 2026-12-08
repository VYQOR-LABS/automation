import assert from 'node:assert/strict';
import test from 'node:test';
import { getSafeErrorDetails } from '../src/lib/error-details.js';

test('logs useful provider error details while redacting credentials', () => {
  const error = Object.assign(
    new Error('429 rate limit reached for key gsk_1234567890abcdefgh'),
    {
      status: 429,
      code: 'rate_limit_exceeded',
      type: 'requests',
    },
  );

  assert.deepEqual(getSafeErrorDetails(error), {
    errorName: 'Error',
    errorMessage: '429 rate limit reached for key [REDACTED]',
    errorCode: 'rate_limit_exceeded',
    errorType: 'requests',
    statusCode: 429,
  });
});

test('does not emit object properties that are not safe error metadata', () => {
  const error = Object.assign(new Error('Connection refused'), {
    request: { body: 'private prompt' },
    response: { headers: { authorization: 'Bearer sensitive' } },
  });

  assert.deepEqual(getSafeErrorDetails(error), {
    errorName: 'Error',
    errorMessage: 'Connection refused',
  });
});
