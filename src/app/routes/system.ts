import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { GoogleAuthError, GOOGLE_SCOPES } from '../../modules/google/google.service.js';
import { getGoogleRequestUrl } from '../../modules/google/google-api-logger.js';
import { googleFailure, getOAuthStateCookie, buildOAuthStateCookie } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerSystemRoutes(api: FastifyInstance, context: AppRouteContext) {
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
  api.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Check service health',
        description: 'Returns the current health status and application identity.',
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string', example: 'ok' },
              app: { type: 'string', example: 'Vico AI' },
              timestamp: { type: 'string', format: 'date-time' },
            },
            required: ['status', 'app', 'timestamp'],
            example: {
              status: 'ok',
              app: 'Vico AI',
              timestamp: '2026-11-14T12:00:00.000Z',
            },
          },
        },
      },
    },
    async () => ({
      status: 'ok',
      app: config.appName,
      timestamp: new Date().toISOString(),
    }),
  );

  api.get(
    '/api/modules',
    {
      schema: {
        tags: ['System'],
        summary: 'List application modules',
        description: 'Lists the functional modules available in this Vico AI backend.',
        response: {
          200: {
            type: 'object',
            properties: {
              modules: {
                type: 'array',
                items: { type: 'string' },
                example: ['messaging', 'whatsapp', 'memory', 'ai'],
              },
            },
            required: ['modules'],
            example: {
              modules: [
                'messaging',
                'whatsapp',
                'memory',
                'ai',
                'calendars',
                'gmail',
                'approval',
                'audit',
              ],
            },
          },
        },
      },
    },
    async () => ({
      modules: [
        'messaging',
        'whatsapp',
        'memory',
        'ai',
        'calendars',
        'gmail',
        'approval',
        'audit',
      ],
    }),
  );

  const ingestMessageSchema = z.object({
    phone: z.string().min(1),
    content: z.string().min(1),
  });

}
