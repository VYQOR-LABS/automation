export type ToolRisk = 'low' | 'medium' | 'high';
export type ApprovalDecision = 'approve' | 'reject';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export const ACTION_RISK: Readonly<Record<string, ToolRisk>> = {
  memory_search: 'low',
  calendar_lookup: 'low',
  calendar_scheduling_lookup: 'low',
  calendar_create: 'low',
  calendar_update: 'medium',
  calendar_delete: 'high',
  gmail_search: 'low',
  gmail_read: 'low',
  gmail_send_ordinary: 'low',
  gmail_send_sensitive: 'high',
  gmail_delete: 'high',
  gmail_forward_sensitive: 'high',
};

export type ApprovalRecord = {
  id: string;
  userId: string;
  actionType: string;
  actionTarget: string | null;
  payload: Record<string, unknown>;
  status: ApprovalStatus;
  expiresAt: Date | null;
};

export type ApprovalRepository = {
  create(input: {
    id: string;
    userId: string;
    actionType: string;
    actionTarget: string | null;
    payload: Record<string, unknown>;
    expiresAt: Date;
  }): Promise<ApprovalRecord>;
  decide(input: {
    approvalId: string;
    userId: string;
    decision: ApprovalDecision;
    decidedAt: Date;
  }): Promise<{ record: ApprovalRecord; newlyDecided: boolean } | null>;
  recordExecution(input: {
    approvalId: string;
    userId: string;
    actionType: string;
    payloadHash: string;
    success: boolean;
    occurredAt: Date;
  }): Promise<void>;
};
