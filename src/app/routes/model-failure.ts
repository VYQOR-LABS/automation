import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { getSafeErrorDetails } from '../../lib/error-details.js';
import { logger } from '../../lib/logger.js';
import { ModelCallError } from '../../modules/ai/provider/retry.js';
import { CustomerReplyValidationError } from '../../modules/whatsapp/compose-reply.js';
import type { ConversationMemoryService } from '../../modules/conversation/conversation-memory.service.js';
import type { WhatsAppService } from '../../modules/whatsapp/whatsapp.service.js';

export async function holdModelFailureForHuman(input: {
  error: unknown;
  executionId?: string;
  heldMessageId?: string;
  ownerUserId: string;
  conversationKey: string;
  customerMessage: string;
  sender?: string;
  conversationMemoryService: Pick<ConversationMemoryService, 'holdCustomerMessage'>;
  whatsappService?: Pick<WhatsAppService, 'sendTextMessage'>;
}) {
  if (
    !(input.error instanceof ModelCallError) &&
    !(input.error instanceof CustomerReplyValidationError)
  ) return false;
  const executionId = input.executionId ??
    (input.error instanceof CustomerReplyValidationError ? input.error.executionId : undefined) ??
    randomUUID();
  const reason = input.error instanceof CustomerReplyValidationError
    ? `No customer-facing draft passed validation. Failed checks: ${input.error.failedChecks.join(', ')}. Best draft: ${input.error.bestDraft || '[empty]'}`
    : input.error.message;
  await input.conversationMemoryService.holdCustomerMessage({
    id: input.heldMessageId ?? executionId,
    ownerUserId: input.ownerUserId,
    conversationKey: input.conversationKey,
    customerMessage: input.customerMessage,
    reason,
    executionId,
  });
  logger.error({
    executionId,
    conversationKey: input.conversationKey,
    heldStatus: 'held_for_human_reply',
    ...(input.error instanceof ModelCallError
      ? {
          failureStage: input.error.stage,
          errorCode: input.error.code,
          retryCount: input.error.retries,
        }
      : {
          failureStage: 'response_validation',
          errorCode: input.error.code,
          retryCount: input.error.drafts.length,
          failedChecks: input.error.failedChecks,
          bestDraftAvailable: Boolean(input.error.bestDraft),
        }),
    ...getSafeErrorDetails(input.error),
  }, 'customer.message.held_for_human_reply');

  if (config.flowComplete && config.humanReviewWhatsAppNumber && input.whatsappService) {
    try {
      await input.whatsappService.sendTextMessage(
        config.humanReviewWhatsAppNumber,
        `A customer message${input.sender ? ` from ${input.sender}` : ''} is held for a human reply because ${input.error instanceof ModelCallError ? 'the AI model is unavailable' : 'no draft passed reply checks'}. Please review it in the Vico dashboard.`,
      );
    } catch (error) {
      logger.error({
        executionId,
        ...getSafeErrorDetails(error),
      }, 'customer.message.human_alert_failed');
    }
  }
  return true;
}
