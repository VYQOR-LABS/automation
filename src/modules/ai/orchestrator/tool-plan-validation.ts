import { logger } from '../../../lib/logger.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { AiPlannedTool } from '../provider.js';

type ValidationOptions = {
  flowId: string;
  userId: string;
  toolList: ReturnType<ToolRegistry['list']>;
  toolRegistry: ToolRegistry;
  selectedTools: AiPlannedTool[];
};

export type ToolPlanValidation =
  | {
      valid: false;
      reason: 'unknown_tool' | 'invalid_arguments' | 'duplicate_tools' | 'invalid_dependencies' | 'dependency_cycle';
      invalidToolNames?: string[];
    }
  | { valid: true; executionPlan: AiPlannedTool[] };

export function validateToolPlan(options: ValidationOptions): ToolPlanValidation {
  const { flowId, userId, toolList, toolRegistry, selectedTools } = options;
  const executionPlan: AiPlannedTool[] = [];
  const invalidToolNames: string[] = [];
  let invalidReason: 'unknown_tool' | 'invalid_arguments' | undefined;

  for (const plannedTool of selectedTools) {
    const registered = toolList.find((tool) => tool.name === plannedTool.name);
    if (!registered) {
      invalidToolNames.push(plannedTool.name);
      invalidReason ??= 'unknown_tool';
      continue;
    }
    try {
      executionPlan.push({
        ...plannedTool,
        arguments: toolRegistry.validateInput(plannedTool.name, plannedTool.arguments),
      });
    } catch {
      invalidToolNames.push(plannedTool.name);
      invalidReason ??= 'invalid_arguments';
    }
  }

  if (invalidToolNames.length > 0) {
    logger.error({
      flowId,
      userId,
      validationReason: invalidReason,
      invalidToolCount: invalidToolNames.length,
      invalidToolNames,
    }, 'ai.planning.validation_failed');
    return { valid: false, reason: invalidReason ?? 'invalid_arguments', invalidToolNames };
  }

  const duplicateNames = executionPlan.some((tool, index) =>
    executionPlan.findIndex((candidate) => candidate.name === tool.name) !== index);
  const invalidDependencies = executionPlan.some((tool) =>
    tool.dependsOn?.some((dependency) =>
      dependency === tool.name || !executionPlan.some((candidate) => candidate.name === dependency)));
  const dependencyState = new Map<string, 'visiting' | 'done'>();
  const hasDependencyCycle = (name: string): boolean => {
    const state = dependencyState.get(name);
    if (state === 'visiting') return true;
    if (state === 'done') return false;
    dependencyState.set(name, 'visiting');
    const current = executionPlan.find((tool) => tool.name === name);
    if (current?.dependsOn?.some(hasDependencyCycle)) return true;
    dependencyState.set(name, 'done');
    return false;
  };
  const dependencyCycle = executionPlan.some((tool) => hasDependencyCycle(tool.name));
  if (duplicateNames || invalidDependencies || dependencyCycle) {
    const reason = duplicateNames
      ? 'duplicate_tools'
      : invalidDependencies
        ? 'invalid_dependencies'
        : 'dependency_cycle';
    logger.error({ flowId, userId, validationReason: reason }, 'ai.planning.validation_failed');
    return { valid: false, reason };
  }

  return { valid: true, executionPlan };
}
