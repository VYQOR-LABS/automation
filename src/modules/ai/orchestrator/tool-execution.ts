import { logger } from '../../../lib/logger.js';
import type { ApprovalService } from '../../tools/approval.service.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { AiPlannedTool } from '../provider.js';
import type { OrchestratorRequest, OrchestratorTimings, ProviderToolResult } from './types.js';
import { validateToolPlan } from './tool-plan-validation.js';
import { elapsedMs, isStructuredToolResult } from './utils.js';
import type { ExecutionTraceService } from '../../observability/execution-trace.service.js';

type ToolExecutionOptions = {
  request: OrchestratorRequest;
  flowId: string;
  timings: OrchestratorTimings;
  toolList: ReturnType<ToolRegistry['list']>;
  toolRegistry: ToolRegistry;
  approvalService: ApprovalService;
  selectedTools: AiPlannedTool[];
  executionId: string;
  executionTrace?: ExecutionTraceService;
};

export type ToolExecutionResult =
  | { valid: false; reason: 'plan' | 'dependencies' }
  | {
      valid: true;
      providerToolResults: ProviderToolResult[];
      rawToolResults: unknown[];
      pendingApproval?: string;
    };

type ExecutionOutcome = {
  provider: ProviderToolResult;
  raw: unknown;
};

