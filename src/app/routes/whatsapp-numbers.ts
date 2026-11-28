import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { GoogleAuthError, GOOGLE_SCOPES } from '../../modules/google/google.service.js';
import { getGoogleRequestUrl } from '../../modules/google/google-api-logger.js';
import { googleFailure, getOAuthStateCookie, buildOAuthStateCookie } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerWhatsAppNumberRoutes(api: FastifyInstance, context: AppRouteContext) {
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
    '/api/whatsapp/phone-numbers',
    {
      schema: {
        tags: ['WhatsApp'],
        summary: 'List WhatsApp business phone numbers',
        description:
          'Gets phone numbers associated with the WhatsApp Business Account configured by WHATSAPP_BUSINESS_ACCOUNT_ID. The optional accountMode filter selects SANDBOX or LIVE numbers.',
        querystring: {
          type: 'object',
          properties: {
            fields: {
              type: 'string',
              minLength: 1,
              description: 'Comma-separated Graph API fields to return.',
              example: 'id,display_phone_number,code_verification_status',
            },
            accountMode: {
              type: 'string',
              enum: ['SANDBOX', 'LIVE'],
              description: 'Filter numbers by account mode.',
              example: 'LIVE',
            },
          },
        },
        response: {
          200: {
            type: 'object',
            description: 'Phone numbers and pagination cursors returned by Meta.',
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', example: '1972385232742141' },
                    verified_name: { type: 'string', example: "John's Cake Shop" },
                    code_verification_status: {
                      type: 'string',
                      enum: ['VERIFIED', 'NOT_VERIFIED'],
                      example: 'VERIFIED',
                    },
                    display_phone_number: {
                      type: 'string',
                      example: '+1 631-555-1111',
                    },
                    quality_rating: { type: 'string', example: 'GREEN' },
                    platform_type: { type: 'string', example: 'CLOUD_API' },
                    throughput: { type: 'object', additionalProperties: true },
                    webhook_configuration: {
                      type: 'object',
                      additionalProperties: true,
                    },
                  },
                  additionalProperties: true,
                },
              },
              paging: { type: 'object', additionalProperties: true },
            },
            required: ['data'],
            additionalProperties: true,
          },
          400: validationErrorResponse,
          500: {
            type: 'object',
            description: 'The Meta Graph API request failed or WhatsApp credentials are missing.',
            additionalProperties: true,
          },
        },
      },
    },
    async (request) => {
      const query = z.object({
        fields: z.string().min(1).optional(),
        accountMode: z.enum(['SANDBOX', 'LIVE']).optional(),
      }).parse(request.query);
      return whatsappService.getPhoneNumbers(query);
    },
  );

  api.get(
    '/api/whatsapp/phone-numbers/:phoneNumberId',
    {
      schema: {
        tags: ['WhatsApp'],
        summary: 'Get WhatsApp phone number metadata',
        description:
          'Gets phone number metadata, including display-name review status and OTP verification status. code_verification_status is VERIFIED or NOT_VERIFIED.',
        params: {
          type: 'object',
          properties: {
            phoneNumberId: {
              type: 'string',
              minLength: 1,
              description: 'WhatsApp business phone number ID.',
              example: '1972385232742141',
            },
          },
          required: ['phoneNumberId'],
        },
        querystring: {
          type: 'object',
          properties: {
            fields: {
              type: 'string',
              minLength: 1,
              description: 'Comma-separated Graph API fields to return.',
              example: 'display_phone_number,name_status,new_name_status,code_verification_status',
            },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string', example: '1972385232742141' },
              display_phone_number: {
                type: 'string',
                example: '+1 631-555-1111',
              },
              last_onboarded_time: {
                type: 'string',
                example: '2023-08-22T19:05:53+0000',
              },
              code_verification_status: {
                type: 'string',
                enum: ['VERIFIED', 'NOT_VERIFIED'],
                example: 'VERIFIED',
              },
              name_status: {
                type: 'string',
                enum: ['APPROVED', 'DECLINED', 'EXPIRED', 'PENDING_REVIEW', 'NONE'],
                example: 'APPROVED',
              },
              new_name_status: {
                type: 'string',
                enum: ['APPROVED', 'DECLINED', 'EXPIRED', 'PENDING_REVIEW', 'NONE'],
                example: 'APPROVED',
              },
            },
            additionalProperties: true,
          },
          400: validationErrorResponse,
          500: {
            type: 'object',
            description: 'The Meta Graph API request failed or WhatsApp credentials are missing.',
            additionalProperties: true,
          },
        },
      },
    },
    async (request) => {
      const params = z.object({ phoneNumberId: z.string().min(1) }).parse(request.params);
      const query = z.object({ fields: z.string().min(1).optional() }).parse(request.query);
      return whatsappService.getPhoneNumber(params.phoneNumberId, query.fields);
    },
  );

  api.post(
    '/api/whatsapp/phone-numbers/:phoneNumberId/register',
    {
      schema: {
        tags: ['WhatsApp'],
        summary: 'Register a WhatsApp phone number',
        description:
          'Registers a verified number for Cloud API use. Call this within 14 days after Embedded Signup; otherwise the number must go through Embedded Signup again. The PIN is the six-digit two-step verification PIN.',
        params: {
          type: 'object',
          properties: {
            phoneNumberId: {
              type: 'string',
              minLength: 1,
              description: 'WhatsApp business phone number ID.',
              example: '1972385232742141',
            },
          },
          required: ['phoneNumberId'],
        },
        body: {
          type: 'object',
          properties: {
            pin: {
              type: 'string',
              pattern: '^\\d{6}$',
              description: 'Six-digit two-step verification PIN.',
              example: '123456',
            },
          },
          required: ['pin'],
        },
        response: {
          200: {
            type: 'object',
            description: 'Registration result returned by Meta.',
            additionalProperties: true,
            example: { success: true },
          },
          400: validationErrorResponse,
          500: {
            type: 'object',
            description: 'Registration failed or WhatsApp credentials are missing.',
            additionalProperties: true,
          },
        },
      },
    },
    async (request) => {
      const params = z.object({ phoneNumberId: z.string().min(1) }).parse(request.params);
      const body = z.object({ pin: z.string().regex(/^\d{6}$/) }).parse(request.body);
      return whatsappService.registerPhoneNumber(params.phoneNumberId, body.pin);
    },
  );

}
