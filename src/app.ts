import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { type FastifyInstance, type FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import fastifyStatic from '@fastify/static';
import { config } from './config.js';
import { db } from './db/client.js';
import { users } from './db/schema.js';
import { AiOrchestrator } from './modules/ai/orchestrator.js';
import { createAiProvider } from './modules/ai/provider.factory.js';
import type { AiProvider } from './modules/ai/provider.js';
import { GoogleAuthService } from './modules/google/google.service.js';
import { CalendarService } from './modules/google/calendar.service.js';
import { GmailService } from './modules/google/gmail.service.js';
import { MemoryService } from './modules/memory/memory.service.js';
import { MessagingService } from './modules/messaging/messaging.service.js';
import { ApprovalService } from './modules/tools/approval.service.js';
import { WhatsAppService } from './modules/whatsapp/whatsapp.service.js';
import { BookingConversationService } from './modules/whatsapp/booking-conversation.service.js';
import { PostgresBookingConversationRepository } from './modules/whatsapp/booking-conversation.repository.js';
import { getOrCreateWhatsAppOwnerUserId } from './modules/whatsapp/whatsapp-owner.service.js';
import {
  BusinessKnowledgeService,
  type BusinessKnowledgeServiceContract,
} from './modules/organization/business-knowledge.service.js';
import {
  CompanyFactsService,
  type CompanyFactsServiceContract,
} from './modules/organization/company-facts.service.js';
import {
  composeReply,
  type ComposeReplySummary,
} from './modules/whatsapp/compose-reply.js';
import { registerAppTools } from './app/register-tools.js';
import { createHttpServer } from './app/server.js';
import { ExecutionTraceService } from './modules/observability/execution-trace.service.js';
import {
  UrgentConversationService,
  type UrgentConversationServiceContract,
} from './modules/observability/urgent-conversation.service.js';
import { ConversationMemoryService } from './modules/conversation/conversation-memory.service.js';
import { ActionGateway } from './modules/actions/action-gateway.js';
import { PostgresSimulatedActionStore } from './modules/actions/simulated-action.repository.js';
import {
  registerAiAndApprovalRoutes,
  registerDashboardRoutes,
  registerGoogleCalendarRoute,
  registerGoogleGmailReadRoute,
  registerGoogleGmailSendRoute,
  registerGoogleOAuthRoutes,
  registerMessageIngestRoute,
  registerMessageSendRoute,
  registerSystemRoutes,
  registerWhatsAppNumberRoutes,
  registerWhatsAppTemplateRoutes,
  registerWhatsAppTemplateListRoute,
  registerWhatsAppWebhookRoutes,
} from './app/routes/index.js';
import type { AppRouteContext } from './app/routes/types.js';

async function sendPublicHtml(
  reply: FastifyReply,
  filename: string,
  canonicalPath: string,
) {
  const html = await readFile(resolve(process.cwd(), 'public', filename), 'utf8');
  const baseUrl = new URL(config.appBaseUrl);
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    throw new Error('APP_BASE_URL must use HTTP or HTTPS.');
  }
  const canonicalUrl = new URL(canonicalPath, baseUrl).href
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;');
  return reply
    .type('text/html; charset=utf-8')
    .send(html.replace('__CANONICAL_URL__', canonicalUrl));
}

type GoogleAuthServiceContract = Pick<
  GoogleAuthService,
  | 'beginAuthorization'
  | 'completeAuthorization'
  | 'validateAuthorizationState'
  | 'getAuthenticatedGoogleClient'
>;

