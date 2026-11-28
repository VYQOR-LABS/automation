import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { GoogleAuthError, GOOGLE_SCOPES } from '../../modules/google/google.service.js';
import { getGoogleRequestUrl } from '../../modules/google/google-api-logger.js';
import { googleFailure, getOAuthStateCookie, buildOAuthStateCookie } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerMessageIngestRoute(api: FastifyInstance, context: AppRouteContext) {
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
  const ingestMessageSchema = z.object({
    phone: z.string().min(1),
    content: z.string().min(1),
  });
  api.post(
    '/api/messages/ingest',
    {
      config: { rawBody: true },
      schema: {
        tags: ['Messaging'],
        summary: 'Ingest an incoming message',
        description:
          'Accepts a message from any sender only when the request has a valid server HMAC signature.',
        body: {
          type: 'object',
          properties: {
            phone: { type: 'string', minLength: 1, description: 'Sender phone number.', example: '+15551234567' },
            content: { type: 'string', minLength: 1, description: 'Text content of the message.', example: 'What is on my calendar today?' },
          },
          required: ['phone', 'content'],
          example: {
            phone: '+15551234567',
            content: 'What is on my calendar today?',
          },
        },
        response: {
          400: validationErrorResponse,
          401: {
            type: 'object',
            properties: { error: { type: 'string', example: 'invalid_webhook_signature' } },
            required: ['error'],
          },
          403: {
            type: 'object',
            properties: { error: { type: 'string', example: 'unauthorized_sender' } },
            required: ['error'],
          },
          503: {
            type: 'object',
            properties: { error: { type: 'string', example: 'whatsapp_owner_not_configured' } },
            required: ['error'],
          },
          200: {
            type: 'object',
            properties: {
              messageId: { type: 'string', example: 'msg_456' },
              conversationId: { type: 'string', example: 'conv_789' },
              phone: { type: 'string', example: '+15551234567' },
              content: { type: 'string', example: 'What is on my calendar today?' },
              status: { type: 'string', example: 'queued' },
              createdAt: { type: 'string', format: 'date-time' },
            },
            required: ['messageId', 'conversationId', 'phone', 'content', 'status', 'createdAt'],
            example: {
              messageId: 'msg_456',
              conversationId: 'conv_789',
              phone: '+15551234567',
              content: 'What is on my calendar today?',
              status: 'queued',
              createdAt: '2026-11-14T12:00:00.000Z',
            },
          },
        },
      },
    },
    async (request, reply) => {
      const data = ingestMessageSchema.parse(request.body);
      const rawBody = request.rawBody;
      const signature = request.headers['x-hub-signature-256'];
      if (
        !whatsappWebhookSecret ||
        typeof signature !== 'string' ||
        !rawBody ||
        !whatsappService.verifyWebhookSignature(
          Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody),
          signature,
        )
      ) {
        return reply.code(401).send({ error: 'invalid_webhook_signature' });
      }
      logger.info({ contentLength: data.content.length }, 'Ingesting signed WhatsApp message');
      const ingested = await messagingService.ingestMessage(data);
      const ownerUserId = await requireAppOwnerUserId();
      const processed = await aiOrchestrator.process({
        userId: ownerUserId,
        phone: data.phone,
        message: data.content,
        flowId: ingested.messageId,
      });
      return { ...ingested, ai: processed };
    },
  );

}
