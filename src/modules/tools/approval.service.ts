import { createHash, randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { classifyEmailSensitivity, validateOutgoingEmail } from './approval/email-policy.js';
import { PostgresApprovalRepository } from './approval/postgres-approval.repository.js';
import type {
  ApprovalDecision,
  ApprovalRepository,
} from './approval/types.js';
import { ACTION_RISK } from './approval/types.js';

export {
  ACTION_RISK,
  type ApprovalDecision,
  type ApprovalRecord,
  type ApprovalRepository,
  type ApprovalStatus,
  type ToolRisk,
} from './approval/types.js';
export { classifyEmailSensitivity, validateOutgoingEmail } from './approval/email-policy.js';

export class ApprovalService {
  private readonly repository: ApprovalRepository;

  constructor(
    private readonly enabled: boolean,
    private readonly ttlMs = 10 * 60 * 1000,
    repository?: ApprovalRepository,
  ) {
    this.repository = repository ?? new PostgresApprovalRepository();
  }

  async evaluate(action: {
    userId: string;
    toolName: string;
    payload: Record<string, unknown>;
  }) {
    const risk = ACTION_RISK[action.toolName] ?? 'high';

    if (risk === 'low') {
      return { status: 'approved' as const, approved: true };
    }

    if (!this.enabled) {
      return {
        status: 'blocked' as const,
        approved: false,
        message: 'This action is blocked because approvals are disabled.',
      };
    }

    const approvalId = randomUUID();
    const expiresAt = new Date(Date.now() + this.ttlMs);
    const actionTarget = typeof action.payload.to === 'string'
      ? action.payload.to
      : typeof action.payload.eventId === 'string'
        ? action.payload.eventId
        : null;
    const record = await this.repository.create({
      id: approvalId,
      userId: action.userId,
      actionType: action.toolName,
      actionTarget,
      payload: action.payload,
      expiresAt,
    });

    return {
      status: 'pending' as const,
      approved: false,
      approvalId: record.id,
      action: record.actionType,
      payload: record.payload,
      expiresAt: record.expiresAt?.toISOString() ?? expiresAt.toISOString(),
      approvalEndpoint: `/api/approvals/${record.id}/decision`,
      message: `Action ${record.actionType} requires explicit user approval before execution. Submit approve or reject to /api/approvals/${record.id}/decision.`,
    };
  }

  async evaluateEmailSend(input: {
    userId: string;
    email: {
      to: string;
      cc?: string;
      bcc?: string;
      subject: string;
      body: string;
    };
    additionalSensitiveKeywords?: readonly string[];
  }) {
    validateOutgoingEmail(input.email);
    const classification = classifyEmailSensitivity(
      input.email,
      input.additionalSensitiveKeywords ?? config.sensitiveEmailKeywords,
    );
    const toolName = classification.sensitive
      ? 'gmail_send_sensitive'
      : 'gmail_send_ordinary';

    return this.evaluate({
      userId: input.userId,
      toolName,
      payload: {
        ...input.email,
        classificationReason: classification.reason,
      },
    });
  }

  async decide(input: {
    approvalId: string;
    userId: string;
    decision: ApprovalDecision;
  }) {
    const result = await this.repository.decide({
      ...input,
      decidedAt: new Date(),
    });
    if (!result) {
      return { status: 'not_found' as const, newlyDecided: false };
    }

    const { record, newlyDecided } = result;
    return {
      status: record.status,
      newlyDecided,
      approvalId: record.id,
      ...(record.status === 'approved' && newlyDecided
        ? {
            action: record.actionType,
            payload: record.payload,
          }
        : {}),
      ...(record.status === 'expired'
        ? { message: 'This approval has expired.' }
        : {}),
    };
  }

  async recordExecution(input: {
    approvalId: string;
    userId: string;
    actionType: string;
    payload: Record<string, unknown>;
    success: boolean;
  }) {
    const payloadHash = createHash('sha256')
      .update(JSON.stringify(input.payload))
      .digest('hex');
    await this.repository.recordExecution({
      approvalId: input.approvalId,
      userId: input.userId,
      actionType: input.actionType,
      payloadHash,
      success: input.success,
      occurredAt: new Date(),
    });
  }
}
