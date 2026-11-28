import type { OAuth2Client } from 'google-auth-library';

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
] as const;

export type GoogleAuthErrorCode =
  | 'GOOGLE_AUTH_NOT_CONFIGURED'
  | 'GOOGLE_ACCOUNT_NOT_CONNECTED'
  | 'GOOGLE_CREDENTIALS_NOT_FOUND'
  | 'GOOGLE_CREDENTIALS_LOAD_FAILED'
  | 'GOOGLE_TOKEN_DECRYPTION_FAILED'
  | 'GOOGLE_REFRESH_TOKEN_MISSING'
  | 'GOOGLE_TOKEN_PERSISTENCE_FAILED'
  | 'GOOGLE_AUTHORIZATION_REVOKED'
  | 'GOOGLE_MISSING_PERMISSIONS'
  | 'GOOGLE_TOKEN_REFRESH_FAILED'
  | 'GOOGLE_TOKEN_EXCHANGE_FAILED'
  | 'GOOGLE_OAUTH_STATE_INVALID';

export class GoogleAuthError extends Error {
  constructor(readonly code: GoogleAuthErrorCode, message: string) {
    super(message);
    this.name = 'GoogleAuthError';
  }
}

export type GoogleOAuthTokenSet = {
  access_token?: string | null;
  refresh_token?: string | null;
  expiry_date?: number | null;
  scope?: string | null;
  token_type?: string | null;
};

export type OAuthClientFactory = () => OAuth2Client;
