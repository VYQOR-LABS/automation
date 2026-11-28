import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { GoogleAuthError, GOOGLE_SCOPES } from '../../modules/google/google.service.js';
import { getGoogleRequestUrl } from '../../modules/google/google-api-logger.js';
import { googleFailure, getOAuthStateCookie, buildOAuthStateCookie } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerGoogleOAuthRoutes(api: FastifyInstance, context: AppRouteContext) {
  const {
    whatsappPhoneNumberId,
    whatsappBusinessAccountId,
    whatsappWebhookSecret,
    whatsappVerifyToken,
    requireAppOwnerUserId,
    messagingService,
    aiOrchestrator,
    googleAuthService,
    calendarService,
    gmailService,
    whatsappService,
    approvalService,
    toolRegistry,
    validationErrorResponse,
  } = context;
  const googleConnectHandler = async (_request: FastifyRequest, reply: FastifyReply) => {
    const { state, authUrl } = await googleAuthService.beginAuthorization();
    reply.header(
      'set-cookie',
      buildOAuthStateCookie(state, config.nodeEnv === 'production'),
    );
    logger.info(
      {
        operation: 'oauth.authorization_url',
        scopeCount: GOOGLE_SCOPES.length,
        offlineAccess: true,
      },
      'Google OAuth connection started',
    );
    return { authUrl };
  };

  const connectRouteSchema = {
    tags: ['Google'],
    summary: 'Connect Vico AI’s Google account',
    description:
      'Starts offline Google OAuth authorization. Complete the Google consent flow in the same browser so its short-lived HttpOnly state cookie is sent to the callback. An existing Google connection cannot be silently replaced.',
    response: {
      200: {
        type: 'object',
        properties: {
          authUrl: {
            type: 'string',
            format: 'uri',
            description: 'Open this URL to authorize Vico AI’s single Google account.',
          },
        },
        required: ['authUrl'],
      },
    },
  };

  api.get('/api/google/connect', { schema: connectRouteSchema }, googleConnectHandler);
  api.get('/api/google/auth-url', { schema: connectRouteSchema }, googleConnectHandler);

  const googleOAuthCallbackHandler = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const query = z.object({
      code: z.string().optional(),
      state: z.string().optional(),
      error: z.string().optional(),
    }).parse(request.query);
    const cookieState = getOAuthStateCookie(request);
    reply.header(
      'set-cookie',
      buildOAuthStateCookie('', config.nodeEnv === 'production', true),
    );
    reply
      .header('cache-control', 'no-store, no-cache, must-revalidate, private')
      .header('pragma', 'no-cache')
      .header('referrer-policy', 'no-referrer')
      .header('x-content-type-options', 'nosniff');

    try {
      googleAuthService.validateAuthorizationState(query.state, cookieState);
      if (query.error || !query.code) {
        return reply.code(400).send({
          success: false,
          error: {
            code: query.error === 'access_denied'
              ? 'GOOGLE_CONSENT_DENIED'
              : 'GOOGLE_OAUTH_CODE_MISSING',
            message: query.error === 'access_denied'
              ? 'Google authorization was not granted.'
              : 'Google did not return an authorization code.',
          },
        });
      }

      await googleAuthService.completeAuthorization({
        code: query.code,
        state: query.state!,
        cookieState,
      });
      logger.info(
        {
          operation: 'oauth.callback',
          scopeCount: GOOGLE_SCOPES.length,
        },
        'Google OAuth connection completed',
      );
      return { success: true, message: 'Google account connected.' };
    } catch (error) {
      const failure = googleFailure(error, 'calendar_lookup');
      logger.warn(
        {
          operation: 'oauth.callback',
          code: failure.result.error.code,
          statusCode: failure.statusCode,
        },
        'Google OAuth callback failed',
      );
      return reply.code(failure.statusCode).send({
        success: false,
        error: failure.result.error,
      });
    }
  };

  const googleCallbackOptions = {
    schema: {
      tags: ['Google'],
      summary: 'Complete Google OAuth authorization',
      description:
        'Validates OAuth state, exchanges the code, and persists encrypted credentials before confirming connection. Tokens are never returned.',
      querystring: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'One-time Google authorization code.' },
          state: { type: 'string', description: 'OAuth state returned by Google.' },
          error: { type: 'string', description: 'OAuth consent error, if any.' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            message: { type: 'string' },
          },
          required: ['success', 'message'],
        },
        400: { type: 'object', additionalProperties: true },
        403: { type: 'object', additionalProperties: true },
        409: { type: 'object', additionalProperties: true },
        502: { type: 'object', additionalProperties: true },
      },
    },
  };
  api.get('/google/redirect', googleCallbackOptions, googleOAuthCallbackHandler);
  api.get('/api/google/callback', googleCallbackOptions, googleOAuthCallbackHandler);

}
