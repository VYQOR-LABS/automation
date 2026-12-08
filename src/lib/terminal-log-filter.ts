const visibleStages: Record<string, { stage: string; status: 'success' | 'fallback' }> = {
  'flow_complete.state': { stage: 'booking_mode', status: 'success' },
  'ai.memory.completed': { stage: 'memory', status: 'success' },
  'ai.intelligence.completed': { stage: 'understanding', status: 'success' },
  'ai.planning.completed': { stage: 'planning', status: 'success' },
  'ai.planning.fallback': { stage: 'planning', status: 'fallback' },
  'ai.tool.execution.completed': { stage: 'tool_execution', status: 'success' },
  'ai.synthesis.completed': { stage: 'response_generation', status: 'success' },
  'ai.delivery.completed': { stage: 'delivery', status: 'success' },
  'ai.request.completed': { stage: 'request', status: 'success' },
};

const flowSummaryFields = [
  'flowId',
  'provider',
  'model',
  'tool',
  'durationMs',
  'reason',
  'customerIntent',
  'flowComplete',
  'mode',
  'deliveryStatus',
] as const;

function getStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const names = value.map((item) => {
    if (typeof item === 'string') return item;
    if (typeof item !== 'object' || item === null || !('name' in item)) return undefined;
    return typeof item.name === 'string' ? item.name : undefined;
  });
  return names.every((name): name is string => name !== undefined)
    ? names
    : undefined;
}

export function summarizeFlowStageLog(
  message: string,
  fields: unknown,
): { fields: Record<string, unknown>; message: string } | undefined {
  const stage = visibleStages[message];
  if (!stage) return undefined;

  const source = typeof fields === 'object' && fields !== null
    ? fields as Record<string, unknown>
    : {};
  const summary: Record<string, unknown> = {
    stage: stage.stage,
    status: stage.status,
  };

  for (const key of flowSummaryFields) {
    const value = source[key];
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      (Array.isArray(value) && value.every((item) => typeof item === 'string'))
    ) {
      summary[key] = value;
    }
  }
  if (stage.stage === 'understanding') {
    if (typeof source.intent === 'string') summary.intent = source.intent;
    const customerIntents = getStringList(source.customerIntents);
    if (customerIntents) summary.customerIntents = customerIntents;
  }
  if (stage.stage === 'planning') {
    const action = source.parsedDecision ?? source.action;
    if (typeof action === 'string') summary.action = action;
    const selectedTools = getStringList(source.selectedTools ?? source.selectedToolNames);
    if (selectedTools) summary.selectedTools = selectedTools;
    if (typeof source.clarificationRequired === 'boolean') {
      summary.clarificationRequired = source.clarificationRequired;
    }
    if (typeof source.approvalRequired === 'boolean') {
      summary.approvalRequired = source.approvalRequired;
    }
  }

  const description = stage.stage === 'understanding' && typeof summary.intent === 'string'
    ? `understanding succeeded: ${summary.intent}`
    : stage.stage === 'planning' && typeof summary.action === 'string'
      ? `planning ${stage.status === 'success' ? 'succeeded' : 'fallback'}: ${summary.action}`
      : stage.status === 'fallback'
        ? `${stage.stage} fallback`
        : `${stage.stage} succeeded`;
  return {
    fields: summary,
    message: description,
  };
}
