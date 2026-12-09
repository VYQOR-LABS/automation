import { and, asc, eq } from 'drizzle-orm';
import { db } from '../../db/client.js';
import { urgentConversations } from '../../db/schema.js';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import type { WhatsAppService } from '../whatsapp/whatsapp.service.js';

export type UrgentConversationServiceContract = Pick<
  UrgentConversationService,
  'flag' | 'listOpen' | 'resolve'
>;

export class UrgentConversationService {
  constructor(
    private readonly whatsappService: Pick<WhatsAppService, 'sendTextMessage'>,
  ) {}

  async flag(input: { executionId: string; conversationKey: string }) {
    const [saved] = await db.insert(urgentConversations)
      .values(input)
      .onConflictDoNothing()
      .returning({ id: urgentConversations.id });
    if (!saved) return;

    logger.warn({
      executionId: input.executionId,
      conversationKey: input.conversationKey,
    }, 'customer.conversation.flagged_urgent');

    if (!config.flowComplete) return;
    if (!config.humanReviewWhatsAppNumber) {
      logger.error({
        executionId: input.executionId,
        reason: 'HUMAN_REVIEW_WHATSAPP_NUMBER is not configured.',
      }, 'customer.conversation.urgent_alert_unavailable');
      return;
    }

    try {
      await this.whatsappService.sendTextMessage(
        config.humanReviewWhatsAppNumber,
        'An urgent customer conversation needs attention. Review the urgent flag in the dashboard.',
      );
      logger.info({ executionId: input.executionId }, 'customer.conversation.urgent_alert_sent');
    } catch (error) {
      logger.error({
        executionId: input.executionId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
        errorMessage: error instanceof Error ? error.message : 'Unknown WhatsApp alert failure.',
      }, 'customer.conversation.urgent_alert_failed');
    }
  }

  async listOpen() {
    return db.select({
      id: urgentConversations.id,
      executionId: urgentConversations.executionId,
      conversationKey: urgentConversations.conversationKey,
      createdAt: urgentConversations.createdAt,
    })
      .from(urgentConversations)
      .where(and(
        eq(urgentConversations.status, 'open'),
      ))
      .orderBy(asc(urgentConversations.createdAt));
  }

  async resolve(id: string) {
    const [resolved] = await db.update(urgentConversations)
      .set({ status: 'resolved', resolvedAt: new Date() })
      .where(and(
        eq(urgentConversations.id, id),
        eq(urgentConversations.status, 'open'),
      ))
      .returning({ id: urgentConversations.id });
    return Boolean(resolved);
  }
}
