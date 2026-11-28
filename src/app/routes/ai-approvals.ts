import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { GoogleAuthError, GOOGLE_SCOPES } from '../../modules/google/google.service.js';
import { getGoogleRequestUrl } from '../../modules/google/google-api-logger.js';
import { googleFailure, getOAuthStateCookie, buildOAuthStateCookie } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerAiAndApprovalRoutes(api: FastifyInstance, context: AppRouteContext) {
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
    '/api/approvals/:approvalId/decision',
    {
      schema: {
        tags: ['AI'],
        summary: 'Approve or reject a pending action',
        description:
          'Resolves an approval for the configured application owner. Keep this endpoint on a trusted private network because this service does not provide HTTP authentication.',
        params: {
          type: 'object',
          properties: {
            approvalId: { type: 'string', format: 'uuid' },
          },
          required: ['approvalId'],
        },
        body: {
          type: 'object',
          properties: {
            decision: { type: 'string', enum: ['approve', 'reject'] },
          },
          required: ['decision'],
        },
      },
    },
    async (request, reply) => {
      const { approvalId } = z.object({
        approvalId: z.string().uuid(),
      }).parse(request.params);
      const { decision } = z.object({
        decision: z.enum(['approve', 'reject']),
      }).parse(request.body);
      const userId = await requireAppOwnerUserId();

      const result = await approvalService.decide({
        approvalId,
        userId,
        decision,
      });

      if (result.status === 'not_found') {
        return reply.code(404).send({
          status: 'not_found',
          message: 'Approval request was not found.',
        });
      }

      const approvedAction = result.status === 'approved' && result.newlyDecided
        ? result.action
        : undefined;
      const approvedPayload = result.status === 'approved' && result.newlyDecided
        ? result.payload
        : undefined;
      if (
        !approvedAction ||
        !approvedPayload
      ) {
        return {
          approvalId,
          status: result.status,
          executed: false,
          ...(result.message ? { message: result.message } : {}),
        };
      }

      let actionResult: unknown;
      try {
        actionResult = await toolRegistry.execute(approvedAction, {
          ...approvedPayload,
          userId,
        });
      } catch (error) {
        await approvalService.recordExecution({
          approvalId,
          userId,
          actionType: approvedAction,
          payload: approvedPayload,
          success: false,
        });
        throw error;
      }

      await approvalService.recordExecution({
        approvalId,
        userId,
        actionType: approvedAction,
        payload: approvedPayload,
        success: true,
      });

      return {
        approvalId,
        status: result.status,
        executed: true,
        result: actionResult,
      };
    },
  );

  const aiRunSchema = z.object({
    message: z.string().min(1),
  });

  api.post(
    '/api/ai/run',
    {
      schema: {
        tags: ['AI'],
        summary: 'Process a message with Vico AI',
        description:
          'Runs a message through Vico AI using the configured application owner context. Google credentials come from environment configuration or the active OAuth exchange.',
        body: {
          type: 'object',
          properties: {
            message: { type: 'string', minLength: 1, description: 'User message or question for Vico AI.', example: 'What is on my calendar today?' },
          },
          required: ['message'],
          example: { message: 'What is on my calendar today?' },
        },
        response: {
          400: validationErrorResponse,
          200: {
            type: 'object',
            properties: {
              userId: { type: 'string', format: 'uuid', description: 'Configured application owner record ID.' },
              intent: { type: 'string', description: 'Detected tool intent, or general-response.', example: 'calendar_lookup' },
              memoryMatches: {
                type: 'array',
                description: 'Memory entries that matched this request.',
                items: { type: 'object', additionalProperties: true },
                example: [],
              },
              toolResult: {
                description: 'Tool output, an approval request, or null when no tool was selected.',
                anyOf: [
                  { type: 'object', additionalProperties: true },
                  { type: 'null' },
                ],
              },
              availableTools: {
                type: 'array',
                description: 'Tools registered and available to the orchestrator.',
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', example: 'calendar_lookup' },
                    description: { type: 'string', example: 'Inspect the user calendar for upcoming events.' },
                    risk: { type: 'string', enum: ['low', 'medium', 'high'], example: 'low' },
                  },
                  required: ['name', 'description', 'risk'],
                },
              },
              response: { type: 'string', description: 'Generated assistant response.', example: 'You have two events today.' },
              provider: { type: 'string', description: 'Active AI provider.', example: 'ollama' },
              model: { type: 'string', description: 'Configured AI model name.', example: 'phi3' },
              generatedAt: { type: 'string', format: 'date-time' },
            },
            required: ['userId', 'intent', 'memoryMatches', 'toolResult', 'availableTools', 'response', 'provider', 'model', 'generatedAt'],
            example: {
              userId: '00000000-0000-4000-8000-000000000001',
              intent: 'calendar_lookup',
              memoryMatches: [],
              toolResult: { events: [{ summary: 'Project sync' }] },
              availableTools: [
                { name: 'memory_search', description: 'Search user memory for personal facts and context.', risk: 'low' },
                { name: 'calendar_lookup', description: 'Inspect the user calendar for upcoming events.', risk: 'low' },
              ],
              response: 'You have two events today.',
              provider: 'ollama',
              model: 'phi3',
              generatedAt: '2026-11-14T12:00:00.000Z',
            },
          },
          500: {
            type: 'object',
            description: 'AI generation or an upstream integration failed.',
            additionalProperties: true,
            example: {
              statusCode: 500,
              error: 'Internal Server Error',
              message: 'The AI provider could not complete the request.',
            },
          },
        },
      },
    },
    async (request) => {
      const data = aiRunSchema.parse(request.body);
      return aiOrchestrator.process({
        ...data,
        userId: await requireAppOwnerUserId(),
      });
    },
  );
}
