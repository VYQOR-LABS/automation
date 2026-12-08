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
    actionGateway,
    bookingConversationService,
    conversationMemoryService,
    approvalService,
    toolRegistry,
    validationErrorResponse,
  } = context;
  const ingestMessageSchema = z.object({
    phone: z.string().min(1),
    content: z.string().min(1),
    messageId: z.string().min(1).max(255).optional(),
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
            messageId: { type: 'string', minLength: 1, maxLength: 255, description: 'Optional upstream message ID used for webhook idempotency.' },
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
      const ingested = await messagingService.ingestMessage({
        phone: data.phone,
        content: data.content,
      });
      const ownerUserId = await requireAppOwnerUserId();
      const conversationKey = customerConversationKey(data.phone);
      const conversation = await conversationMemoryService.prepareCustomerTurn(
        ownerUserId,
        conversationKey,
      );
      try {
        const booking = await bookingConversationService.handleMessage({
          ownerUserId,
          senderPhone: data.phone,
          message: data.content,
          ...(data.messageId ? { messageId: data.messageId } : {}),
        });
        if (booking.handled) {
          if (booking.response) {
            await actionGateway.sendBookingWhatsAppMessage({
              to: data.phone,
              text: booking.response,
              conversationKey,
            }, () => whatsappService.sendTextMessage(data.phone, booking.response!));
            if (!booking.duplicate) {
              await conversationMemoryService.saveCustomerTurn({
                ownerUserId,
                conversationKey,
                customerMessage: data.content,
                assistantReply: booking.response,
              });
            }
          }
          return {
            ...ingested,
            ai: {
              response: booking.response,
              workflowStatus: booking.pending ? 'pending' : 'completed',
              intent: 'calendar_scheduling',
            },
          };
        }
        const processed = await aiOrchestrator.process({
          userId: ownerUserId,
          phone: data.phone,
          message: data.content,
          flowId: ingested.messageId,
          conversationKey,
          conversationHistory: conversation.history,
          conversationSummary: conversation.summary,
        });
        if (typeof processed.response === 'string') {
          await conversationMemoryService.saveCustomerTurn({
            ownerUserId,
            conversationKey,
            customerMessage: data.content,
            assistantReply: processed.response,
          });
        }
        return { ...ingested, ai: processed };
      } catch (error) {
        if (await holdModelFailureForHuman({
          error,
          ownerUserId,
          conversationKey,
          customerMessage: data.content,
          sender: data.phone,
          conversationMemoryService,
          whatsappService,
        })) {
          return {
            ...ingested,
            ai: { status: 'held_for_human_reply' },
          };
        }
        throw error;
      }
    },
  );

}
