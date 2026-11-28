import { randomBytes } from 'node:crypto';
import { google } from 'googleapis';
import type { OAuth2Client } from 'google-auth-library';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import {
  EncryptedGoogleTokenStore,
  type GoogleStoredCredentials,
  type GoogleTokenStore,
} from './google-token-store.js';
import { GoogleCredentialManager } from './google-auth/credential-manager.js';
import {
  GoogleAuthError,
  GOOGLE_SCOPES,
  type GoogleOAuthTokenSet,
  type OAuthClientFactory,
} from './google-auth/types.js';
import {
  assertRequiredGoogleScopes,
  googleErrorMetadata,
  googleExpiryTimestamp,
  googleStatesMatch,
  parseGoogleScopes,
} from './google-auth/utils.js';

export { GoogleAuthError, GOOGLE_SCOPES } from './google-auth/types.js';
export type { GoogleAuthErrorCode } from './google-auth/types.js';

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

export class GoogleAuthService {
  private readonly credentials: GoogleCredentialManager;

  constructor(
    private readonly createOAuthClient: OAuthClientFactory = () => {
      if (!config.googleClientId || !config.googleClientSecret) {
        throw new GoogleAuthError(
          'GOOGLE_AUTH_NOT_CONFIGURED',
          'Google OAuth client has not been configured.',
        );
      }
      return new google.auth.OAuth2(
        config.googleClientId,
        config.googleClientSecret,
        config.googleRedirectUri,
      );
    },
    refreshToken = config.googleRefreshToken,
    tokenStore: GoogleTokenStore = new EncryptedGoogleTokenStore(),
  ) {
    this.credentials = new GoogleCredentialManager(
      this.createOAuthClient,
      refreshToken,
      tokenStore,
    );
  }

  buildAuthUrl(state = randomBytes(32).toString('base64url')) {
    const oauth2Client = this.createOAuthClient();
    return oauth2Client.generateAuthUrl({
      access_type: 'offline',
      ...(this.credentials.getRefreshToken().trim() ? {} : { prompt: 'consent' }),
      include_granted_scopes: true,
      state,
      scope: [...GOOGLE_SCOPES],
    });
  }

  async beginAuthorization() {
    await this.credentials.loadStoredCredentials(true);
    const state = randomBytes(32).toString('base64url');
    return { state, authUrl: this.buildAuthUrl(state) };
  }

  async completeAuthorization(input: {
    code: string;
    state: string;
    cookieState?: string;
  }) {
    this.validateAuthorizationState(input.state, input.cookieState);
    await this.credentials.loadStoredCredentials(true);

    const requestId = randomBytes(16).toString('hex');
    const startedAt = Date.now();
    logger.info(
      { requestId, operation: 'oauth.token_exchange', endpoint: TOKEN_ENDPOINT },
      'Google OAuth token request started',
    );

    let tokens: GoogleOAuthTokenSet;
    try {
      const { tokens: receivedTokens } = await this.createOAuthClient().getToken(input.code);
      tokens = receivedTokens;
    } catch (error) {
      logger.error(
        {
          requestId,
          operation: 'oauth.token_exchange',
          endpoint: TOKEN_ENDPOINT,
          durationMs: Date.now() - startedAt,
          ...googleErrorMetadata(error),
        },
        'Google OAuth token request failed',
      );
      throw new GoogleAuthError(
        'GOOGLE_TOKEN_EXCHANGE_FAILED',
        'Google authorization could not be completed.',
      );
    }

    const scopes = parseGoogleScopes(tokens.scope);
    const existingCredentials = this.credentials.getCredentials();
    const refreshToken = tokens.refresh_token?.trim() ||
      existingCredentials?.refreshToken || this.credentials.getRefreshToken();
    if (!tokens.access_token || !refreshToken) {
      logger.error(
        {
          requestId,
          operation: 'oauth.token_exchange',
          endpoint: TOKEN_ENDPOINT,
          durationMs: Date.now() - startedAt,
          reason: tokens.access_token ? 'refresh_token_missing' : 'access_token_missing',
          scopesGranted: scopes.length,
        },
        'Google OAuth token request returned incomplete credentials',
      );
      throw new GoogleAuthError(
        'GOOGLE_TOKEN_EXCHANGE_FAILED',
        'Google did not provide usable access credentials. Reauthorize with offline access.',
      );
    }
    try {
      assertRequiredGoogleScopes(scopes);
    } catch (error) {
      logger.error(
        {
          requestId,
          operation: 'oauth.token_exchange',
          endpoint: TOKEN_ENDPOINT,
          durationMs: Date.now() - startedAt,
          reason: 'required_scope_missing',
          scopesGranted: scopes.length,
        },
        'Google OAuth token request returned insufficient permissions',
      );
      throw error;
    }

    const storedCredentials: GoogleStoredCredentials = {
      accessToken: tokens.access_token,
      refreshToken,
      expiresAt: googleExpiryTimestamp(tokens.expiry_date),
      scopes,
      tokenType: tokens.token_type ?? 'Bearer',
    };
    await this.credentials.saveStoredCredentials(storedCredentials);
    this.credentials.setStoredCredentials(storedCredentials);

    logger.info(
      {
        requestId,
        operation: 'oauth.token_exchange',
        endpoint: TOKEN_ENDPOINT,
        durationMs: Date.now() - startedAt,
        scopesGranted: scopes.length,
        refreshTokenReceived: Boolean(tokens.refresh_token),
        refreshTokenPreserved: !tokens.refresh_token,
      },
      'Google OAuth authorization completed',
    );
    return { connected: true };
  }

  validateAuthorizationState(state: string | undefined, cookieState: string | undefined) {
    if (!state || !cookieState || !googleStatesMatch(state, cookieState)) {
      throw new GoogleAuthError(
        'GOOGLE_OAUTH_STATE_INVALID',
        'Google authorization state is missing, expired, or invalid.',
      );
    }
  }

  async getAuthenticatedGoogleClient() {
    return this.credentials.getAuthenticatedGoogleClient();
  }
}

export { GoogleAuthService as GoogleIntegrationService };
