import type { AiOrchestrator } from '../../modules/ai/orchestrator.js';
import type { ApprovalService } from '../../modules/tools/approval.service.js';
import type { ToolRegistry } from '../../modules/tools/tool-registry.js';
import type { CalendarService } from '../../modules/google/calendar.service.js';
import type { GmailService } from '../../modules/google/gmail.service.js';
import type { GoogleAuthService } from '../../modules/google/google.service.js';
import type { MessagingService } from '../../modules/messaging/messaging.service.js';
import type { WhatsAppService } from '../../modules/whatsapp/whatsapp.service.js';
import type { BookingConversationService } from '../../modules/whatsapp/booking-conversation.service.js';
import type { ExecutionTraceService } from '../../modules/observability/execution-trace.service.js';
import type { ConversationMemoryService } from '../../modules/conversation/conversation-memory.service.js';
import type { ActionGateway } from '../../modules/actions/action-gateway.js';

export type GoogleAuthServiceContract = Pick<
  GoogleAuthService,
  | 'beginAuthorization'
  | 'completeAuthorization'
  | 'validateAuthorizationState'
  | 'getAuthenticatedGoogleClient'
>;

export type AppRouteContext = {
  whatsappPhoneNumberId: string;
  whatsappBusinessAccountId: string;
  whatsappWebhookSecret: string;
  whatsappVerifyToken: string;
  requireAppOwnerUserId: () => Promise<string>;
  messagingService: MessagingService;
  aiOrchestrator: AiOrchestrator;
  googleAuthService: GoogleAuthServiceContract;
  calendarService: CalendarService;
  gmailService: Pick<GmailService, 'listMessages' | 'getMessage' | 'sendMessage'>;
  whatsappService: WhatsAppService;
  actionGateway: ActionGateway;
  bookingConversationService: Pick<BookingConversationService, 'handleMessage'>;
  approvalService: ApprovalService;
  toolRegistry: ToolRegistry;
  validationErrorResponse: Record<string, unknown>;
  executionTrace: ExecutionTraceService;
  conversationMemoryService: Pick<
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
};
