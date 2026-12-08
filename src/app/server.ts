import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import rawBody from 'fastify-raw-body';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from '../config.js';
import { WhatsAppGraphApiError } from '../modules/whatsapp/whatsapp.service.js';

function formatResponseBody(payload: string | Buffer | null) {
  if (payload === null) {
    return null;
  }

  const body = Buffer.isBuffer(payload) ? payload.toString('utf8') : payload;
  try {
    return JSON.parse(body) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return body;
    }
    throw error;
  }
}

const unavailableDependencyCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
]);

export function isUnavailableDependencyError(error: unknown) {
  const visited = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    if ('code' in current && typeof current.code === 'string' &&
      unavailableDependencyCodes.has(current.code)) {
      return true;
    }
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}

export async function createHttpServer(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: 'warn',
      serializers: {
        req: (request) => ({
          method: request.method,
          url: request.url.split('?')[0],
          hostname: request.hostname,
          remoteAddress: request.ip,
          remotePort: request.socket.remotePort,
        }),
      },
      transport: {
        target: 'pino-pretty',
        options: {
          colorize: Boolean(process.stdout.isTTY),
          translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l',
          ignore: 'pid,hostname',
          singleLine: true,
        },
      },
    },
    ajv: {
      customOptions: { strictSchema: false },
    },
  });
  await app.register(cors, {
    origin: (origin, callback) => {
      callback(null, origin === 'http://127.0.0.1:3000');
    },
  });
  await app.register(rawBody, {
    global: false,
    encoding: false,
    runFirst: true,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof WhatsAppGraphApiError) {
      const message = error.message.includes('nonexisting field (message_templates)')
        ? 'Meta could not find the message_templates edge for this ID. Use the WhatsApp Business Account (WABA) ID, not a business portfolio ID or phone number ID, and ensure the access token has whatsapp_business_management permission and access to that WABA.'
        : error.message;

      request.log.error(
        {
          upstreamStatus: error.upstreamStatus,
          metaCode: error.metaCode,
          fbtraceId: error.fbtraceId,
          details: error.details,
        },
        'WhatsApp Graph API request failed',
      );

      return reply.code(502).send({
        statusCode: 502,
        error: 'Bad Gateway',
        code: 'WHATSAPP_GRAPH_API_ERROR',
        message,
        metaCode: error.metaCode,
        fbtraceId: error.fbtraceId,
      });
    }

    const errorProperties = typeof error === 'object' && error !== null
      ? error as {
          statusCode?: unknown;
          code?: unknown;
          validation?: unknown;
          validationContext?: unknown;
        }
      : {};
    const dependencyUnavailable = isUnavailableDependencyError(error);
    const statusCode = typeof errorProperties.statusCode === 'number' &&
      errorProperties.statusCode >= 400 &&
      errorProperties.statusCode < 600
      ? dependencyUnavailable ? 503 : errorProperties.statusCode
      : dependencyUnavailable ? 503 : 500;
    const message = error instanceof Error ? error.message : String(error);
    const errorName = error instanceof Error ? error.name : 'Error';
    const errorLabel = statusCode === 400
      ? 'Bad Request'
      : statusCode === 401
        ? 'Unauthorized'
        : statusCode === 403
          ? 'Forbidden'
          : statusCode === 404
            ? 'Not Found'
            : statusCode === 503
              ? 'Service Unavailable'
              : statusCode === 500
              ? 'Internal Server Error'
              : errorName;
    request.log.error({ err: error }, message);
    return reply.code(statusCode).send({
      statusCode,
      error: errorLabel,
      code: dependencyUnavailable ? 'DEPENDENCY_UNAVAILABLE' : errorProperties.code,
      message: dependencyUnavailable
        ? 'A required service is temporarily unavailable. Please try again shortly.'
        : message,
      ...(errorProperties.validation ? { validation: errorProperties.validation } : {}),
      ...(errorProperties.validationContext
        ? { validationContext: errorProperties.validationContext }
        : {}),
    });
  });

  app.addHook('preValidation', async (request) => {
    request.log.info(
      {
        method: request.method,
        url: request.url.split('?')[0],
      },
      'HTTP request received',
    );
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const callbackPath = request.url.split('?')[0];
    const isGoogleOAuthCallback =
      callbackPath === '/google/redirect' ||
      callbackPath === '/api/google/callback';
    const isGoogleOAuthStart =
      callbackPath === '/api/google/connect' ||
      callbackPath === '/api/google/auth-url';
    const isLegalPage =
      callbackPath === '/' ||
      callbackPath === '/privacy-policy' ||
      callbackPath === '/terms-of-service' ||
      callbackPath === '/favicon.svg';
    const containsPrivateGoogleData =
      callbackPath === '/api/google/calendar/events' ||
      callbackPath.startsWith('/api/google/gmail/') ||
      callbackPath === '/api/ai/run';
    const containsPrivateMessagingData =
      callbackPath === '/api/webhooks/whatsapp' ||
      callbackPath === '/api/messages/ingest';
    const containsPrivateDashboardData = callbackPath.startsWith('/api/dashboard/');
    const responseBody = isGoogleOAuthCallback || isGoogleOAuthStart
      ? '[redacted OAuth response]'
      : isLegalPage
        ? '[public legal page]'
      : containsPrivateGoogleData
        ? '[redacted private integration response]'
        : containsPrivateDashboardData
          ? '[redacted private execution trace response]'
        : containsPrivateMessagingData
          ? '[redacted private message response]'
        : typeof payload === 'string' || Buffer.isBuffer(payload)
          ? formatResponseBody(payload)
          : payload === null
            ? null
            : '[stream response body not buffered]';

    request.log.info(
      {
        method: request.method,
        url: request.url.split('?')[0],
        statusCode: reply.statusCode,
        responseBody,
      },
      'HTTP response body',
    );
    return payload;
  });

  app.register(swagger, {
    openapi: {
      info: {
        title: 'vicoAI API',
        description:
          'HTTP API for Vico AI user profiles, messaging, WhatsApp integration, Google OAuth, and AI-assisted responses.',
        version: '1.0.0',
      },
      servers: [
        {
          url: `http://localhost:${config.port}`,
          description: 'Local development server',
        },
      ],
      tags: [
        { name: 'System', description: 'Service status and available modules.' },
        { name: 'Messaging', description: 'Ingest and send owner messages.' },
        {
          name: 'WhatsApp',
          description:
            'Receive webhook events and manage business phone numbers. Use a dedicated number: numbers in the consumer WhatsApp app are unsupported, while WhatsApp Business app numbers can be onboarded through the supported migration flow. Choose the production display name during Embedded Signup because changing it later can be difficult.',
        },
        { name: 'Google', description: 'Start and complete Google OAuth authorization.' },
        { name: 'AI', description: 'Process a user message and generate an AI response.' },
      ],
    },
  });
  app.register(swaggerUi, {
    routePrefix: '/documentation',
    staticCSP: true,
  });

  return app;
}
