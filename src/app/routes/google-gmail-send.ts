import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { googleFailure } from './shared.js';
import type { AppRouteContext } from './types.js';

export async function registerGoogleGmailSendRoute(api: FastifyInstance, context: AppRouteContext) {
  const {
    requireAppOwnerUserId,
    gmailService,
    validationErrorResponse,
  } = context;
  api.post(
    '/api/google/gmail/send',
    {
      schema: {
        tags: ['Google'],
        summary: 'Write and send an email with Gmail',
        description:
          'Sends plain text through Gmail using existing server-side validation and approval policies. Pending or blocked approval never means the email was sent.',
        body: {
          type: 'object',
          properties: {
            to: { type: 'string', minLength: 1, maxLength: 2048, description: 'Comma-separated recipient email addresses.' },
            cc: { type: 'string', maxLength: 2048 },
            bcc: { type: 'string', maxLength: 2048 },
            subject: { type: 'string', minLength: 1, maxLength: 998 },
            body: { type: 'string', minLength: 1, maxLength: 1000000 },
          },
          required: ['to', 'subject', 'body'],
          additionalProperties: false,
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean', example: true },
              status: { type: 'string', example: 'sent' },
              messageId: { type: 'string' },
              threadId: { type: 'string' },
            },
            required: ['success', 'status'],
          },
          202: {
            type: 'object',
            properties: {
              success: { type: 'boolean', example: false },
              status: { type: 'string', example: 'pending' },
              approvalRequired: { type: 'boolean', example: true },
              approvalId: { type: 'string' },
              approvalEndpoint: { type: 'string' },
              message: { type: 'string' },
            },
            required: ['success', 'status', 'approvalRequired', 'message'],
          },
          400: validationErrorResponse,
          403: { type: 'object', additionalProperties: true },
          401: { type: 'object', additionalProperties: true },
          502: { type: 'object', additionalProperties: true },
        },
      },
    },
    async (request, reply) => {
      const recipientList = z.string().max(2048).refine((value) => value.split(',').every((address) =>
        /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(address.trim())));
      const email = z.object({
        to: recipientList,
        cc: recipientList.optional(),
        bcc: recipientList.optional(),
        subject: z.string().trim().min(1).max(998).refine((value) => !/[\r\n]/.test(value)),
        body: z.string().trim().min(1).max(1_000_000),
      }).strict().parse(request.body);
      try {
        const ownerUserId = await requireAppOwnerUserId();
        const result = await gmailService.sendMessage(email, ownerUserId);
        if (typeof result === 'object' && result !== null && 'approved' in result && result.approved === false) {
          const approval = result as { status?: string; approvalId?: string; approvalEndpoint?: string; message?: string };
          const statusCode = approval.status === 'pending' ? 202 : 403;
          return reply.code(statusCode).send({
            success: false,
            status: approval.status ?? 'blocked',
            approvalRequired: true,
            ...(approval.approvalId ? { approvalId: approval.approvalId } : {}),
            ...(approval.approvalEndpoint ? { approvalEndpoint: approval.approvalEndpoint } : {}),
            message: approval.message ?? 'The email was not sent.',
          });
        }
        const sent = result as { id?: string | null; threadId?: string | null };
        return {
          success: true,
          status: 'sent',
          ...(sent.id ? { messageId: sent.id } : {}),
          ...(sent.threadId ? { threadId: sent.threadId } : {}),
        };
      } catch (error) {
        const failure = googleFailure(error, 'gmail_send');
        if (failure.statusCode === 401) return reply.code(401).send(failure.result);
        if (failure.statusCode === 400) return reply.code(400).send(failure.result);
        if (failure.statusCode === 403) return reply.code(403).send(failure.result);
        return reply.code(502).send(failure.result);
      }
    },
  );
}
