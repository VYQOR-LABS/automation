import { randomBytes } from 'node:crypto';
import type { OAuth2Client } from 'google-auth-library';
import { config } from '../../../config.js';
import { logger } from '../../../lib/logger.js';
import {
  EncryptedGoogleTokenStore,
  GoogleTokenStoreError,
  type GoogleStoredCredentials,
  type GoogleTokenStore,
} from '../google-token-store.js';
import { GoogleAuthError, type OAuthClientFactory } from './types.js';
import { GoogleTokenRefresher } from './token-refresher.js';
import {
  googleErrorMetadata,
  safeGoogleDatabaseErrorMessage,
} from './utils.js';

const REFRESH_EARLY_MS = 60_000;

export class GoogleCredentialManager {
  private credentialsLoadInFlight: Promise<GoogleStoredCredentials | null> | undefined;
  private refreshInFlight: Promise<OAuth2Client> | undefined;
  private authenticatedClient: OAuth2Client | undefined;
  private credentials: GoogleStoredCredentials | null = null;
  private credentialsLoaded = false;
  private refreshToken: string;
  private readonly tokenRefresher: GoogleTokenRefresher;

  constructor(
    private readonly createOAuthClient: OAuthClientFactory,
    refreshToken = config.googleRefreshToken,
    private readonly tokenStore: GoogleTokenStore = new EncryptedGoogleTokenStore(),
  ) {
    this.refreshToken = refreshToken;
    this.tokenRefresher = new GoogleTokenRefresher(createOAuthClient, tokenStore);
  }

  getCredentials() {
    return this.credentials;
  }

  getRefreshToken() {
    return this.refreshToken;
  }

  setStoredCredentials(credentials: GoogleStoredCredentials) {
    this.credentials = credentials;
    this.credentialsLoaded = true;
    this.refreshToken = credentials.refreshToken ?? '';
    this.authenticatedClient = this.createClientWithCredentials(credentials);
  }

  async getAuthenticatedGoogleClient() {
    await this.loadStoredCredentials();
    const authClientConfigured = Boolean(
      config.googleClientId.trim() && config.googleClientSecret.trim(),
    );
    logger.info(
      {
        operation: 'oauth.credentials.get',
        authClientConfigured,
        sharedIntegrationAccountFound: Boolean(this.credentials),
        oauthTokenRecordFound: Boolean(this.credentials),
        refreshTokenPresent: Boolean(this.refreshToken.trim()),
        authenticatedClientPresent: Boolean(this.authenticatedClient),
        inMemoryCredentialsPresent: Boolean(this.credentials),
      },
      'Shared Google credentials lookup started',
    );
    if (this.credentials?.accessToken) {
      const accessTokenValid = this.credentials.expiresAt !== null &&
        this.credentials.expiresAt > Date.now() + REFRESH_EARLY_MS;
      logger.info(
        {
          operation: 'oauth.credentials.validity',
          accessTokenValid,
          accessTokenExpiredOrExpiring: !accessTokenValid,
        },
        accessTokenValid
          ? 'Google access token is valid'
          : 'Google access token is expired or approaching expiry',
      );
      if (accessTokenValid) {
        this.authenticatedClient ??= this.createClientWithCredentials(this.credentials);
        logger.info(
          { operation: 'oauth.credentials.client', created: true },
          'Authenticated Google client created successfully',
        );
        return this.authenticatedClient;
      }
    }
    if (!this.refreshToken.trim()) {
      const code = this.credentials
        ? 'GOOGLE_REFRESH_TOKEN_MISSING'
        : 'GOOGLE_ACCOUNT_NOT_CONNECTED';
      logger.error(
        {
          operation: 'oauth.credentials.get',
          failureCode: code,
          failureStage: 'refresh_token_precondition',
          reason: 'refresh_token_missing',
          authClientConfigured,
          refreshTokenPresent: false,
          authenticatedClientPresent: Boolean(this.authenticatedClient),
          inMemoryCredentialsPresent: Boolean(this.credentials),
        },
        'Google credentials unavailable before API request',
      );
      throw new GoogleAuthError(
        code,
        code === 'GOOGLE_REFRESH_TOKEN_MISSING'
          ? 'The stored Google credentials do not include a refresh token. Reauthorize Google.'
          : 'A shared Google account is not connected. Start authorization at GET /api/google/connect.',
      );
    }
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const refresh = this.refreshAndCreateClient();
    this.refreshInFlight = refresh;
    try {
      this.authenticatedClient = await refresh;
      logger.info(
        { operation: 'oauth.credentials.client', created: true },
        'Authenticated Google client created successfully',
      );
      return this.authenticatedClient;
    } finally {
      if (this.refreshInFlight === refresh) {
        this.refreshInFlight = undefined;
      }
    }
  }

