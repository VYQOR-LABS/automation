
import { randomBytes } from 'node:crypto';
import { Agent as HttpsAgent } from 'node:https';
import { request as httpsRequest } from 'node:https';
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
const TOKEN_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Exchanges the authorization code using native Node HTTPS.
 *
 * Explicit IPv4 selection avoids the connection behaviour that was
 * causing the Google OAuth token request to time out.
 */
function exchangeGoogleAuthorizationCode(
  code: string,
): Promise<GoogleOAuthTokenSet> {
  if (!config.googleClientId || !config.googleClientSecret) {
    return Promise.reject(
      new GoogleAuthError(
        'GOOGLE_AUTH_NOT_CONFIGURED',
        'Google OAuth client has not been configured.',
      ),
    );
  }

  const body = new URLSearchParams({
    code,
    client_id: config.googleClientId,
    client_secret: config.googleClientSecret,
    redirect_uri: config.googleRedirectUri,
    grant_type: 'authorization_code',
  }).toString();

  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      TOKEN_ENDPOINT,
      {
        method: 'POST',
        family: 4,
        timeout: TOKEN_REQUEST_TIMEOUT_MS,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (response) => {
        let responseBody = '';

        response.setEncoding('utf8');

        response.on('data', (chunk: string) => {
          responseBody += chunk;
        });

        response.on('end', () => {
          let payload: Record<string, unknown>;

          try {
            payload = JSON.parse(responseBody) as Record<string, unknown>;
          } catch {
            reject(
              new Error(
                `Google token endpoint returned invalid JSON (HTTP ${response.statusCode}).`,
              ),
            );
            return;
          }

          const statusCode = response.statusCode ?? 0;

          if (statusCode < 200 || statusCode >= 300) {
            const description =
              typeof payload.error_description === 'string'
                ? payload.error_description
                : typeof payload.error === 'string'
                  ? payload.error
                  : 'Unknown Google OAuth error';

            reject(
              new Error(
                `Google token exchange failed (HTTP ${statusCode}): ${description}`,
              ),
            );
            return;
          }

          resolve(payload as GoogleOAuthTokenSet);
        });

        response.on('error', reject);
      },
    );

    request.on('error', reject);

    request.setTimeout(TOKEN_REQUEST_TIMEOUT_MS, () => {
      request.destroy(
        new Error(
          `Google OAuth token request timed out after ${TOKEN_REQUEST_TIMEOUT_MS}ms.`,
        ),
      );
    });

    request.end(body);
  });
}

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

      return new google.auth.OAuth2({
        clientId: config.googleClientId,
        clientSecret: config.googleClientSecret,
        redirectUri: config.googleRedirectUri,
        transporterOptions: {
          timeout: TOKEN_REQUEST_TIMEOUT_MS,
          agent: new HttpsAgent({ family: 4 }),
        },
      });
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

    return {
      state,
      authUrl: this.buildAuthUrl(state),
    };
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
      {
        requestId,
        operation: 'oauth.token_exchange',
        endpoint: TOKEN_ENDPOINT,
      },
      'Google OAuth token request started',
    );

    let tokens: GoogleOAuthTokenSet;

    try {
      const oauth2Client = this.createOAuthClient();

      const receivedTokens = await exchangeGoogleAuthorizationCode(
        input.code,
      );

      oauth2Client.setCredentials({
        access_token: receivedTokens.access_token ?? undefined,
        refresh_token: receivedTokens.refresh_token ?? undefined,
        expiry_date: receivedTokens.expiry_date ?? undefined,
        scope: receivedTokens.scope ?? undefined,
        token_type: receivedTokens.token_type ?? undefined,
      });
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

    const refreshToken =
      tokens.refresh_token?.trim() ||
      existingCredentials?.refreshToken ||
      this.credentials.getRefreshToken();

    if (!tokens.access_token || !refreshToken) {
      logger.error(
        {
          requestId,
          operation: 'oauth.token_exchange',
          endpoint: TOKEN_ENDPOINT,
          durationMs: Date.now() - startedAt,
          reason: tokens.access_token
            ? 'refresh_token_missing'
            : 'access_token_missing',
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

  validateAuthorizationState(
    state: string | undefined,
    cookieState: string | undefined,
  ) {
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