export async function buildApp(
  dependencies: {
    googleAuthService?: GoogleAuthServiceContract;
    aiProvider?: AiProvider;
    whatsappService?: WhatsAppService;
    gmailService?: Pick<GmailService, 'listMessages' | 'getMessage' | 'sendMessage'>;
    whatsappPhoneNumberId?: string;
    whatsappBusinessAccountId?: string;
    whatsappWebhookSecret?: string;
    whatsappVerifyToken?: string;
    ownerUserIdResolver?: () => Promise<string>;
    ownerNameResolver?: (userId: string) => Promise<string>;
    userTimeZoneResolver?: (userId: string) => Promise<string | undefined>;
    executionTrace?: ExecutionTraceService;
    businessKnowledgeService?: BusinessKnowledgeServiceContract;
    companyFactsService?: CompanyFactsServiceContract;
    urgentConversationService?: UrgentConversationServiceContract;
    actionGateway?: ActionGateway;
    bookingConversationService?: Pick<BookingConversationService, 'handleMessage'>;
    conversationMemoryService?: Pick<
      ConversationMemoryService,
      | 'prepareTurn'
      | 'saveTurn'
      | 'prepareCustomerTurn'
      | 'saveCustomerTurn'
      | 'clear'
      | 'holdCustomerMessage'
      | 'listHeldCustomerMessages'
      | 'getHeldCustomerMessage'
      | 'resolveHeldCustomerMessage'
      | 'claimHeldCustomerMessage'
    >;
  } = {},
) {
  const app = await createHttpServer();
  const whatsappPhoneNumberId =
    dependencies.whatsappPhoneNumberId ?? config.whatsappPhoneNumberId;
  const whatsappBusinessAccountId =
    dependencies.whatsappBusinessAccountId ?? config.whatsappBusinessAccountId;
  const whatsappWebhookSecret =
    dependencies.whatsappWebhookSecret ?? config.whatsappWebhookSecret;
  const whatsappVerifyToken =
    dependencies.whatsappVerifyToken ?? config.whatsappVerifyToken;
  const resolveOwnerUserId = dependencies.ownerUserIdResolver ?? (() =>
    getOrCreateWhatsAppOwnerUserId(whatsappPhoneNumberId, whatsappBusinessAccountId));
  let ownerUserIdPromise: Promise<string> | undefined;
  const requireAppOwnerUserId = async () => {
    if (!whatsappPhoneNumberId || !whatsappBusinessAccountId) {
      throw Object.assign(
        new Error('WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_BUSINESS_ACCOUNT_ID must be configured.'),
        { code: 'WHATSAPP_OWNER_NOT_CONFIGURED', statusCode: 503 },
      );
    }
    ownerUserIdPromise ??= resolveOwnerUserId().catch((error: unknown) => {
      ownerUserIdPromise = undefined;
      throw error;
    });
    return ownerUserIdPromise;
  };
  const memoryService = new MemoryService();
  const aiProvider = dependencies.aiProvider ?? createAiProvider();
  const companyFactsService = dependencies.companyFactsService ?? new CompanyFactsService();
  const resolveOwnerName = dependencies.ownerNameResolver ?? (async (userId: string) => {
    const [owner] = await db.select({
      displayName: users.displayName,
      fullName: users.fullName,
    })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const firstName = [owner?.displayName, owner?.fullName]
      .map((name) => name?.trim().split(/\s+/)[0])
      .find((name) => name && name.toLowerCase() !== 'whatsapp');
    return firstName ?? 'Wilfred';
  });
  const composeBookingReply = async (input: {
    customerMessage: string;
    summary: ComposeReplySummary;
    draftResponse: string;
    conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  }) => {
    const userId = await requireAppOwnerUserId();
    return composeReply({
      provider: aiProvider,
      userId,
      ownerName: await resolveOwnerName(userId),
      companyFacts: await companyFactsService.getFacts(),
      ...input,
    });
  };
  const approvalService = new ApprovalService(
    config.features.approvalsEnabled,
    config.approvalTtlMs,
  );
  const googleAuthService = dependencies.googleAuthService ?? new GoogleAuthService();
  const calendarService = new CalendarService(approvalService, googleAuthService);
  const gmailService = dependencies.gmailService ??
    new GmailService(approvalService, googleAuthService);
  const whatsappService = dependencies.whatsappService ??
    new WhatsAppService(whatsappWebhookSecret);
  const actionGateway = dependencies.actionGateway ??
    new ActionGateway(config.flowComplete, new PostgresSimulatedActionStore());
  const orchestratorWhatsAppService = {
    sendTextMessage: async (to: string, text: string, conversationKey?: string) => {
      const result = await actionGateway.sendWhatsAppMessage({
        to,
        text,
        ...(conversationKey ? { conversationKey } : {}),
        purpose: 'assistant_reply',
      }, () => whatsappService.sendTextMessage(to, text));
      return result.mode === 'test'
        ? { simulated: true, actionId: result.actionId }
        : result.result;
    },
  };
  const toolRegistry = registerAppTools(
    calendarService,
    gmailService,
    config.flowComplete,
  );

  const messagingService = new MessagingService();
  const conversationMemoryService =
    dependencies.conversationMemoryService ?? new ConversationMemoryService();
  const bookingCalendar = {
    listEvents: (options: { startDate: string; endDate: string; timeZone: string }) =>
      calendarService.listEvents(options),
    getEvent: (eventId: string) => calendarService.getEvent(eventId),
    createEvent: async (event: import('googleapis').calendar_v3.Schema$Event) =>
      (await actionGateway.createCalendarEvent(
        event,
        () => calendarService.createEvent(event),
      )).result,
  };
  const bookingConversationService = dependencies.bookingConversationService ??
    new BookingConversationService({
      repository: new PostgresBookingConversationRepository(),
      calendar: bookingCalendar,
      approval: approvalService,
      composeReply: composeBookingReply,
      resolveUserTimeZone: dependencies.userTimeZoneResolver ?? (async (userId) => {
        const [user] = await db.select({ timeZone: users.timezone })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
        return user?.timeZone ?? undefined;
      }),
    });
  const executionTrace = dependencies.executionTrace ?? new ExecutionTraceService();
  const businessKnowledgeService = dependencies.businessKnowledgeService ??
    new BusinessKnowledgeService();
  const urgentConversationService = dependencies.urgentConversationService ??
    new UrgentConversationService(whatsappService);
  const aiOrchestrator = new AiOrchestrator({
    memoryService,
    toolRegistry,
    approvalService,
    aiProvider,
    resolveUserTimeZone: dependencies.userTimeZoneResolver ?? (async (userId) => {
      const [user] = await db.select({ timeZone: users.timezone })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return user?.timeZone ?? undefined;
    }),
    resolveOwnerName,
    whatsappService: orchestratorWhatsAppService,
    executionTrace,
    businessKnowledgeService,
    companyFactsService,
    urgentConversationService,
  });

  const validationErrorResponse = {
    type: 'object',
    description: 'The request did not satisfy the documented input schema.',
    properties: {
      statusCode: { type: 'number', example: 400 },
      code: { type: 'string', example: 'FST_ERR_VALIDATION' },
      error: { type: 'string', example: 'Bad Request' },
      message: { type: 'string', example: 'body/email must match format "email"' },
      validation: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            instancePath: { type: 'string', example: '/email' },
            schemaPath: { type: 'string', example: '#/properties/email/format' },
            keyword: { type: 'string', example: 'format' },
            params: { type: 'object', additionalProperties: true },
            message: { type: 'string', example: 'must match format "email"' },
          },
          required: ['instancePath', 'schemaPath', 'keyword', 'params', 'message'],
          additionalProperties: true,
        },
      },
      validationContext: {
        type: 'string',
        enum: ['body', 'params', 'querystring', 'headers'],
        example: 'body',
      },
    },
    required: ['statusCode', 'code', 'error', 'message'],
    example: {
      statusCode: 400,
      code: 'FST_ERR_VALIDATION',
      error: 'Bad Request',
      message: 'body/email must match format "email"',
      validation: [{
        instancePath: '/email',
        schemaPath: '#/properties/email/format',
        keyword: 'format',
        params: { format: 'email' },
        message: 'must match format "email"',
      }],
      validationContext: 'body',
    },
  } as const;

  const routeContext: AppRouteContext = {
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
    actionGateway,
    bookingConversationService,
    approvalService,
    toolRegistry,
    validationErrorResponse,
    executionTrace,
    businessKnowledgeService,
    companyFactsService,
    urgentConversationService,
    conversationMemoryService,
  };
  const registerApiRoutes = async (api: FastifyInstance) => {
    await registerSystemRoutes(api, routeContext);
    await registerMessageIngestRoute(api, routeContext);
    await registerMessageSendRoute(api, routeContext);
    await registerWhatsAppTemplateListRoute(api, routeContext);
    await registerWhatsAppTemplateRoutes(api, routeContext);
    await registerWhatsAppNumberRoutes(api, routeContext);
    await registerWhatsAppWebhookRoutes(api, routeContext);
    await registerGoogleCalendarRoute(api, routeContext);
    await registerGoogleGmailReadRoute(api, routeContext);
    await registerGoogleGmailSendRoute(api, routeContext);
    await registerGoogleOAuthRoutes(api, routeContext);
    await registerAiAndApprovalRoutes(api, routeContext);
    await registerDashboardRoutes(api, routeContext);
  };
  app.get('/dashboard', async (_request, reply) => {
    const html = await readFile(resolve(process.cwd(), 'public', 'dashboard.html'), 'utf8');
    return reply.type('text/html; charset=utf-8').send(html);
  });
  app.get('/dashboard.js', async (_request, reply) => {
    const javascript = await readFile(resolve(process.cwd(), 'dist', 'dashboard', 'dashboard.js'));
    return reply.type('application/javascript; charset=utf-8').send(javascript);
  });
  app.get('/execution-diagnostics.js', async (_request, reply) => {
    const javascript = await readFile(
      resolve(process.cwd(), 'dist', 'dashboard', 'execution-diagnostics.js'),
    );
    return reply.type('application/javascript; charset=utf-8').send(javascript);
  });
  app.get('/', async (_request, reply) => {
    return sendPublicHtml(reply, 'index.html', '/');
  });
  app.get('/privacy-policy', async (_request, reply) => {
    return sendPublicHtml(reply, 'privacy-policy.html', '/privacy-policy');
  });
  app.get('/terms-of-service', async (_request, reply) => {
    return sendPublicHtml(reply, 'terms-of-service.html', '/terms-of-service');
  });
  app.get('/favicon.svg', async (_request, reply) => {
    const favicon = await readFile(resolve(process.cwd(), 'public', 'favicon.svg'));
    return reply.type('image/svg+xml').send(favicon);
  });

  await app.register(fastifyStatic, {
    root: resolve(process.cwd(), 'public'),
    prefix: '/',
  });

  app.register(registerApiRoutes);

  return app;
}
