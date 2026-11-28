import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { googleFailure } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerGoogleGmailReadRoute(api: FastifyInstance, context: AppRouteContext) {
  const {
    requireAppOwnerUserId,
    gmailService,
    validationErrorResponse,
  } = context;
  api.get(
    '/api/google/gmail/messages',
    {
      schema: {
        tags: ['Google'],
        summary: 'Search and check Gmail messages',
        description:
          'Searches the configured Google account and optionally returns full plain-text bodies. Protect this private endpoint behind an authentication boundary.',
        querystring: {
          type: 'object',
          properties: {
            q: { type: 'string', maxLength: 500, default: 'in:inbox' },
            maxResults: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
            includeBody: { type: 'boolean', default: false },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', example: true },
              tool: { type: 'string', example: 'gmail_search' },
              data: {
                type: 'object',
                properties: {
                  messages: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        threadId: { type: 'string' },
                        from: { type: 'string' },
                        to: { type: 'string' },
                        subject: { type: 'string' },
                        date: { type: 'string' },
                        snippet: { type: 'string' },
                        body: { type: 'string' },
                      },
                      additionalProperties: true,
                    },
                  },
                },
                required: ['messages'],
              },
            },
            required: ['success', 'tool', 'data'],
          },
          400: validationErrorResponse,
          401: { type: 'object', additionalProperties: true },
          502: { type: 'object', additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const query = z.object({
        q: z.string().max(500).default('in:inbox'),
        maxResults: z.coerce.number().int().min(1).max(10).default(5),
        includeBody: z.preprocess((value) => value === true || value === 'true', z.boolean()).default(false),
      }).parse(request.query);
      try {
        await requireAppOwnerUserId();
        const matches = await gmailService.listMessages(query.q, query.maxResults);
        const messages = await Promise.all(matches
          .filter((match): match is typeof match & { id: string } => typeof match.id === 'string' && match.id.length > 0)
          .map(async ({ id }) => {
            const message = await gmailService.getMessage(id, query.includeBody);
            return {
              id: message.id,
              threadId: message.threadId,
              from: message.from,
              to: message.to,
              subject: message.subject,
              date: message.date,
              snippet: message.snippet,
              ...(query.includeBody && message.body !== undefined ? { body: message.body } : {}),
            };
          }));
        return { success: true, tool: 'gmail_search', data: { messages } };
      } catch (error) {
        const failure = googleFailure(error, 'gmail_search');
        if (failure.statusCode === 401) return reply.code(401).send(failure.result);
        if (failure.statusCode === 400) return reply.code(400).send(failure.result);
        return reply.code(502).send(failure.result);
      }
    },
  );

}