export async function executePlannedTools(options: ToolExecutionOptions): Promise<ToolExecutionResult> {
  const {
    request,
    flowId,
    timings,
    toolList,
    toolRegistry,
    approvalService,
    selectedTools,
    executionId,
    executionTrace,
  } = options;
  logger.info({
    flowId,
    userId: request.userId,
    selectedToolCount: selectedTools.length,
    selectedToolNames: selectedTools.map(({ name }) => name),
  }, 'ai.tool.plan_validation.started');
  const validation = validateToolPlan({
    flowId,
    userId: request.userId,
    toolList,
    toolRegistry,
    selectedTools,
  });
  if (!validation.valid) {
    logger.error({
      flowId,
      userId: request.userId,
      validationReason: validation.reason,
      invalidToolNames: validation.invalidToolNames,
    }, 'ai.tool.plan_validation.failed');
    await executionTrace?.record(executionId, {
      stage: 'tool_plan_validation',
      status: 'failed',
      output: { reason: validation.reason, invalidToolNames: validation.invalidToolNames },
    });
    return {
      valid: false,
      reason: validation.reason === 'invalid_dependencies' ||
        validation.reason === 'dependency_cycle'
        ? 'dependencies'
        : 'plan',
    };
  }
  const { executionPlan } = validation;
  logger.info({
    flowId,
    userId: request.userId,
    validatedToolCount: executionPlan.length,
    validatedToolNames: executionPlan.map(({ name }) => name),
  }, 'ai.tool.plan_validation.succeeded');
  await executionTrace?.record(executionId, {
    stage: 'tool_plan_validation',
    status: 'completed',
    output: { plan: executionPlan.map(({ name, dependsOn }) => ({ name, dependsOn })) },
  });

  const outcomes = new Map<string, ExecutionOutcome>();
  let pendingApproval: string | undefined;
  const remaining = new Map(executionPlan.map((tool) => [tool.name, tool]));
  while (remaining.size > 0) {
    const ready = [...remaining.values()]
      .filter((tool) => (tool.dependsOn ?? []).every((dependency) => outcomes.has(dependency)))
      .sort((left, right) => (left.priority ?? Number.MAX_SAFE_INTEGER) - (right.priority ?? Number.MAX_SAFE_INTEGER));
    if (ready.length === 0) {
      logger.error({ flowId, userId: request.userId, remainingTools: [...remaining.keys()] }, 'ai.planning.validation_failed');
      return { valid: false, reason: 'dependencies' };
    }

    const batch = await Promise.all(ready.map(async (plannedTool): Promise<[string, ExecutionOutcome]> => {
      const failedDependency = plannedTool.dependsOn?.find((dependency) =>
        !outcomes.get(dependency)?.provider.success);
      if (failedDependency) {
        const errorMessage = `Required tool ${failedDependency} did not complete successfully.`;
        const failure = {
          tool: plannedTool.name,
          success: false,
          error: { code: 'DEPENDENCY_FAILED', message: errorMessage },
        };
        return [plannedTool.name, { provider: failure, raw: failure }];
      }

      const approvalStartedAt = process.hrtime.bigint();
      await executionTrace?.record(executionId, {
        stage: 'approval_check',
        status: 'started',
        input: { tool: plannedTool.name, arguments: plannedTool.arguments },
      });
      const evaluation = await approvalService.evaluate({
        userId: request.userId,
        toolName: plannedTool.name,
        payload: plannedTool.arguments,
      });
      timings.approvalMs += elapsedMs(approvalStartedAt);
      logger.info({ flowId, userId: request.userId, tool: plannedTool.name, approvalStatus: evaluation.status, durationMs: timings.approvalMs }, 'ai.approval.completed');
      await executionTrace?.record(executionId, {
        stage: 'approval_check',
        status: 'completed',
        durationMs: elapsedMs(approvalStartedAt),
        output: { tool: plannedTool.name, status: evaluation.status, approved: evaluation.approved },
      });
      if (!evaluation.approved) {
        const approval = {
          tool: plannedTool.name,
          success: false,
          approvalRequired: true,
          approvalStatus: evaluation.status,
          approvalId: 'approvalId' in evaluation ? evaluation.approvalId : undefined,
          message: evaluation.message,
        };
        pendingApproval ??= evaluation.message;
        return [plannedTool.name, {
          provider: {
            tool: plannedTool.name,
            success: false,
            error: evaluation.message ?? 'Approval is required before execution.',
          },
          raw: approval,
        }];
      }

      const toolStartedAt = process.hrtime.bigint();
      await executionTrace?.record(executionId, {
        stage: `tool:${plannedTool.name}`,
        status: 'started',
        input: { arguments: plannedTool.arguments, dependencies: plannedTool.dependsOn ?? [] },
      });
      logger.info({
        flowId,
        userId: request.userId,
        tool: plannedTool.name,
        registryExecutionStarted: true,
        executionStartTimestamp: new Date().toISOString(),
        argumentKeys: Object.keys(plannedTool.arguments),
        queryLength: typeof plannedTool.arguments.query === 'string'
          ? plannedTool.arguments.query.length
          : undefined,
      }, 'ai.tool.execution.started');
      let raw: unknown;
      let providerResult: ProviderToolResult;
      let executionErrorName: string | undefined;
      try {
        raw = await toolRegistry.execute(plannedTool.name, {
          ...plannedTool.arguments,
          userId: request.userId,
          message: request.message,
          flowId,
          dependencyResults: Object.fromEntries((plannedTool.dependsOn ?? []).map((name) => [
            name,
            outcomes.get(name)?.raw,
          ])),
        });
        providerResult = isStructuredToolResult(raw)
          ? {
              tool: raw.tool,
              success: raw.success,
              ...('data' in raw ? { data: raw.data } : {}),
              ...(raw.error ? { error: raw.error } : {}),
            }
          : { tool: plannedTool.name, success: true, data: raw };
      } catch (error) {
        executionErrorName = error instanceof Error ? error.name : 'UnknownError';
        raw = {
          tool: plannedTool.name,
          success: false,
          error: 'The requested information could not be retrieved.',
        };
        providerResult = {
          tool: plannedTool.name,
          success: false,
          error: 'The requested information could not be retrieved.',
        };
      }
      const durationMs = elapsedMs(toolStartedAt);
      timings.toolMs += durationMs;
      const sizeBytes = Buffer.byteLength(JSON.stringify(raw ?? null));
      const recordCount = countRecords(raw);
      const resultLogFields = {
        flowId,
        userId: request.userId,
        tool: plannedTool.name,
        executionEndTimestamp: new Date().toISOString(),
        durationMs,
        success: providerResult.success,
        registryExecutionCompleted: true,
        resultSize: sizeBytes,
        recordCount,
      };
      if (providerResult.success) {
        logger.info(resultLogFields, 'ai.tool.execution.completed');
      } else {
        logger.error({
          ...resultLogFields,
          errorCode: getSafeErrorCode(providerResult),
          errorName: executionErrorName,
        }, 'ai.tool.execution.failed');
      }
      logger.info({
        flowId,
        userId: request.userId,
        tool: plannedTool.name,
        success: providerResult.success,
        resultSize: sizeBytes,
        recordCount,
        errorCode: getSafeErrorCode(providerResult),
      }, 'ai.tool.result');
      await executionTrace?.record(executionId, {
        stage: `tool:${plannedTool.name}`,
        status: providerResult.success ? 'completed' : 'failed',
        durationMs,
        output: raw,
        ...(executionErrorName ? { error: executionErrorName } : {}),
        metadata: { resultCount: recordCount, sizeBytes },
      });
      return [plannedTool.name, { provider: providerResult, raw }];
    }));
    for (const [name, outcome] of batch) {
      outcomes.set(name, outcome);
      remaining.delete(name);
    }
  }

  return {
    valid: true,
    providerToolResults: selectedTools.map((tool) => outcomes.get(tool.name)!.provider),
    rawToolResults: selectedTools.map((tool) => outcomes.get(tool.name)!.raw),
    pendingApproval,
  };
}

function getSafeErrorCode(result: ProviderToolResult): string | undefined {
  if (!result.error || typeof result.error === 'string') return undefined;
  return result.error.code;
}

function countRecords(value: unknown): number | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = 'data' in value ? (value as { data?: unknown }).data : value;
  if (!data || typeof data !== 'object') return undefined;
  for (const key of ['events', 'messages', 'results', 'items']) {
    if (key in data && Array.isArray((data as Record<string, unknown>)[key])) return ((data as Record<string, unknown>)[key] as unknown[]).length;
  }
  return undefined;
}
