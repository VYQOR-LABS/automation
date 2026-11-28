import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { ExecutionTraceService } from '../../modules/observability/execution-trace.service.js';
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
  message: z.string().trim().min(1).max(5000),
}).strict();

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
  const { executionTrace, aiOrchestrator, requireAppOwnerUserId, toolRegistry } = context;
  api.get('/api/dashboard/config', async (request, reply) => {
    if (!await authorizeDashboard(request, reply)) return;
    return {
      environment: config.nodeEnv,
      app: config.appName,
      provider: config.aiProvider,
      model: config.aiProvider === 'ollama' ? config.ollamaModel : config.openAiModel,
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
    const pollingInterval = setInterval(() => void poll(), 1000);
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
    const { message } = runBodySchema.parse(request.body);
    const executionId = randomUUID();
    const userId = await requireAppOwnerUserId();
    await executionTrace.start({
      executionId,
      flowId: executionId,
      message,
    });
    reply.code(202);
    void Promise.resolve().then(() => aiOrchestrator.process({
      executionId,
      flowId: executionId,
      userId,
      message,
      executionTraceStarted: true,
    })).catch((error: unknown) => {
      logger.error({
        executionId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }, 'dashboard.execution.failed');
    });
    return { executionId, status: 'accepted' };
  });
}
