import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppRouteContext } from './types.js';

export async function registerMessageSendRoute(api: FastifyInstance, context: AppRouteContext) {
  const {
    whatsappService,
    validationErrorResponse,
  } = context;
  api.post(
    '/api/messages/send',
    {
      schema: {
        tags: ['Messaging'],
        summary: 'Send a WhatsApp text, template, or Direct Send message',
        description:
          'Sends a regular text message, an approved template, or a Direct Send utility/authentication message. Direct Send requires Meta account eligibility; ineligible accounts should use an approved template. Authentication Direct Send is an alpha feature.',
        body: {
          oneOf: [
            {
              type: 'object',
              properties: {
                to: { type: 'string', minLength: 1, description: 'Recipient phone number in international format.', example: 'PHONE_NUMBER_IN_INTERNATIONAL_FORMAT' },
                text: { type: 'string', minLength: 1, description: 'Text body to send.', example: 'Hello from Vico AI!' },
              },
              required: ['to', 'text'],
              example: { to: 'PHONE_NUMBER_IN_INTERNATIONAL_FORMAT', text: 'Hello there.' },
            },
            {
              type: 'object',
              properties: {
                to: { type: 'string', minLength: 1, description: 'Recipient phone number in international format.', example: 'PHONE_NUMBER_IN_INTERNATIONAL_FORMAT' },
                type: { type: 'string', enum: ['template'], example: 'template' },
                template: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', minLength: 1, example: 'hello_world' },
                    language: {
                      type: 'object',
                      properties: {
                        code: { type: 'string', minLength: 1, example: 'en_US' },
                      },
                      required: ['code'],
                    },
                    components: {
                      type: 'array',
                      items: { type: 'object', additionalProperties: true },
                    },
                  },
                  required: ['name', 'language'],
                },
              },
              required: ['to', 'type', 'template'],
              example: {
                to: 'PHONE_NUMBER_IN_INTERNATIONAL_FORMAT',
                type: 'template',
                template: {
                  name: 'hello_world',
                  language: { code: 'en_US' },
                },
              },
            },
            {
              type: 'object',
              description:
                'Direct Send message. Requires an eligible Meta business account. Utility supports text messages; authentication supports text and interactive OTP messages.',
              properties: {
                messaging_product: {
                  type: 'string',
                  enum: ['whatsapp'],
                  default: 'whatsapp',
                  example: 'whatsapp',
                },
                recipient_type: {
                  type: 'string',
                  enum: ['individual'],
                  example: 'individual',
                },
                to: {
                  type: 'string',
                  minLength: 1,
                  description: 'Recipient phone number in international format.',
                  example: '254791614036',
                },
                type: {
                  type: 'string',
                  enum: ['text', 'interactive'],
                },
                category: {
                  type: 'string',
                  enum: ['utility', 'authentication'],
                  description: 'Direct Send message category.',
                },
                text: {
                  type: 'object',
                  properties: {
                    body: { type: 'string', minLength: 1, example: 'Your order has shipped.' },
                  },
                  required: ['body'],
                },
                interactive: {
                  type: 'object',
                  description: 'Interactive authentication OTP payload supported by Meta.',
                  additionalProperties: true,
                },
                template_name: {
                  type: 'string',
                  minLength: 1,
                  description: 'Optional Direct Send template name for message attribution.',
                },
              },
              required: ['to', 'type', 'category'],
              oneOf: [
                {
                  properties: {
                    type: { const: 'text' },
                    text: { type: 'object' },
                  },
                  required: ['text'],
                },
                {
                  properties: {
                    type: { const: 'interactive' },
                    category: { const: 'authentication' },
                    interactive: { type: 'object' },
                  },
                  required: ['interactive'],
                },
              ],
              example: {
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to: '254791614036',
                type: 'text',
                text: { body: 'Your order has shipped.' },
                category: 'utility',
              },
            },
          ],
          example: {
            to: '254791614036',
            type: 'template',
            template: {
              name: 'hello_world',
              language: { code: 'en_US' },
            },
          },
        },
        response: {
          400: validationErrorResponse,
          200: {
            type: 'object',
            properties: {
              sent: {
                type: 'object',
                description: 'Response returned by the WhatsApp Cloud API.',
                additionalProperties: true,
                example: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.example' }] },
              },
            },
            required: ['sent'],
            example: {
              sent: { messaging_product: 'whatsapp', messages: [{ id: 'wamid.example' }] },
            },
          },
          500: {
            type: 'object',
            description:
              'The send operation failed, credentials are missing, or Meta rejected Direct Send because the business account is not eligible. In that case, send an approved template instead.',
            additionalProperties: true,
            example: { statusCode: 500, error: 'Internal Server Error', message: 'WhatsApp Cloud API credentials are not configured.' },
          },
        },
      },
    },
    async (request) => {
      const data = z.union([
        z.object({
          to: z.string().min(1),
          text: z.string().min(1),
        }),
        z.object({
          to: z.string().min(1),
          type: z.literal('template'),
          template: z.object({
            name: z.string().min(1),
            language: z.object({ code: z.string().min(1) }),
            components: z.array(z.record(z.string(), z.unknown())).optional(),
          }),
        }),
        z.object({
          messaging_product: z.literal('whatsapp').optional(),
          recipient_type: z.literal('individual').optional(),
          to: z.string().min(1),
          category: z.enum(['utility', 'authentication']),
          type: z.enum(['text', 'interactive']),
          text: z.object({ body: z.string().min(1) }).optional(),
          interactive: z.record(z.string(), z.unknown()).optional(),
          template_name: z.string().min(1).optional(),
        }).superRefine((data, context) => {
          if (data.type === 'text' && !data.text) {
            context.addIssue({
              code: 'custom',
              path: ['text'],
              message: 'text.body is required for Direct Send text messages.',
            });
          }
          if (data.type === 'interactive' && !data.interactive) {
            context.addIssue({
              code: 'custom',
              path: ['interactive'],
              message: 'interactive payload is required for Direct Send interactive messages.',
            });
          }
          if (data.type === 'text' && data.interactive) {
            context.addIssue({
              code: 'custom',
              path: ['interactive'],
              message: 'interactive can only be used with type "interactive".',
            });
          }
          if (data.type === 'interactive' && data.text) {
            context.addIssue({
              code: 'custom',
              path: ['text'],
              message: 'text can only be used with type "text".',
            });
          }
        }),
      ]).parse(request.body);

      const sent = 'template' in data
        ? await whatsappService.sendTemplateMessage(data.to, data.template)
        : 'category' in data
          ? await whatsappService.sendDirectMessage(data)
          : await whatsappService.sendTextMessage(data.to, data.text);
      return { sent };
    },
  );

}
