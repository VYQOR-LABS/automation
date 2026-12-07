import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.js';
import {
  whatsappBookingConversations,
  whatsappProcessedMessages,
} from '../../db/schema.js';
import type {
  BookingConversationKey,
  BookingConversationRepository,
  BookingConversationResult,
  BookingConversationState,
} from './booking-conversation.service.js';
import { bookingConversationStateSchema } from './booking-conversation.service.js';

export class PostgresBookingConversationRepository implements BookingConversationRepository {
  async withOwnerCalendarLock<T>(ownerUserId: string, operation: () => Promise<T>) {
    return db.transaction(async (transaction) => {
      await transaction.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${ownerUserId}, 781245190133))`,
      );
      return operation();
    });
  }

  async withMessageLock(
    key: BookingConversationKey,
    messageId: string | undefined,
    handler: (
      state: BookingConversationState | undefined,
    ) => Promise<{
      state?: BookingConversationState;
      result: BookingConversationResult;
    }>,
  ) {
    return db.transaction(async (transaction) => {
      await transaction.insert(whatsappBookingConversations)
        .values({
          ownerUserId: key.ownerUserId,
          senderPhone: key.senderPhone,
        })
        .onConflictDoNothing({
          target: [
            whatsappBookingConversations.ownerUserId,
            whatsappBookingConversations.senderPhone,
          ],
        });

      const [conversation] = await transaction.select()
        .from(whatsappBookingConversations)
        .where(and(
          eq(whatsappBookingConversations.ownerUserId, key.ownerUserId),
          eq(whatsappBookingConversations.senderPhone, key.senderPhone),
        ))
        .for('update')
        .limit(1);
      if (!conversation) {
        throw new Error('WhatsApp booking conversation could not be locked.');
      }

      if (messageId) {
        const [processed] = await transaction.select({
          response: whatsappProcessedMessages.response,
        })
          .from(whatsappProcessedMessages)
          .where(and(
            eq(whatsappProcessedMessages.ownerUserId, key.ownerUserId),
            eq(whatsappProcessedMessages.senderPhone, key.senderPhone),
            eq(whatsappProcessedMessages.externalMessageId, messageId),
          ))
          .limit(1);
        if (processed) {
          return {
            handled: true,
            response: processed.response,
            duplicate: true,
          };
        }
      }

      const state = conversation.state === null
        ? undefined
        : bookingConversationStateSchema.parse(conversation.state) as BookingConversationState;
      const result = await handler(state);
      if (result.state) {
        await transaction.update(whatsappBookingConversations)
          .set({ state: result.state, updatedAt: new Date() })
          .where(eq(whatsappBookingConversations.id, conversation.id));
      }
      if (messageId && result.result.handled && result.result.response) {
        await transaction.insert(whatsappProcessedMessages)
          .values({
            ownerUserId: key.ownerUserId,
            senderPhone: key.senderPhone,
            externalMessageId: messageId,
            response: result.result.response,
            sentByAi: true,
          })
          .onConflictDoNothing();
      }
      return result.result;
    });
  }
}
