import { z } from 'zod';
import type { AiPlanningDecision } from './types.js';

export type PlanningValidationIssue = {
  path: string[];
  code: string;
  message: string;
};

export class PlanningJsonError extends Error {
  constructor(message = 'The planner response was not valid JSON.') {
    super(message);
    this.name = 'PlanningJsonError';
  }
}

export class PlanningSchemaError extends Error {
  constructor(
    message = 'The planner response did not match the planning schema.',
    readonly issues: PlanningValidationIssue[] = [],
  ) {
    super(message);
    this.name = 'PlanningSchemaError';
  }
}

const plannedToolSchema = z.object({
  name: z.string().trim().min(1),
  arguments: z.record(z.string(), z.unknown()),
  priority: z.number().int().min(1).optional(),
  dependsOn: z.array(z.string()).optional(),
  requiresFullContent: z.boolean().optional(),
}).strict();

const planningDecisionSchema = z.object({
  action: z.enum([
    'respond_directly',
    'execute_tool',
    'execute_multiple_tools',
    'request_clarification',
    'require_approval',
  ]),
  objective: z.string().optional(),
  tools: z.array(plannedToolSchema).optional(),
  tool: z.string().trim().min(1).optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  clarification: z.string().optional(),
  reason: z.string().optional(),
  confidence: z.number().finite().min(0).max(1).optional(),
  entities: z.array(z.string()).optional(),
  searchCriteria: z.array(z.string()).optional(),
}).strict().superRefine((decision, context) => {
  if (decision.action === 'execute_tool' || decision.action === 'require_approval') {
    if (!decision.tool && decision.tools?.length !== 1) {
      context.addIssue({
        code: 'custom',
        path: ['tool'],
        message: 'A single-tool decision requires a tool name or exactly one planned tool.',
      });
    }
    if (
      decision.tool &&
      decision.tools?.length === 1 &&
      decision.tools[0]?.name !== decision.tool
    ) {
      context.addIssue({
        code: 'custom',
        path: ['tool'],
        message: 'The legacy tool name must match the single planned tool.',
      });
    }
  }
  if (decision.action === 'execute_multiple_tools' && (decision.tools?.length ?? 0) < 2) {
    context.addIssue({
      code: 'custom',
      path: ['tools'],
      message: 'A multiple-tool decision requires at least two planned tools.',
    });
  }
});

function schemaErrorFromIssues(issues: z.core.$ZodIssue[]) {
  const validationIssues = issues.map((issue) => ({
    path: issue.path.map(String),
    code: issue.code,
    message: issue.message,
  }));
  const summary = validationIssues.map(({ path, message }) =>
    `${path.length ? path.join('.') : '<root>'}: ${message}`).join('; ');
  return new PlanningSchemaError(
    summary ? `Planning decision validation failed: ${summary}` : undefined,
    validationIssues,
  );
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
    throw new PlanningSchemaError('Planning decision validation failed: <root>: expected an object.', [{
      path: [],
      code: 'invalid_type',
      message: 'Expected an object.',
    }]);
  }

  const root = parsed as Record<string, unknown>;
  const nestedDecision = typeof root.decision === 'object' &&
    root.decision !== null &&
    !Array.isArray(root.decision)
    ? root.decision as Record<string, unknown>
    : undefined;
  const outerFields = Object.fromEntries(Object.entries(root).filter(([key]) =>
    key !== 'decision' && key !== 'toolOutput'));
  let value = nestedDecision
    ? { ...outerFields, ...nestedDecision }
    : root;
  const plannedTools = Array.isArray(value.tools) ? value.tools : [];
  if (
    value.action === 'execute_multiple_tools' &&
    plannedTools.length >= 2 &&
    typeof value.tool === 'string' &&
    !value.tool.trim()
  ) {
    const { tool: _emptyLegacyTool, ...withoutLegacyTool } = value;
    value = withoutLegacyTool;
  }
  const result = planningDecisionSchema.safeParse(value);
  if (!result.success) throw schemaErrorFromIssues(result.error.issues);

  const decision = result.data;
  return {
    action: decision.action,
    ...(decision.objective !== undefined ? { objective: decision.objective } : {}),
    ...(decision.tools !== undefined ? { tools: decision.tools } : {}),
    ...(decision.tool !== undefined ? { tool: decision.tool } : {}),
    ...(decision.parameters !== undefined ? { parameters: decision.parameters } : {}),
    ...(decision.clarification !== undefined ? { clarification: decision.clarification } : {}),
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
    ...(decision.confidence !== undefined ? { confidence: decision.confidence } : {}),
    ...(decision.entities !== undefined ? { entities: decision.entities } : {}),
    ...(decision.searchCriteria !== undefined ? { searchCriteria: decision.searchCriteria } : {}),
  };
}