  private async refreshAndCreateClient() {
    const refreshed = await this.tokenRefresher.refresh(this.refreshToken, this.credentials);
    this.credentials = refreshed.credentials;
    this.refreshToken = refreshed.credentials.refreshToken ?? '';
    return refreshed.client;
  }

  async saveStoredCredentials(credentials: GoogleStoredCredentials) {
    return this.tokenRefresher.saveStoredCredentials(credentials);
  }

  private createClientWithCredentials(credentials: GoogleStoredCredentials) {
    return this.tokenRefresher.createClientWithCredentials(credentials);
  }

  async loadStoredCredentials(allowMissingTokenRecord = false) {
    if (this.credentialsLoaded) {
      return this.credentials;
    }
    if (this.credentialsLoadInFlight) {
      return this.credentialsLoadInFlight;
    }

    const loading = (async () => {
      const authClientConfigured = Boolean(
        config.googleClientId.trim() && config.googleClientSecret.trim(),
      );
      logger.info(
        {
          operation: 'oauth.credentials.load',
          authClientConfigured,
          configuredRedirectUri: config.googleRedirectUri,
        },
        'Loading shared Google credentials',
      );
      try {
        this.credentials = await this.tokenStore.getSharedCredentials();
        if (this.credentials?.refreshToken) {
          this.refreshToken = this.credentials.refreshToken;
        }
        this.credentialsLoaded = true;
        logger.info(
          {
            operation: 'oauth.credentials.load',
            sharedIntegrationAccountFound: Boolean(this.credentials),
            oauthTokenRecordFound: Boolean(this.credentials),
            refreshTokenPresent: Boolean(this.refreshToken.trim()),
          },
          this.credentials
            ? 'Shared Google credentials loaded'
            : 'No shared Google credentials found',
        );
        return this.credentials;
      } catch (error) {
        if (
          allowMissingTokenRecord &&
          error instanceof GoogleTokenStoreError &&
          error.code === 'GOOGLE_CREDENTIALS_NOT_FOUND'
        ) {
          this.credentials = null;
          this.credentialsLoaded = true;
          logger.warn(
            { operation: 'oauth.credentials.load', failureCode: error.code },
            'No saved Google token record exists; OAuth authorization can create one',
          );
          return null;
        }
        logger.error(
          {
            operation: 'oauth.credentials.load',
            ...googleErrorMetadata(error),
            databaseError: safeGoogleDatabaseErrorMessage(error, [
              config.databaseUrl,
              config.googleClientSecret,
              config.googleRefreshToken,
            ]),
          },
          'Shared Google credentials could not be loaded',
        );
        if (error instanceof GoogleTokenStoreError) {
          throw new GoogleAuthError(error.code, error.message);
        }
        throw new GoogleAuthError(
          'GOOGLE_CREDENTIALS_LOAD_FAILED',
          'Shared Google credentials could not be loaded.',
        );
      }
    })();
    this.credentialsLoadInFlight = loading;
    try {
      return await loading;
    } finally {
      if (this.credentialsLoadInFlight === loading) {
        this.credentialsLoadInFlight = undefined;
      }
    }
  }


}
