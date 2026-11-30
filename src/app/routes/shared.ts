import type { FastifyReply, FastifyRequest } from 'fastify';
import { GoogleAuthError } from '../../modules/google/google.service.js';

export function googleFailure(
  error: unknown,
  tool: 'calendar_lookup' | 'calendar_scheduling_lookup' | 'gmail_search' | 'gmail_send',
) {
  const properties = typeof error === 'object' && error !== null
    ? error as { response?: { status?: unknown } | null }
    : {};
  const status = properties.response?.status;
  if (error instanceof GoogleAuthError) {
    const statusCode = error.code === 'GOOGLE_ACCOUNT_NOT_CONNECTED' ||
      error.code === 'GOOGLE_REFRESH_TOKEN_MISSING'
      ? 401
      : error.code === 'GOOGLE_OAUTH_STATE_INVALID'
        ? 400
        : error.code === 'GOOGLE_AUTH_NOT_CONFIGURED'
          ? 500
          : error.code === 'GOOGLE_MISSING_PERMISSIONS' ||
              error.code === 'GOOGLE_AUTHORIZATION_REVOKED'
            ? 403
            : 502;
    return {
      statusCode,
      result: {
        success: false,
        tool,
        error: {
          code: error.code,
          message: error.message,
        },
      },
    };
  }
  if (status === 401) {
    return {
      statusCode: 401,
      result: {
        success: false,
        tool,
        error: {
          code: 'GOOGLE_AUTHENTICATION_ERROR',
          message: 'Google authorization failed. Reconnect the Google account.',
        },
      },
    };
  }
  if (status === 403) {
    return {
      statusCode: 403,
      result: {
        success: false,
        tool,
        error: {
          code: 'GOOGLE_AUTHORIZATION_ERROR',
          message: 'Google access is missing a required permission.',
        },
      },
    };
  }
  return {
    statusCode: 502,
    result: {
      success: false,
      tool,
      error: {
        code: 'GOOGLE_API_ERROR',
        message: 'Unable to complete the Google API request.',
      },
    },
  };
}

export function getOAuthStateCookie(request: FastifyRequest) {
  const cookie = request.headers.cookie;
  const value = cookie?.split(';')
  .map((part) => part.trim())
  .find((part) => part.startsWith('google_oauth_state='))
  ?.slice('google_oauth_state='.length);
  return value ? decodeURIComponent(value) : undefined;
}

export function buildOAuthStateCookie(state: string, secure: boolean, clear = false) {
  return [
  `google_oauth_state=${clear ? '' : encodeURIComponent(state)}`,
  'Path=/',
  'HttpOnly',
  'SameSite=Lax',
  secure ? 'Secure' : '',
  clear ? 'Max-Age=0' : 'Max-Age=600',
  ].filter(Boolean).join('; ');
}
