import { randomBytes } from 'node:crypto';
import type { OAuth2Client } from 'google-auth-library';
import { config } from '../../../config.js';
import { logger } from '../../../lib/logger.js';
import type { GoogleStoredCredentials, GoogleTokenStore } from '../google-token-store.js';
import { GoogleAuthError, type OAuthClientFactory } from './types.js';
import { googleErrorMetadata, googleExpiryTimestamp, isInvalidGoogleGrant, parseGoogleScopes, assertRequiredGoogleScopes, safeGoogleDatabaseErrorMessage } from './utils.js';

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

export class GoogleTokenRefresher {
  constructor(
    private readonly createOAuthClient: OAuthClientFactory,
    private readonly tokenStore: GoogleTokenStore,
  ) {}

  async refresh(refreshToken: string, previousCredentials: GoogleStoredCredentials | null) {
    const requestId = randomBytes(16).toString('hex');
    const startedAt = Date.now();
    logger.info(
      {
        requestId,
        operation: 'oauth.refresh_token',
        endpoint: TOKEN_ENDPOINT,
      },
      'Google OAuth refresh-token request started',
    );

    try {
      const client = this.createOAuthClient();
      client.setCredentials({ refresh_token: refreshToken });
      let credentials: OAuth2Client['credentials'];
      try {
        ({ credentials } = await client.refreshAccessToken());
      } catch (error) {
        if (isInvalidGoogleGrant(error)) {
          throw new GoogleAuthError(
            'GOOGLE_AUTHORIZATION_REVOKED',
            'Google authorization was revoked or the refresh token expired. Reauthorize Google.',
          );
        }
        throw error;
      }

      logger.info(
        {
          requestId,
          operation: 'oauth.refresh_token',
          endpoint: TOKEN_ENDPOINT,
          tokenEndpointSucceeded: true,
        },
        'Google OAuth refresh request succeeded',
      );
      if (!credentials.access_token) {
        throw new Error('Google returned no access token during refresh.');
      }
      const tokenInfo = credentials.scope && credentials.expiry_date
        ? undefined
        : await client.getTokenInfo(credentials.access_token);
      const scopes = tokenInfo?.scopes ?? parseGoogleScopes(credentials.scope);
      assertRequiredGoogleScopes(scopes);
      const updatedCredentials: GoogleStoredCredentials = {
        accessToken: credentials.access_token,
        refreshToken: credentials.refresh_token?.trim() || refreshToken,
        expiresAt: googleExpiryTimestamp(credentials.expiry_date ?? tokenInfo?.expiry_date),
        scopes,
        tokenType: credentials.token_type ?? previousCredentials?.tokenType ?? 'Bearer',
      };
      await this.saveStoredCredentials(updatedCredentials);

      logger.info(
        {
          requestId,
          operation: 'oauth.refresh_token',
          endpoint: TOKEN_ENDPOINT,
          durationMs: Date.now() - startedAt,
          scopesGranted: scopes.length,
          refreshTokenRotated: Boolean(credentials.refresh_token),
          tokenEndpointSucceeded: true,
        },
        'Shared Google credentials refreshed and ready for use',
      );
      return { credentials: updatedCredentials, client: this.createClientWithCredentials(updatedCredentials) };
    } catch (error) {
      logger.error(
        {
          requestId,
          operation: 'oauth.refresh_token',
          endpoint: TOKEN_ENDPOINT,
          durationMs: Date.now() - startedAt,
          ...googleErrorMetadata(error),
        },
        'Google OAuth refresh-token request failed',
      );
      if (error instanceof GoogleAuthError) {
        throw error;
      }
      throw new GoogleAuthError(
        'GOOGLE_TOKEN_REFRESH_FAILED',
        'Google access could not be refreshed.',
      );
    }
  }

  async saveStoredCredentials(credentials: GoogleStoredCredentials) {
    try {
      await this.tokenStore.saveSharedCredentials({
        ...credentials,
        refreshToken: credentials.refreshToken ?? undefined,
      });
      logger.info(
        {
          operation: 'oauth.credentials.save',
          credentialSource: 'oauth_token_endpoint',
          accessTokenSaved: true,
          refreshTokenSaved: Boolean(credentials.refreshToken),
        },
        'Google credentials persisted successfully',
      );
    } catch (error) {
      logger.error(
        {
          operation: 'oauth.credentials.save',
          accessTokenSaved: false,
          refreshTokenSaved: false,
          ...googleErrorMetadata(error),
          databaseError: safeGoogleDatabaseErrorMessage(error, [
            credentials.accessToken,
            credentials.refreshToken ?? '',
            config.googleClientSecret,
          ]),
        },
        'Google credentials could not be persisted',
      );
      throw new GoogleAuthError(
        'GOOGLE_TOKEN_PERSISTENCE_FAILED',
        'Google credentials could not be saved. Retry Google authorization.',
      );
    }
  }

  createClientWithCredentials(credentials: GoogleStoredCredentials) {
    const client = this.createOAuthClient();
    client.setCredentials({
      access_token: credentials.accessToken,
      refresh_token: credentials.refreshToken ?? undefined,
      expiry_date: credentials.expiresAt ?? undefined,
      scope: credentials.scopes.join(' '),
      token_type: credentials.tokenType ?? undefined,
    });
    return client;
  }

}
