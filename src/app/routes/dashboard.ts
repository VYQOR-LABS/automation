import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { getSafeErrorDetails } from '../../lib/error-details.js';
import { logger } from '../../lib/logger.js';
import { ExecutionTraceService } from '../../modules/observability/execution-trace.service.js';
import { resolveWeekdayCalendarDate } from '../../modules/google/calendar/time-range.js';
import { CustomerReplyValidationError } from '../../modules/whatsapp/compose-reply.js';
import { ModelCallError } from '../../modules/ai/provider/retry.js';
import {
  hasApprovedOffer,
  validateBusinessKnowledge,
} from '../../modules/organization/business-knowledge.js';
import { validateCompanyFacts, type VerifiedCompanyFacts } from '../../modules/organization/company-facts.js';
import { holdModelFailureForHuman } from './model-failure.js';
import type { AppRouteContext } from './types.js';

const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(['running', 'completed', 'failed']).optional(),
  tool: z.string().trim().min(1).max(128).optional(),
  q: z.string().trim().max(200).optional(),
  intent: z.string().trim().min(1).max(128).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  fallbackUsed: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
  since: z.coerce.date().optional(),
  until: z.coerce.date().optional(),
});

const runBodySchema = z.object({
  conversationKey: z.string().trim().min(1).max(255),
  message: z.string().trim().min(1).max(5000),
}).strict();
const conversationKeySchema = z.object({
  conversationKey: z.string().trim().min(1).max(255),
}).strict();
const heldMessageIdSchema = z.object({ id: z.string().uuid() }).strict();
const urgentConversationIdSchema = z.object({ id: z.string().uuid() }).strict();
const knowledgeBaseBodySchema = z.object({
  content: z.string().max(50_000),
}).strict();
const knowledgeGapIdSchema = z.object({ id: z.string().uuid() }).strict();
const knowledgeGapFactSchema = z.object({
  section: z.string().trim().min(1).max(120).regex(/^[^\r\n#]+$/),
  status: z.enum(['shareable', 'internal', 'needs_team']),
  content: z.string().trim().min(1).max(2000).regex(/^[^\r\n]+$/),
}).strict();
const companyFactsBodySchema = z.object({
  companyName: z.string().trim().min(1).max(160),
  website: z.string().trim().max(255),
  businessHours: z.string().trim().max(200),
  timeZone: z.string().trim().min(1).max(100),
  contactRoutes: z.array(z.object({
    type: z.enum(['phone', 'email', 'whatsapp', 'payment']),
    label: z.string().trim().min(1).max(80),
    value: z.string().trim().min(1).max(160),
  }).strict()).max(20),
}).strict();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getResolvedWeekdayDate(result: unknown, message: string) {
  if (!isRecord(result)) return undefined;
  const toolResults = Array.isArray(result.toolResults)
    ? result.toolResults
    : result.toolResult
      ? [result.toolResult]
      : [];
  for (const toolResult of toolResults) {
    if (!isRecord(toolResult) || toolResult.success !== true) continue;
    if (toolResult.tool !== 'calendar_lookup' &&
      toolResult.tool !== 'calendar_scheduling_lookup') continue;
    const data = isRecord(toolResult.data) ? toolResult.data : {};
    const query = isRecord(data.query) ? data.query : {};
    const timeZone = typeof query.timeZone === 'string'
      ? query.timeZone
      : config.appTimeZone;
    if (!resolveWeekdayCalendarDate(message, timeZone)) continue;
    const date = typeof query.date === 'string'
      ? query.date
      : typeof query.startDate === 'string' && query.startDate === query.endDate
        ? query.startDate
        : typeof query.availabilityStartDate === 'string' &&
            query.availabilityStartDate === query.availabilityEndDate
          ? query.availabilityStartDate
          : undefined;
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  }
  return undefined;
}

async function authorizeDashboard(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (!config.dashboardToken) {
    await reply.code(503).send({ error: 'dashboard_auth_not_configured' });
    return false;
  }
  if (!ExecutionTraceService.tokenMatches(config.dashboardToken, request.headers.authorization)) {
    await reply.code(401).send({ error: 'dashboard_unauthorized' });
    return false;
  }
  return true;
}

export async function registerDashboardRoutes(
  api: FastifyInstance,
  context: AppRouteContext,
) {
  const {
    executionTrace,
    aiOrchestrator,
    requireAppOwnerUserId,
    toolRegistry,
    conversationMemoryService,
    actionGateway,
    whatsappService,
  } = context;
  api.get('/api/dashboard/config', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    reply.header('cache-control', 'no-store');
    return {
      environment: config.nodeEnv,
      app: config.appName,
      provider: config.aiProvider,
      model: config.aiProvider === 'ollama'
        ? config.ollamaModel
        : config.aiProvider === 'groq'
          ? config.groqAiModel
          : config.openAiModel,
      tools: toolRegistry.list(),
      integrations: [
        {
          name: 'Gmail',
          configured: Boolean(config.googleClientId || config.googleRefreshToken),
          detail: 'Google account status is not probed by the dashboard.',
        },
        {
          name: 'Google Calendar',
          configured: Boolean(config.googleClientId || config.googleRefreshToken),
          detail: 'Google account status is not probed by the dashboard.',
        },
        {
          name: 'AI provider',
          configured: true,
          detail: config.aiProvider,
        },
        {
          name: 'Memory',
          configured: config.features.memoryEnabled,
          detail: config.features.memoryEnabled ? 'Enabled' : 'Disabled',
        },
        {
          name: 'WhatsApp',
          configured: Boolean(config.whatsappPhoneNumberId && config.whatsappBusinessAccountId),
          detail: 'Credentials are not exposed.',
        },
      ],
    };
  });

  api.get('/api/dashboard/knowledge-base', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    reply.header('cache-control', 'no-store');
    const content = await context.businessKnowledgeService.getContent();
    return { content, whatWeOfferEmpty: !hasApprovedOffer(content) };
  });

  api.get('/api/dashboard/company-facts', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    reply.header('cache-control', 'no-store');
    return { facts: await context.companyFactsService.getFacts() };
  });

  api.put('/api/dashboard/company-facts', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const facts = companyFactsBodySchema.parse(request.body) satisfies VerifiedCompanyFacts;
    try {
      validateCompanyFacts(facts);
    } catch (error) {
      return reply.code(400).send({
        error: 'invalid_company_facts',
        message: error instanceof Error ? error.message : 'Company facts are invalid.',
      });
    }
    await context.companyFactsService.saveFacts(facts);
    return { saved: true };
  });

  api.get('/api/dashboard/urgent-conversations', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    reply.header('cache-control', 'no-store');
    return { conversations: await context.urgentConversationService.listOpen() };
  });

  api.post('/api/dashboard/urgent-conversations/:id/resolve', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const { id } = urgentConversationIdSchema.parse(request.params);
    if (!await context.urgentConversationService.resolve(id)) {
      return reply.code(404).send({ error: 'urgent_conversation_not_found' });
    }
    return { resolved: true };
  });

  api.put('/api/dashboard/knowledge-base', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const { content } = knowledgeBaseBodySchema.parse(request.body);
    try {
      validateBusinessKnowledge(content);
    } catch (error) {
      return reply.code(400).send({
        error: 'invalid_knowledge_base',
        message: error instanceof Error ? error.message : 'Knowledge base format is invalid.',
      });
    }
    await context.businessKnowledgeService.saveContent(content);
    return { saved: true };
  });

  api.get('/api/dashboard/knowledge-gaps', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    reply.header('cache-control', 'no-store');
    return { gaps: await context.businessKnowledgeService.listOpenGaps() };
  });

  api.post('/api/dashboard/knowledge-gaps/:id/fact', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const { id } = knowledgeGapIdSchema.parse(request.params);
    const fact = knowledgeGapFactSchema.parse(request.body);
    const saved = await context.businessKnowledgeService.saveFactForGap({
      gapId: id,
      ...fact,
    });
    if (!saved) return reply.code(404).send({ error: 'knowledge_gap_not_found' });
    return { saved: true, content: saved.content };
  });

  api.get('/api/dashboard/executions', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const query = listQuerySchema.parse(request.query);
    const executions = await executionTrace.list({
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
      status: query.status,
      tool: query.tool,
      q: query.q,
      intent: query.intent,
      model: query.model,
      fallbackUsed: query.fallbackUsed,
      since: query.since,
      until: query.until,
    });
    return { page: query.page, pageSize: query.pageSize, executions };
  });

  api.get('/api/dashboard/executions/:executionId', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const { executionId } = z.object({ executionId: z.string().uuid() }).parse(request.params);
    const execution = await executionTrace.get(executionId);
    if (!execution) return reply.code(404).send({ error: 'execution_not_found' });
    return execution;
  });

  api.get('/api/dashboard/executions/:executionId/events', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const { executionId } = z.object({ executionId: z.string().uuid() }).parse(request.params);
    if (!await executionTrace.get(executionId)) {
      return reply.code(404).send({ error: 'execution_not_found' });
    }
    const queryAfter = z.object({ after: z.coerce.number().int().min(0).optional() }).parse(request.query).after;
    const headerAfter = Number(request.headers['last-event-id'] ?? 0);
    let lastSequence = queryAfter ?? (Number.isSafeInteger(headerAfter) && headerAfter > 0 ? headerAfter : 0);
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    let polling = false;
    let stopped = false;
    let lastHeartbeat = Date.now();
    const close = () => {
      stopped = true;
      clearInterval(pollingInterval);
    };
    reply.raw.on('close', close);
    const send = (event: { sequence: number }) => {
      if (event.sequence <= lastSequence || reply.raw.destroyed || reply.raw.writableEnded) return;
      lastSequence = event.sequence;
      reply.raw.write(`id: ${event.sequence}\nevent: execution\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const poll = async () => {
      if (polling || stopped || reply.raw.destroyed || reply.raw.writableEnded) return;
      polling = true;
      try {
        const events = await executionTrace.getEventsAfter(executionId, lastSequence);
        events.forEach(send);
        const status = await executionTrace.getStatus(executionId);
        const latestEvent = await executionTrace.getLatestEvent(executionId);
        if (
          status === 'failed' ||
          (status === 'completed' && latestEvent?.stage === 'final_response')
        ) {
          close();
          reply.raw.end();
          return;
        }
        if (Date.now() - lastHeartbeat >= 15_000) {
          reply.raw.write(': keep-alive\n\n');
          lastHeartbeat = Date.now();
        }
      } catch (error) {
        logger.error({
          executionId,
          ...getSafeErrorDetails(error),
        }, 'dashboard.execution_events.failed');
        close();
        reply.raw.end();
      } finally {
        polling = false;
      }
    };
    const pollingInterval = setInterval(() => void poll(), 250);
    try {
      await poll();
    } catch (error) {
      close();
      logger.error({
        executionId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }, 'dashboard.execution_events.failed');
      reply.raw.end();
    }
  });

  api.post('/api/dashboard/run', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const { message, conversationKey } = runBodySchema.parse(request.body);
    const executionId = randomUUID();
    const userId = await requireAppOwnerUserId();
    const conversation = await conversationMemoryService.prepareTurn(
      userId,
      conversationKey,
      message,
      config.appTimeZone,
    );
    await executionTrace.start({
      executionId,
      flowId: executionId,
      message,
      userId,
    });
    reply.code(202);
    void Promise.resolve().then(() => aiOrchestrator.process({
      executionId,
      flowId: executionId,
      userId,
      message,
      conversationKey,
      conversationHistory: conversation.history,
      conversationSummary: conversation.summary,
      bookingState: conversation.bookingState,
      executionTraceStarted: true,
    }).then(async (result) => {
      if (!isRecord(result) || typeof result.response !== 'string') {
        throw new Error('Conversation reply was not generated.');
      }
      const resolvedDate = getResolvedWeekdayDate(result, message);
      await conversationMemoryService.saveTurn({
        ownerUserId: userId,
        conversationKey,
        customerMessage: message,
        assistantReply: result.response,
        bookingState: resolvedDate
          ? { ...conversation.bookingState, date: resolvedDate }
          : conversation.bookingState,
      });
    })).catch(async (error: unknown) => {
      try {
        await holdModelFailureForHuman({
          error,
          executionId,
          ownerUserId: userId,
          conversationKey,
          customerMessage: message,
          conversationMemoryService,
        });
      } catch (holdError) {
        logger.error({
          executionId,
          errorName: holdError instanceof Error ? holdError.name : 'UnknownError',
        }, 'dashboard.held_message_persistence_failed');
      }
      const failedValidationChecks =
        error instanceof Error && 'failedValidationChecks' in error &&
        Array.isArray(error.failedValidationChecks) &&
        error.failedValidationChecks.every((check): check is string => typeof check === 'string')
          ? error.failedValidationChecks
          : undefined;
      logger.error({
        executionId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        errorCode: error instanceof ModelCallError
          ? error.code
          : error instanceof Error && 'code' in error
            ? String(error.code)
            : undefined,
        failureStage: error instanceof ModelCallError ? error.stage : undefined,
        errorMessage: error instanceof Error ? error.message : 'Unknown execution failure.',
        ...(error instanceof CustomerReplyValidationError
          ? {
              errorCode: error.code,
              failedValidationDetails: error.failedValidationDetails,
            }
          : {}),
        ...(failedValidationChecks ? { failedValidationChecks } : {}),
      }, 'dashboard.execution.failed');
    });
    return { executionId, status: 'accepted' };
  });

  api.get('/api/dashboard/held-messages', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const userId = await requireAppOwnerUserId();
    return {
      heldMessages: await conversationMemoryService.listHeldCustomerMessages(userId),
    };
  });

  api.post('/api/dashboard/held-messages/:id/retry', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const { id } = heldMessageIdSchema.parse(request.params);
    const userId = await requireAppOwnerUserId();
    const held = await conversationMemoryService.getHeldCustomerMessage(userId, id);
    if (!held) return reply.code(404).send({ error: 'held_message_not_found' });
    if (!await conversationMemoryService.claimHeldCustomerMessage(userId, id)) {
      return reply.code(409).send({ error: 'held_message_already_retrying' });
    }

    const executionId = randomUUID();
    const conversation = await conversationMemoryService.prepareTurn(
      userId,
      held.conversationKey,
      held.customerMessage,
      config.appTimeZone,
    );
    await executionTrace.start({
      executionId,
      flowId: executionId,
      message: held.customerMessage,
      userId,
    });
    reply.code(202);
    void Promise.resolve().then(() => aiOrchestrator.process({
      executionId,
      flowId: executionId,
      userId,
      message: held.customerMessage,
      conversationKey: held.conversationKey,
      conversationHistory: conversation.history,
      conversationSummary: conversation.summary,
      bookingState: conversation.bookingState,
      executionTraceStarted: true,
    }).then(async (result) => {
      if (!isRecord(result) || typeof result.response !== 'string') {
        throw new Error('Conversation reply was not generated.');
      }
      const resolvedDate = getResolvedWeekdayDate(result, held.customerMessage);
      const customerPhone = held.conversationKey.startsWith('whatsapp-customer:')
        ? held.conversationKey.slice('whatsapp-customer:'.length)
        : '';
      if (/^\d+$/.test(customerPhone)) {
        await actionGateway.sendWhatsAppMessage({
          to: customerPhone,
          text: result.response,
          conversationKey: held.conversationKey,
          purpose: 'assistant_reply',
        }, () => whatsappService.sendTextMessage(
          customerPhone,
          result.response,
        ));
      }
      await conversationMemoryService.saveTurn({
        ownerUserId: userId,
        conversationKey: held.conversationKey,
        customerMessage: held.customerMessage,
        assistantReply: result.response,
        bookingState: resolvedDate
          ? { ...conversation.bookingState, date: resolvedDate }
          : conversation.bookingState,
      });
      await conversationMemoryService.resolveHeldCustomerMessage(userId, id);
    })).catch(async (error: unknown) => {
      if (!(await holdModelFailureForHuman({
        error,
        executionId,
        heldMessageId: id,
        ownerUserId: userId,
        conversationKey: held.conversationKey,
        customerMessage: held.customerMessage,
        conversationMemoryService,
      }))) {
        await conversationMemoryService.holdCustomerMessage({
          id,
          ownerUserId: userId,
          conversationKey: held.conversationKey,
          customerMessage: held.customerMessage,
          reason: error instanceof Error ? error.message : 'Retry failed.',
          executionId,
        });
      }
      logger.error({
        executionId,
        heldMessageId: id,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        errorCode: error instanceof ModelCallError ? error.code : undefined,
        failureStage: error instanceof ModelCallError ? error.stage : undefined,
        errorMessage: error instanceof Error ? error.message : 'Retry failed.',
      }, 'dashboard.held_message_retry_failed');
    });
    return { executionId, status: 'accepted' };
  });

  api.delete('/api/dashboard/conversations/:conversationKey', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    const { conversationKey } = conversationKeySchema.parse(request.params);
    const userId = await requireAppOwnerUserId();
    await conversationMemoryService.clear(userId, conversationKey);
    return { conversationKey, cleared: true };
  });
}
