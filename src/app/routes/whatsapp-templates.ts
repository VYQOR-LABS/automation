import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { GoogleAuthError, GOOGLE_SCOPES } from '../../modules/google/google.service.js';
import { getGoogleRequestUrl } from '../../modules/google/google-api-logger.js';
import { googleFailure, getOAuthStateCookie, buildOAuthStateCookie } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerWhatsAppTemplateRoutes(api: FastifyInstance, context: AppRouteContext) {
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
  api.post(
    '/api/whatsapp/message-templates',
    {
      schema: {
        tags: ['WhatsApp'],
        summary: 'Create a WhatsApp message template',
        description:
          'Submits a template for Meta review to the WhatsApp Business Account configured by WHATSAPP_BUSINESS_ACCOUNT_ID. Names must use lowercase letters, numbers, and underscores (up to 512 characters), and must be unique for each language in the account. Template components are passed through to Meta for validation.',
        body: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              minLength: 1,
              maxLength: 512,
              pattern: '^[a-z0-9_]+$',
              example: 'reservation_confirmation',
            },
            language: { type: 'string', minLength: 1, example: 'en_US' },
            category: {
              type: 'string',
              enum: ['MARKETING', 'UTILITY', 'AUTHENTICATION'],
              example: 'UTILITY',
            },
            parameter_format: {
              type: 'string',
              enum: ['POSITIONAL', 'NAMED'],
              example: 'NAMED',
            },
            components: {
              type: 'array',
              minItems: 1,
              items: { type: 'object', additionalProperties: true },
            },
            allow_category_change: { type: 'boolean' },
            message_send_ttl_seconds: { type: 'integer', minimum: 1 },
          },
          required: ['name', 'language', 'category', 'components'],
          additionalProperties: true,
          example: {
            name: 'reservation_confirmation',
            language: 'en_US',
            category: 'UTILITY',
            parameter_format: 'NAMED',
            components: [
              {
                type: 'BODY',
                text: 'Your reservation for {{guest_count}} at {{time}} is confirmed.',
              },
            ],
          },
        },
        response: {
          200: {
            type: 'object',
            description: 'Template creation result returned by Meta.',
            properties: {
              id: { type: 'string', example: '1387372356726668' },
              status: { type: 'string', example: 'PENDING' },
              category: { type: 'string', example: 'UTILITY' },
            },
            additionalProperties: true,
          },
          400: validationErrorResponse,
          500: {
            type: 'object',
            description: 'Template creation failed or credentials are missing.',
            additionalProperties: true,
          },
        },
      },
    },
    async (request) => {
      const body = z.object({
        name: z.string().min(1).max(512).regex(/^[a-z0-9_]+$/),
        language: z.string().min(1),
        category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']),
        parameter_format: z.enum(['POSITIONAL', 'NAMED']).optional(),
        components: z.array(z.record(z.string(), z.unknown())).min(1),
        allow_category_change: z.boolean().optional(),
        message_send_ttl_seconds: z.number().int().positive().optional(),
      }).passthrough().parse(request.body);
      return whatsappService.createMessageTemplate(body);
    },
  );

  api.post(
    '/api/whatsapp/message-templates/:templateId',
    {
      schema: {
        tags: ['WhatsApp'],
        summary: 'Edit a WhatsApp message template',
        description:
          'Updates a template category, all of its components, and/or its time-to-live. Components are replaced as a whole, not edited individually. Meta permits edits only for APPROVED, REJECTED, or PAUSED templates; an approved template category cannot be changed.',
        params: {
          type: 'object',
          properties: {
            templateId: { type: 'string', minLength: 1, example: '1387372356726668' },
          },
          required: ['templateId'],
        },
        body: {
          type: 'object',
          properties: {
            category: {
              type: 'string',
              enum: ['MARKETING', 'UTILITY', 'AUTHENTICATION'],
              example: 'MARKETING',
            },
            components: {
              type: 'array',
              minItems: 1,
              items: { type: 'object', additionalProperties: true },
              description: 'Replaces the complete component list.',
            },
            message_send_ttl_seconds: { type: 'integer', minimum: 1 },
          },
          minProperties: 1,
          additionalProperties: false,
          example: { category: 'MARKETING' },
        },
        response: {
          200: {
            type: 'object',
            description: 'Template update result returned by Meta.',
            properties: { success: { type: 'boolean', example: true } },
            additionalProperties: true,
          },
          400: validationErrorResponse,
          500: {
            type: 'object',
            description: 'Template update failed or credentials are missing.',
            additionalProperties: true,
          },
        },
      },
    },
    async (request) => {
      const params = z.object({ templateId: z.string().min(1) }).parse(request.params);
      const body = z.object({
        category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']).optional(),
        components: z.array(z.record(z.string(), z.unknown())).min(1).optional(),
        message_send_ttl_seconds: z.number().int().positive().optional(),
      }).strict().refine(
        (value) => Object.values(value).some((item) => item !== undefined),
        'At least one template field must be provided.',
      ).parse(request.body);
      return whatsappService.editMessageTemplate(params.templateId, body);
    },
  );

  api.delete(
    '/api/whatsapp/message-templates',
    {
      schema: {
        tags: ['WhatsApp'],
        summary: 'Delete WhatsApp message templates',
        description:
          'Deletes templates from the WhatsApp Business Account configured by WHATSAPP_BUSINESS_ACCOUNT_ID. Deletes by name, by a matching template ID and name, or by up to 100 template IDs. Deleting by name removes every language variant with that name. Bulk IDs cannot be combined with name or a single ID. Requires the whatsapp_business_management permission.',
        querystring: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              minLength: 1,
              description: 'Template name; deletes all language variants with this name unless hsmId is also specified.',
              example: 'order_confirmation',
            },
            hsmId: {
              type: 'string',
              minLength: 1,
              description: 'Template ID. Must be used together with name.',
              example: '1407680676729941',
            },
            hsmIds: {
              type: 'string',
              description: 'Comma-separated template IDs, up to 100.',
              example: '1387372356726668,1304694804498707',
            },
          },
        },
        response: {
          200: {
            type: 'object',
            description: 'Deletion result returned by Meta.',
            properties: { success: { type: 'boolean', example: true } },
            additionalProperties: true,
          },
          400: validationErrorResponse,
          500: {
            type: 'object',
            description: 'Template deletion failed or credentials are missing.',
            additionalProperties: true,
          },
        },
      },
    },
    async (request, reply) => {
      const querySchema = z.object({
        name: z.string().min(1).optional(),
        hsmId: z.string().min(1).optional(),
        hsmIds: z.string().min(1).optional(),
      }).strict().superRefine((value, context) => {
        if (value.hsmIds) {
          if (value.name || value.hsmId) {
            context.addIssue({
              code: 'custom',
              message: 'hsmIds cannot be combined with name or hsmId.',
            });
          }
          const ids = value.hsmIds.split(',').map((id) => id.trim());
          if (ids.length > 100 || ids.some((id) => !id)) {
            context.addIssue({
              code: 'custom',
              message: 'hsmIds must contain between 1 and 100 non-empty IDs.',
            });
          }
        } else if (!value.name) {
          context.addIssue({
            code: 'custom',
            message: 'Provide name or hsmIds to identify templates to delete.',
          });
        }
        if (value.hsmId && !value.name) {
          context.addIssue({
            code: 'custom',
            message: 'hsmId must be used together with name.',
          });
        }
      });
      const parsedQuery = querySchema.safeParse(request.query);
      if (!parsedQuery.success) {
        return reply.code(400).send({
          statusCode: 400,
          code: 'FST_ERR_VALIDATION',
          error: 'Bad Request',
          message: parsedQuery.error.issues.map((issue) => issue.message).join('; '),
        });
      }
      const query = parsedQuery.data;

      return whatsappService.deleteMessageTemplates({
        name: query.name,
        hsmId: query.hsmId,
        hsmIds: query.hsmIds?.split(',').map((id) => id.trim()),
      });
    },
  );

}
