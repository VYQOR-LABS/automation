import { and, eq, gt, lte } from 'drizzle-orm';
import { db } from '../../../db/client.js';
import { approvalRequests, auditLogs } from '../../../db/schema.js';
import type { ApprovalRecord, ApprovalRepository } from './types.js';

export class PostgresApprovalRepository implements ApprovalRepository {
  async create(input: Parameters<ApprovalRepository['create']>[0]) {
    const [record] = await db
      .insert(approvalRequests)
      .values({
        id: input.id,
        userId: input.userId,
        actionType: input.actionType,
        actionTarget: input.actionTarget,
        payload: input.payload,
        expiresAt: input.expiresAt,
      })
      .returning();

    return record as ApprovalRecord;
  }

  async decide(input: Parameters<ApprovalRepository['decide']>[0]) {
    const newStatus = input.decision === 'approve' ? 'approved' : 'rejected';

    await db
      .update(approvalRequests)
      .set({ status: 'expired' })
      .where(and(
        eq(approvalRequests.id, input.approvalId),
        eq(approvalRequests.userId, input.userId),
        eq(approvalRequests.status, 'pending'),
        lte(approvalRequests.expiresAt, input.decidedAt),
      ));

    const [updated] = await db
      .update(approvalRequests)
      .set({
        status: newStatus,
        ...(input.decision === 'approve'
          ? { approvedAt: input.decidedAt }
          : { rejectedAt: input.decidedAt }),
      })
      .where(and(
        eq(approvalRequests.id, input.approvalId),
        eq(approvalRequests.userId, input.userId),
        eq(approvalRequests.status, 'pending'),
        gt(approvalRequests.expiresAt, input.decidedAt),
      ))
      .returning();

    if (updated) {
      return { record: updated as ApprovalRecord, newlyDecided: true };
    }

    const [existing] = await db
      .select()
      .from(approvalRequests)
      .where(and(
        eq(approvalRequests.id, input.approvalId),
        eq(approvalRequests.userId, input.userId),
      ))
      .limit(1);

    return existing
      ? { record: existing as ApprovalRecord, newlyDecided: false }
      : null;
  }

  async recordExecution(input: Parameters<ApprovalRepository['recordExecution']>[0]) {
    await db.insert(auditLogs).values({
      userId: input.userId,
      actorType: 'user',
      actorId: input.userId,
      actionType: input.success
        ? 'approval_execution_succeeded'
        : 'approval_execution_failed',
      resourceType: input.actionType,
      resourceId: input.approvalId,
      eventPayload: {
        payloadHash: input.payloadHash,
        executionStatus: input.success ? 'succeeded' : 'failed',
        occurredAt: input.occurredAt.toISOString(),
      },
    });
  }
}
