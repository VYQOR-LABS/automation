import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppRouteContext } from './types.js';

export async function registerWhatsAppTemplateListRoute(api: FastifyInstance, context: AppRouteContext) {
  const { whatsappService, validationErrorResponse } = context;
  api.get(
    '/api/whatsapp/message-templates',
    {
      schema: {
        tags: ['WhatsApp'],
        summary: 'List WhatsApp message templates',
        description:
          'Lists templates belonging to the WhatsApp Business Account configured by WHATSAPP_BUSINESS_ACCOUNT_ID. Supports field selection, status filtering, page size, and Graph API cursor pagination.',
        querystring: {
          type: 'object',
          properties: {
            fields: {
              type: 'string',
              description: 'Comma-separated template fields.',
              example: 'name,category,status',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 1000,
              description: 'Maximum number of templates in this page.',
              example: 5,
            },
            status: {
              type: 'string',
              enum: ['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL', 'PENDING_DELETION'],
              description: 'Filter by template status.',
              example: 'APPROVED',
            },
            after: {
              type: 'string',
              description: 'Graph API cursor for the next page.',
            },
            before: {
              type: 'string',
              description: 'Graph API cursor for the previous page.',
            },
          },
        },
        response: {
          200: {
            type: 'object',
            description: 'Templates and pagination information returned by Meta.',
            properties: {
              data: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', example: '1387372356726668' },
                    name: { type: 'string', example: 'reservation_confirmation' },
                    language: { type: 'string', example: 'en_US' },
                    category: {
                      type: 'string',
                      enum: ['MARKETING', 'UTILITY', 'AUTHENTICATION'],
                    },
                    status: { type: 'string', example: 'APPROVED' },
                    parameter_format: { type: 'string', example: 'NAMED' },
                    components: {
                      type: 'array',
                      items: { type: 'object', additionalProperties: true },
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
          502: {
            type: 'object',
            description:
              'Meta does not recognize the message_templates edge for the configured WhatsApp Business Account ID. Verify that WHATSAPP_BUSINESS_ACCOUNT_ID is the WABA ID and that the token has whatsapp_business_management access to it.',
            properties: {
              statusCode: { type: 'number', example: 502 },
              error: { type: 'string', example: 'Bad Gateway' },
              code: { type: 'string', example: 'WHATSAPP_GRAPH_API_ERROR' },
              message: { type: 'string' },
              metaCode: { type: 'number', example: 100 },
              fbtraceId: { type: 'string', example: 'AuI8fI1a9aPpliT-CcMFr8h' },
            },
            required: ['statusCode', 'error', 'code', 'message'],
          },
          500: {
            type: 'object',
            description: 'The Meta Graph API request failed or credentials are missing.',
            additionalProperties: true,
          },
        },
      },
    },
    async (request) => {
      const query = z.object({
        fields: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional(),
        status: z.enum([
          'APPROVED',
          'PENDING',
          'REJECTED',
          'PAUSED',
          'DISABLED',
          'IN_APPEAL',
          'PENDING_DELETION',
        ]).optional(),
        after: z.string().min(1).optional(),
        before: z.string().min(1).optional(),
      }).parse(request.query);
      return whatsappService.getMessageTemplates(query);
    },
  );

}
