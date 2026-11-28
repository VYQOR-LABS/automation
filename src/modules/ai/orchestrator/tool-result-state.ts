import type { AiProviderInput } from '../provider.js';

type ToolResult = NonNullable<AiProviderInput['toolResults']>[number];

export type ToolExecutionState =
  | { tool: string; status: 'success'; resultCount: number }
  | { tool: string; status: 'success_empty'; resultCount: 0 }
  | { tool: string; status: 'partial'; resultCount: number; failedResultCount: number }
  | { tool: string; status: 'authentication_required'; errorCode?: string }
  | { tool: string; status: 'unauthorized'; errorCode?: string }
  | { tool: string; status: 'failed'; errorCode?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function countRecords(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  if (!isRecord(data)) return data === undefined || data === null ? 0 : 1;
  for (const key of ['messages', 'events', 'results', 'matches', 'rankedMatches']) {
    if (Array.isArray(data[key])) return data[key].length;
  }
  return Object.keys(data).length > 0 ? 1 : 0;
}

export function getToolExecutionState(result: ToolResult): ToolExecutionState {
  if (!result.success) {
    const error = typeof result.error === 'object' && result.error !== null
      ? result.error
      : undefined;
    const errorCode = error?.code;
    const code = errorCode?.toUpperCase() ?? '';
    if (/AUTHENTICATION|NOT_CONNECTED|REFRESH_TOKEN|RECONNECT/.test(code)) {
      return { tool: result.tool, status: 'authentication_required', ...(errorCode ? { errorCode } : {}) };
    }
    if (/AUTHORIZATION|PERMISSION|SCOPE|FORBIDDEN/.test(code)) {
      return { tool: result.tool, status: 'unauthorized', ...(errorCode ? { errorCode } : {}) };
    }
    return { tool: result.tool, status: 'failed', ...(errorCode ? { errorCode } : {}) };
  }

  const data = result.data;
  const resultCount = countRecords(data);
  if (isRecord(data) && isRecord(data.retrieval)) {
    const failedResultCount =
      (typeof data.retrieval.failedMessageCount === 'number'
        ? data.retrieval.failedMessageCount
        : 0) +
      (typeof data.retrieval.failedQueryCount === 'number'
        ? data.retrieval.failedQueryCount
        : 0);
    if (failedResultCount > 0) {
      return { tool: result.tool, status: 'partial', resultCount, failedResultCount };
    }
  }
  if (resultCount === 0) {
    return { tool: result.tool, status: 'success_empty', resultCount: 0 };
  }
  return { tool: result.tool, status: 'success', resultCount };
}

export function deriveToolExecutionStates(results: ToolResult[]): ToolExecutionState[] {
  return results.map(getToolExecutionState);
}
