import { ZodError } from 'zod';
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

export type ToolPlanFailure = {
  tool?: string;
  code: string;
  failedRule: string;
  explanation: string;
  argumentIssues?: Array<{
    path: string[];
    code: string;
    message: string;
    expected?: string;
    allowedValues?: string[];
    validationRule?: string;
    suppliedValue?: unknown;
  }>;
};

export type ToolPlanValidation =
  | {
      valid: false;
      reason: 'unknown_tool' | 'invalid_arguments' | 'duplicate_tools' | 'invalid_dependencies' | 'dependency_cycle';
      code: string;
      failedRule: string;
      explanation: string;
      invalidToolNames?: string[];
      failures: ToolPlanFailure[];
    }
  | { valid: true; executionPlan: AiPlannedTool[]; failures: ToolPlanFailure[] };

const calendarPeriods = [
  'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight', 'tomorrow',
  'this_week', 'this_weekend', 'next_week', 'last_week', 'this_month', 'last_month',
  'next_month', 'upcoming',
];

function getArgumentIssues(
  error: unknown,
  tool: string,
  arguments_: Record<string, unknown>,
) {
  if (!(error instanceof ZodError)) {
    return [{
      path: [],
      code: 'VALIDATION_ERROR',
      message: 'Arguments did not match the registered tool schema.',
    }];
  }
  return error.issues.flatMap((issue) => {
    const unknownKeys = 'keys' in issue && Array.isArray(issue.keys)
      ? issue.keys.map(String)
      : undefined;
    const paths = unknownKeys?.length
      ? unknownKeys.map((key) => [...issue.path.map(String), key])
      : [issue.path.map(String)];
    return paths.map((path) => {
      const field = path.at(-1);
      const expected = tool === 'calendar_lookup'
        ? field === 'period' ? 'A supported calendar period.'
          : field === 'timeZone' ? 'A valid IANA timezone identifier.'
            : field === 'startDate' || field === 'endDate'
              ? 'A real date in YYYY-MM-DD format.'
              : field === 'q' ? 'A non-empty search string up to 200 characters.'
                : field === 'maxResults' || field === 'requiresFullContent'
                  ? 'Gmail-only argument; Calendar does not accept this field.'
                : 'A registered Calendar lookup argument.'
        : 'expected' in issue && typeof issue.expected === 'string'
          ? issue.expected
          : undefined;
      const value = field ? arguments_[field] : undefined;
      const isCalendar = tool === 'calendar_lookup';
      const allowedValues = isCalendar && field === 'period' ? calendarPeriods : undefined;
      const validationRule = isCalendar
        ? field === 'period' ? 'supported_calendar_period'
          : field === 'timeZone' ? 'iana_timezone'
            : field === 'startDate' || field === 'endDate' ? 'iso_calendar_date'
              : field === 'q' ? 'non_empty_search_string'
                : field === 'maxResults' || field === 'requiresFullContent'
                  ? 'source_specific_tool_argument'
                : 'registered_calendar_argument'
        : undefined;
      const suppliedValue = !isCalendar || value === undefined
        ? undefined
        : field === 'q'
          ? typeof value === 'string' && value.length === 0 ? '' : '[redacted]'
          : field === 'maxResults' && typeof value === 'number' && Number.isFinite(value)
            ? value
            : ['period', 'timeZone', 'startDate', 'endDate', 'requiresFullContent'].includes(field ?? '')
            ? typeof value === 'string' && value.length > 100
              ? `${value.slice(0, 100)}…`
              : value
            : '[redacted]';

      return {
        path,
        code: issue.code,
        message: issue.message,
        ...(expected ? { expected } : {}),
        ...(allowedValues ? { allowedValues } : {}),
        ...(validationRule ? { validationRule } : {}),
        ...(suppliedValue !== undefined ? { suppliedValue } : {}),
      };
    });
  });
}

export function validateToolPlan(options: ValidationOptions): ToolPlanValidation {
  const { flowId, userId, toolList, toolRegistry, selectedTools } = options;
  const executionPlan: AiPlannedTool[] = [];
  const invalidToolNames: string[] = [];
  const failures: ToolPlanFailure[] = [];

  for (const plannedTool of selectedTools) {
    const registered = toolList.find((tool) => tool.name === plannedTool.name);
    if (!registered) {
      invalidToolNames.push(plannedTool.name);
      failures.push({
        tool: plannedTool.name,
        code: 'UNKNOWN_TOOL',
        failedRule: 'registered_tool',
        explanation: 'The selected tool is not registered.',
      });
      continue;
    }
    try {
      executionPlan.push({
        ...plannedTool,
        arguments: toolRegistry.validateInput(plannedTool.name, plannedTool.arguments),
      });
    } catch (error) {
      invalidToolNames.push(plannedTool.name);
      const argumentIssues = getArgumentIssues(error, plannedTool.name, plannedTool.arguments);
      failures.push({
        tool: plannedTool.name,
        code: 'INVALID_ARGUMENTS',
        failedRule: 'tool_argument_schema',
        explanation: argumentIssues.map(({ path, message }) =>
          `${plannedTool.name}${path.length ? `.${path.join('.')}` : ''}: ${message}`).join(' '),
        argumentIssues,
      });
    }
  }

  if (invalidToolNames.length > 0) {
    logger.error({
      flowId,
      userId,
      validationReason: 'per_tool_invalid',
      invalidToolCount: invalidToolNames.length,
      invalidToolNames,
    }, 'ai.planning.validation_failed');
  }

  const duplicateNames = selectedTools.some((tool, index) =>
    selectedTools.findIndex((candidate) => candidate.name === tool.name) !== index);
  const selectedToolNames = new Set(selectedTools.map(({ name }) => name));
  const invalidDependencies = selectedTools.some((tool) =>
    tool.dependsOn?.some((dependency) =>
      dependency === tool.name || !selectedToolNames.has(dependency)));
  const dependencyState = new Map<string, 'visiting' | 'done'>();
  const hasDependencyCycle = (name: string): boolean => {
    const state = dependencyState.get(name);
    if (state === 'visiting') return true;
    if (state === 'done') return false;
    dependencyState.set(name, 'visiting');
    const current = selectedTools.find((tool) => tool.name === name);
    if (current?.dependsOn?.some(hasDependencyCycle)) return true;
    dependencyState.set(name, 'done');
    return false;
  };
  const dependencyCycle = selectedTools.some((tool) => hasDependencyCycle(tool.name));
  if (duplicateNames || invalidDependencies || dependencyCycle) {
    const reason = duplicateNames
      ? 'duplicate_tools'
      : invalidDependencies
        ? 'invalid_dependencies'
        : 'dependency_cycle';
    const failure = duplicateNames
      ? {
          code: 'DUPLICATE_TOOLS',
          failedRule: 'unique_tool_selection',
          explanation: 'A tool may only appear once in the execution plan.',
        }
      : invalidDependencies
        ? {
            code: 'INVALID_DEPENDENCIES',
            failedRule: 'dependency_references',
            explanation: 'Every dependency must refer to a different tool selected in this plan.',
          }
        : {
            code: 'DEPENDENCY_CYCLE',
            failedRule: 'acyclic_dependencies',
            explanation: 'Tool dependencies must not form a cycle.',
          };
    logger.error({ flowId, userId, validationReason: reason }, 'ai.planning.validation_failed');
    return { valid: false, reason, ...failure, failures: [failure] };
  }

  return { valid: true, executionPlan, failures };
}
