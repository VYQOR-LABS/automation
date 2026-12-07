import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { ExecutionTraceService } from '../../modules/observability/execution-trace.service.js';
import { resolveWeekdayCalendarDate } from '../../modules/google/calendar/time-range.js';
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
          errorName: error instanceof Error ? error.name : 'UnknownError',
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
    })).catch((error: unknown) => {
      logger.error({
        executionId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }, 'dashboard.execution.failed');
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
