import { timingSafeEqual } from 'node:crypto';
import { config } from '../../../config.js';
import { GoogleAuthError, GOOGLE_SCOPES } from './types.js';

export function googleExpiryTimestamp(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function assertRequiredGoogleScopes(scopes: readonly string[]) {
  const granted = new Set(scopes);
  if (!GOOGLE_SCOPES.every((scope) => granted.has(scope))) {
    throw new GoogleAuthError(
      'GOOGLE_MISSING_PERMISSIONS',
      'The connected Google account is missing one or more required permissions. Reconnect the account.',
    );
  }
}

export function parseGoogleScopes(scope: string | null | undefined) {
  return scope?.split(/\s+/).filter(Boolean) ?? [];
}

export function googleStatesMatch(state: string, cookieState: string) {
  const provided = Buffer.from(state);
  const stored = Buffer.from(cookieState);
  return provided.length === stored.length && timingSafeEqual(provided, stored);
}

export function isInvalidGoogleGrant(error: unknown) {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const properties = error as {
    response?: { data?: { error?: unknown } | null } | null;
    message?: unknown;
  };
  return properties.response?.data?.error === 'invalid_grant' ||
    typeof properties.message === 'string' &&
    properties.message.includes('invalid_grant');
}

export function googleErrorMetadata(error: unknown) {
  if (typeof error !== 'object' || error === null) {
    return { errorType: typeof error };
  }
  const properties = error as {
    code?: unknown;
    response?: {
      status?: unknown;
      data?: { error?: unknown } | null;
    } | null;
  };
  const oauthErrorCode = properties.response?.data?.error;
  return {
    errorType: error instanceof Error ? error.name : 'UnknownError',
    ...(typeof properties.response?.status === 'number'
      ? { statusCode: properties.response.status }
      : {}),
    ...(typeof properties.code === 'string'
      ? { errorCode: properties.code }
      : {}),
    ...(typeof oauthErrorCode === 'string' && /^[a-z0-9_-]{1,64}$/i.test(oauthErrorCode)
      ? { oauthErrorCode }
      : {}),
  };
}

export function safeGoogleDatabaseErrorMessage(error: unknown, sensitiveValues: string[]) {
  if (!(error instanceof Error)) {
    return 'Unknown database error.';
  }
  const messages: string[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const properties = current as Error & { code?: unknown; cause?: unknown };
    const code = typeof properties.code === 'string'
      ? ` (${properties.code})`
      : '';
    messages.push(`${current.name}${code}: ${current.message}`);
    current = properties.cause;
  }

  let message = messages.join(' <- caused by ')
    .replace(/\nparams:[\s\S]*/i, '\nparams: [redacted]');
  for (const value of sensitiveValues.filter(Boolean).sort((a, b) => b.length - a.length)) {
    message = message.replaceAll(value, '[redacted]');
  }
  return message.replace(/Bearer\s+\S+/gi, '******');
}
