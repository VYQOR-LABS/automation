import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { GoogleAuthError, GOOGLE_SCOPES } from '../../modules/google/google.service.js';
import { customerConversationKey } from '../../modules/conversation/conversation-memory.service.js';
import { getGoogleRequestUrl } from '../../modules/google/google-api-logger.js';
import { googleFailure, getOAuthStateCookie, buildOAuthStateCookie } from './shared.js';
import { holdModelFailureForHuman } from './model-failure.js';
import type { AppRouteContext } from './types.js';

export async function registerWhatsAppWebhookRoutes(api: FastifyInstance, context: AppRouteContext) {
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
    actionGateway,
    bookingConversationService,
    conversationMemoryService,
    approvalService,
    toolRegistry,
    validationErrorResponse,
  } = context;
  api.get(
    '/api/webhooks/whatsapp',
    {
      schema: {
        tags: ['WhatsApp'],
        summary: 'Verify the WhatsApp webhook endpoint',
        querystring: {
          type: 'object',
          properties: {
            'hub.mode': { type: 'string' },
            'hub.verify_token': { type: 'string' },
            'hub.challenge': { type: 'string' },
          },
          required: ['hub.mode', 'hub.verify_token', 'hub.challenge'],
        },
        response: {
          200: { type: 'string', description: 'Meta webhook challenge.' },
          403: { type: 'string', description: 'Webhook verification failed.' },
        },
      },
    },
    async (request, reply) => {
      const query = request.query as Record<string, string>;
      if (
        query['hub.mode'] !== 'subscribe' ||
        !whatsappVerifyToken ||
        query['hub.verify_token'] !== whatsappVerifyToken
      ) {
        return reply.code(403).send('Webhook verification failed.');
      }
      return reply.type('text/plain').send(query['hub.challenge']);
    },
  );

  api.post(
    '/api/webhooks/whatsapp',
    {
      config: { rawBody: true },
      schema: {
        tags: ['WhatsApp'],
        summary: 'Receive a WhatsApp webhook',
        description:
          'Validates the Meta signature and configured receiving WhatsApp business account. Any sender may message the configured business number.',
        headers: {
          type: 'object',
          properties: {
            'x-hub-signature-256': {
              type: 'string',
              description: 'Required WhatsApp HMAC-SHA256 signature header.',
              example: 'sha256=abcdef123456',
            },
          },
        },
        body: {
          type: 'object',
          description: 'WhatsApp Cloud API webhook event payload.',
          additionalProperties: true,
          example: {
            object: 'whatsapp_business_account',
            entry: [{
              changes: [{
                value: {
                  messages: [{
                    from: '15551234567',
                    id: 'wamid.example',
                    timestamp: '1731585600',
                    type: 'text',
                    text: { body: 'Hello Vico' },
                  }],
                },
              }],
            }],
          },
        },
        response: {
          400: validationErrorResponse,
          200: {
            type: 'object',
            description: 'Webhook processing result. A message-less event is acknowledged without an incoming message.',
            properties: {
              status: { type: 'string', enum: ['received', 'no_message_payload'] },
              incoming: {
                type: 'object',
                properties: {
                  from: { type: 'string', example: '15551234567' },
                  type: { type: 'string', example: 'text' },
                  text: { type: 'string', example: 'Hello Vico' },
                  id: { type: 'string', example: 'wamid.example' },
                  timestamp: { type: ['string', 'null'], example: '1731585600' },
                  metadata: { type: ['object', 'null'], additionalProperties: true },
                },
                required: ['from', 'type', 'text', 'id', 'timestamp', 'metadata'],
              },
            },
            required: ['status'],
            examples: [
              {
                status: 'received',
                incoming: {
                  from: '15551234567',
                  type: 'text',
                  text: 'Hello Vico',
                  id: 'wamid.example',
                  timestamp: '1731585600',
                  metadata: null,
                },
              },
              { status: 'no_message_payload' },
            ],
          },
          401: {
            type: 'object',
            description: 'The WhatsApp signature is missing or invalid.',
            properties: { error: { type: 'string', example: 'invalid_webhook_signature' } },
            required: ['error'],
            example: { error: 'invalid_webhook_signature' },
          },
          403: {
            type: 'object',
            description: 'The webhook event targets a different WhatsApp account.',
            additionalProperties: true,
          },
          503: {
            type: 'object',
            description: 'WhatsApp webhook or account-ID configuration is missing.',
            additionalProperties: true,
          },
        },
      },
    },
    async (request, reply) => {
      if (!whatsappWebhookSecret) {
        return reply.code(503).send({ error: 'whatsapp_webhook_secret_not_configured' });
      }
      const signature = request.headers['x-hub-signature-256'];
      const rawBody = request.rawBody;
      if (
        typeof signature !== 'string' ||
        !rawBody ||
        !whatsappService.verifyWebhookSignature(
          Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody),
          signature,
        )
      ) {
        logger.warn('Invalid WhatsApp webhook signature');
        return reply.code(401).send({ error: 'invalid_webhook_signature' });
      }

      const payload = request.body;
      if (!whatsappPhoneNumberId || !whatsappBusinessAccountId) {
        return reply.code(503).send({ error: 'whatsapp_account_ids_not_configured' });
      }
      if (!whatsappService.isConfiguredWebhookTarget(
        payload,
        whatsappPhoneNumberId,
        whatsappBusinessAccountId,
      )) {
        logger.warn('Rejected WhatsApp webhook for a different business account');
        return reply.code(403).send({ error: 'whatsapp_target_mismatch' });
      }
      const incoming = whatsappService.parseIncomingMessage(payload);
      if (!incoming) {
        return { status: 'no_message_payload' };
      }

      logger.info(
        {
          messageId: incoming.id,
          messageType: incoming.type,
          contentLength: incoming.text.length,
        },
        'Signed WhatsApp webhook message received',
      );
      if (incoming.text.trim()) {
        const ownerUserId = await requireAppOwnerUserId();
        const conversationKey = customerConversationKey(incoming.from);
        const conversation = await conversationMemoryService.prepareCustomerTurn(
          ownerUserId,
          conversationKey,
        );
        const timestamp = incoming.timestamp && /^\d+$/.test(incoming.timestamp)
          ? Number(incoming.timestamp) * 1000
          : undefined;
        const receivedAt = timestamp === undefined ? undefined : new Date(timestamp);
        try {
          const booking = await bookingConversationService.handleMessage({
            ownerUserId,
            senderPhone: incoming.from,
            message: incoming.text,
            messageId: incoming.id,
            ...(receivedAt && Number.isFinite(receivedAt.getTime())
              ? { receivedAt: receivedAt.toISOString() }
              : {}),
          });
          if (booking.handled && booking.response) {
            await actionGateway.sendBookingWhatsAppMessage({
              to: incoming.from,
              text: booking.response,
              conversationKey,
            }, () => whatsappService.sendTextMessage(incoming.from, booking.response!));
            if (!booking.duplicate) {
              await conversationMemoryService.saveCustomerTurn({
                ownerUserId,
                conversationKey,
                customerMessage: incoming.text,
                assistantReply: booking.response,
              });
            }
          } else {
            const result = await aiOrchestrator.process({
              userId: ownerUserId,
              phone: incoming.from,
              message: incoming.text,
              flowId: incoming.id,
              conversationKey,
              conversationHistory: conversation.history,
              conversationSummary: conversation.summary,
            });
            if (typeof result.response === 'string') {
              await conversationMemoryService.saveCustomerTurn({
                ownerUserId,
                conversationKey,
                customerMessage: incoming.text,
                assistantReply: result.response,
              });
            }
          }
        } catch (error) {
          if (!await holdModelFailureForHuman({
            error,
            ownerUserId,
            conversationKey,
            customerMessage: incoming.text,
            sender: incoming.from,
            conversationMemoryService,
            whatsappService,
          })) {
            throw error;
          }
        }
      }
      return { status: 'received', incoming };
    }
  );

}
