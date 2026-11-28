import type { AiPlanningDecision } from './types.js';

export class PlanningJsonError extends Error {
  constructor(message = 'The planner response was not valid JSON.') {
    super(message);
    this.name = 'PlanningJsonError';
  }
}

export class PlanningSchemaError extends Error {
  constructor(message = 'The planner response did not match the planning schema.') {
    super(message);
    this.name = 'PlanningSchemaError';
  }
}

export function parsePlanningJson(raw: string): AiPlanningDecision {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1]?.trim();
  const candidates = [fenced, trimmed].filter((value): value is string => Boolean(value));
  let parsed: unknown;
  let jsonError: unknown;
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch (error) {
      jsonError = error;
    }
    const objectStart = candidate.indexOf('{');
    const objectEnd = candidate.lastIndexOf('}');
    if (objectStart >= 0 && objectEnd > objectStart) {
      try {
        parsed = JSON.parse(candidate.slice(objectStart, objectEnd + 1));
        break;
      } catch (error) {
        jsonError = error;
      }
    }
  }
  if (parsed === undefined) {
    throw new PlanningJsonError(jsonError instanceof Error ? jsonError.message : undefined);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PlanningSchemaError('Malformed planning decision.');
  }
  const root = parsed as Record<string, unknown>;
  const value = typeof root.decision === 'object' &&
    root.decision !== null &&
    !Array.isArray(root.decision)
    ? { ...root, ...(root.decision as Record<string, unknown>) }
    : root;
  const actions = [
    'respond_directly',
    'execute_tool',
    'execute_multiple_tools',
    'request_clarification',
    'require_approval',
  ];
  if (typeof value.action !== 'string' || !actions.includes(value.action)) {
    throw new PlanningSchemaError('Malformed planning decision.');
  }
  const objectValue = (input: unknown): input is Record<string, unknown> =>
    typeof input === 'object' && input !== null && !Array.isArray(input);
  const tools = value.tools;
  if (tools !== undefined && (!Array.isArray(tools) || tools.some((tool) =>
    !objectValue(tool) ||
    typeof tool.name !== 'string' ||
    !objectValue(tool.arguments) ||
    (tool.priority !== undefined && (!Number.isInteger(tool.priority) || (tool.priority as number) < 1)) ||
    (tool.dependsOn !== undefined && (!Array.isArray(tool.dependsOn) || tool.dependsOn.some((name) => typeof name !== 'string'))) ||
    (tool.requiresFullContent !== undefined && typeof tool.requiresFullContent !== 'boolean')
  ))) {
    throw new PlanningSchemaError('Malformed planner tool list.');
  }
  if (
    (value.action === 'execute_tool' || value.action === 'require_approval') &&
    typeof value.tool !== 'string' &&
    (!Array.isArray(tools) || tools.length !== 1)
  ) {
    throw new PlanningSchemaError('Planning decision requires a tool name.');
  }
  if (value.action === 'execute_multiple_tools' && (!Array.isArray(tools) || tools.length === 0)) {
    throw new PlanningSchemaError('Multiple-tool decisions require at least two tools.');
  }
  if (value.parameters !== undefined && !objectValue(value.parameters)) {
    throw new PlanningSchemaError('Planning parameters must be an object.');
  }
  if (value.confidence !== undefined && (
    typeof value.confidence !== 'number' ||
    !Number.isFinite(value.confidence) ||
    value.confidence < 0 ||
    value.confidence > 1
  )) {
    throw new PlanningSchemaError('Planning confidence must be between zero and one.');
  }
  return {
    action: value.action === 'execute_multiple_tools' && tools?.length === 1
      ? 'execute_tool'
      : value.action as AiPlanningDecision['action'],
    ...(typeof value.objective === 'string' ? { objective: value.objective } : {}),
    ...(Array.isArray(tools) ? {
      tools: tools.map((tool) => {
        const item = tool as Record<string, unknown>;
        return {
          name: item.name as string,
          arguments: item.arguments as Record<string, unknown>,
          ...(typeof item.priority === 'number' ? { priority: item.priority } : {}),
          ...(Array.isArray(item.dependsOn) ? { dependsOn: item.dependsOn as string[] } : {}),
          ...(typeof item.requiresFullContent === 'boolean'
            ? { requiresFullContent: item.requiresFullContent }
            : {}),
        };
      }),
    } : {}),
    ...(typeof value.tool === 'string' ? { tool: value.tool } : {}),
    ...(objectValue(value.parameters) ? { parameters: value.parameters } : {}),
    ...(typeof value.clarification === 'string' ? { clarification: value.clarification } : {}),
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
    ...(typeof value.confidence === 'number' ? { confidence: value.confidence } : {}),
    ...(Array.isArray(value.entities) && value.entities.every((item) => typeof item === 'string')
      ? { entities: value.entities as string[] }
      : {}),
    ...(Array.isArray(value.searchCriteria) && value.searchCriteria.every((item) => typeof item === 'string')
      ? { searchCriteria: value.searchCriteria as string[] }
      : {}),
  };
}
