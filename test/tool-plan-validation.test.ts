import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { logger } from '../src/lib/logger.js';
import { executePlannedTools } from '../src/modules/ai/orchestrator/tool-execution.js';
import type { OrchestratorTimings } from '../src/modules/ai/orchestrator/types.js';
import type { ExecutionStageEvent } from '../src/modules/observability/execution-trace.service.js';
import { ApprovalService } from '../src/modules/tools/approval.service.js';
import { ToolRegistry } from '../src/modules/tools/tool-registry.js';
import { validateToolPlan } from '../src/modules/ai/orchestrator/tool-plan-validation.js';
import {
  gmailSearchArgumentsSchema,
  gmailSearchParameters,
} from '../src/modules/google/gmail-search-schema.js';

test('rejects an invalid Calendar tool but executes the independent valid Gmail tool', async () => {
  const registry = new ToolRegistry();
  const executionCalls: string[] = [];
  registry.register({
    name: 'calendar_lookup',
    description: 'Inspect calendar events.',
    risk: 'low',
    parameters: { type: 'object', properties: {} },
    validateInput: (input) => z.object({
      q: z.string().optional(),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
      timeZone: z.string().optional(),
    }).strict().superRefine((value, context) => {
      if (!value.startDate) return;
      const parsed = new Date(`${value.startDate}T00:00:00.000Z`);
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value.startDate) {
        context.addIssue({ code: 'custom', path: ['startDate'], message: 'Invalid start date.' });
      }
    }).parse(input),
    async execute() {
      executionCalls.push('calendar_lookup');
      return {};
    },
  });
  registry.register({
    name: 'gmail_search',
    description: 'Search Gmail messages.',
    risk: 'low',
    parameters: { type: 'object', properties: {} },
    validateInput: (input) => z.object({ query: z.string() }).strict().parse(input),
    async execute() {
      executionCalls.push('gmail_search');
      return {};
    },
  });

  const traceEvents: ExecutionStageEvent[] = [];
  const result = await executePlannedTools({
    request: {
      userId: 'user-1',
      message: 'Analyze my emails and LinkedIn notifications related to PayAssure on 2026-02-30.',
    },
    flowId: 'flow-1',
    timings: {
      memoryMs: 0,
      planningMs: 0,
      approvalMs: 0,
      toolMs: 0,
      synthesisMs: 0,
      deliveryMs: 0,
      totalMs: 0,
    } satisfies OrchestratorTimings,
    toolList: registry.list(),
    toolRegistry: registry,
    approvalService: new ApprovalService(true),
    selectedTools: [
      {
        name: 'gmail_search',
        arguments: { query: 'PayAssure' },
        priority: 1,
        dependsOn: ['calendar_lookup'],
      },
      {
        name: 'calendar_lookup',
        arguments: {
          q: 'Austine Jefwa',
          startDate: '2026-02-30',
          endDate: null,
          timeZone: 'UTC',
        },
        priority: 2,
      },
    ],
    executionId: 'execution-1',
    executionTrace: {
      async record(_executionId, event) {
        traceEvents.push(event);
        return undefined;
      },
    },
  });

  assert.equal(result.valid, true);
  if (!result.valid) throw new Error('Expected partial tool execution to proceed.');
  assert.deepEqual(result.providerToolResults.map(({ tool, success }) => ({ tool, success })), [
    { tool: 'gmail_search', success: true },
    { tool: 'calendar_lookup', success: false },
  ]);
  assert.deepEqual(executionCalls, ['gmail_search']);
  const validationEvent = traceEvents.find(({ stage }) => stage === 'tool_plan_validation');
  assert.ok(validationEvent);
  assert.equal(validationEvent.status, 'failed');
  assert.ok(typeof validationEvent.durationMs === 'number');
  assert.equal((validationEvent.output as { status: string }).status, 'partially_validated');
  assert.deepEqual(
    (validationEvent.output as { toolStatuses: Array<{ tool: string; validationStatus: string; executionStatus: string }> })
      .toolStatuses.map(({ tool, validationStatus, executionStatus }) => ({
        tool,
        validationStatus,
        executionStatus,
      })),
    [
      { tool: 'gmail_search', validationStatus: 'valid', executionStatus: 'pending' },
      { tool: 'calendar_lookup', validationStatus: 'invalid', executionStatus: 'skipped' },
    ],
  );
  const failure = (validationEvent.output as { failures: Array<{ tool: string; code: string; failedRule: string; explanation: string }> })
    .failures[0];
  assert.equal(failure?.tool, 'calendar_lookup');
  assert.equal(failure?.code, 'INVALID_ARGUMENTS');
  assert.equal(failure?.failedRule, 'tool_argument_schema');
  assert.match(failure?.explanation ?? '', /calendar_lookup\.startDate: Invalid start date/);
  assert.deepEqual(
    (validationEvent.output as { failures: Array<{ argumentIssues: Array<{ path: string[]; code: string; expected?: string }> }> })
      .failures[0]?.argumentIssues?.map(({ path, code, expected }) => ({ path, code, expected })),
    [
      { path: ['startDate'], code: 'custom', expected: 'A real date in YYYY-MM-DD format.' },
    ],
  );
  assert.ok(traceEvents.some(({ stage, status }) => stage === 'tool:calendar_lookup' && status === 'skipped'));
});

test('Calendar validation failures expose field, supplied value, expected format, and rule', () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'calendar_lookup',
    description: 'Inspect calendar events.',
    risk: 'low',
    parameters: { type: 'object', properties: {} },
    validateInput(input) {
      return z.object({
        period: z.enum(['today', 'upcoming']).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      }).strict().parse(input);
    },
    async execute() {
      return {};
    },
  });

  const validation = validateToolPlan({
    flowId: 'flow-calendar-diagnostic',
    userId: 'user-1',
    toolList: registry.list(),
    toolRegistry: registry,
    selectedTools: [{
      name: 'calendar_lookup',
      arguments: {
        period: 'upcoming',
        endDate: '2inclusive',
        requiresFullContent: false,
        maxResults: 10,
      },
    }],
  });

  assert.equal(validation.valid, true);
  if (!validation.valid) throw new Error('Expected the invalid tool to be isolated.');
  const failure = validation.failures[0];
  assert.equal(failure?.code, 'INVALID_ARGUMENTS');
  const dateIssue = failure?.argumentIssues?.find(({ path }) => path[0] === 'endDate');
  assert.equal(dateIssue?.suppliedValue, '2inclusive');
  assert.equal(dateIssue?.expected, 'A real date in YYYY-MM-DD format.');
  assert.equal(dateIssue?.validationRule, 'iso_calendar_date');
  const metadataIssue = failure?.argumentIssues?.find(({ path }) => path[0] === 'requiresFullContent');
  assert.equal(metadataIssue?.suppliedValue, false);
  assert.equal(metadataIssue?.validationRule, 'source_specific_tool_argument');
  const limitIssue = failure?.argumentIssues?.find(({ path }) => path[0] === 'maxResults');
  assert.equal(limitIssue?.suppliedValue, 10);
  assert.equal(limitIssue?.expected, 'Gmail-only argument; Calendar does not accept this field.');
  assert.equal(limitIssue?.validationRule, 'source_specific_tool_argument');
});

test('Gmail validation diagnostics include schema details without logging supplied private text', (t) => {
  let diagnostic: Record<string, unknown> | undefined;
  t.mock.method(logger, 'error', (fields: Record<string, unknown>, event: string) => {
    if (event === 'ai.planning.validation_failed') diagnostic = fields;
  });
  const registry = new ToolRegistry();
  registry.register({
    name: 'gmail_search',
    description: 'Search Gmail messages.',
    risk: 'low',
    parameters: gmailSearchParameters,
    validateInput: (input) => gmailSearchArgumentsSchema.parse(input),
    async execute() {
      return {};
    },
  });
  const privateText = 'client@example.test';
  const invalidQuery = 'x'.repeat(1090);
  const validation = validateToolPlan({
    flowId: 'flow-gmail-diagnostic',
    userId: 'private-user-id',
    toolList: registry.list(),
    toolRegistry: registry,
    selectedTools: [{
      name: 'gmail_search',
      arguments: {
        query: invalidQuery,
        requestedEntities: [privateText],
        unexpectedField: privateText,
      },
    }],
  });

  assert.equal(validation.valid, true);
  assert.equal(validation.failures[0]?.code, 'INVALID_ARGUMENTS');
  const serializedDiagnostic = JSON.stringify(diagnostic);
  assert.ok(serializedDiagnostic);
  assert.equal(serializedDiagnostic.includes(privateText), false);
  assert.equal(serializedDiagnostic.includes(invalidQuery), false);
  assert.equal(serializedDiagnostic.includes('private-user-id'), false);
  const toolCall = (diagnostic?.toolCalls as Array<{
    tool: string;
    argumentKeys: string[];
    argumentTypes: Record<string, string>;
    sanitizedArguments: Record<string, unknown>;
  }>)[0];
  assert.equal(toolCall?.tool, 'gmail_search');
  assert.deepEqual(toolCall?.argumentKeys, ['query', 'requestedEntities', 'unexpectedField']);
  assert.equal(toolCall?.argumentTypes.query, 'string');
  assert.deepEqual(toolCall?.sanitizedArguments.query, '[REDACTED:string length=1090]');
  const failures = diagnostic?.failures as Array<{
    issues: Array<{
      path: string[];
      code: string;
      message: string;
      expected?: string;
      allowedValues?: string[];
      validationRule?: string;
      suppliedValue?: unknown;
    }>;
  }>;
  const queryIssue = failures[0]?.issues.find(({ path }) => path[0] === 'query');
  assert.deepEqual(queryIssue, {
    path: ['query'],
    code: 'too_big',
    message: 'Too big: expected string to have <=500 characters',
    expected: 'At most 500 characters allowed.',
    validationRule: 'maximum_string:500',
    suppliedValue: '[REDACTED:string length=1090]',
  });
  assert.ok(failures[0]?.issues.some(({ path, validationRule }) =>
    path[0] === 'unexpectedField' && validationRule === 'strict_object_keys'));
});

test('preserves genuine dependency order and dependency results', async () => {
  const registry = new ToolRegistry();
  const calls: string[] = [];
  registry.register({
    name: 'memory_search',
    description: 'Search saved context.',
    risk: 'low',
    validateInput: (input) => z.object({ query: z.string() }).strict().parse(input),
    async execute() {
      calls.push('memory_search');
      return { notes: ['meeting detail'] };
    },
  });
  registry.register({
    name: 'gmail_search',
    description: 'Search Gmail.',
    risk: 'low',
    validateInput: (input) => z.object({ query: z.string() }).strict().parse(input),
    async execute(input) {
      calls.push('gmail_search');
      assert.deepEqual(input.dependencyResults, {
        memory_search: { notes: ['meeting detail'] },
      });
      return { messages: [] };
    },
  });

  const result = await executePlannedTools({
    request: { userId: 'user-1', message: 'Search emails using saved context.' },
    flowId: 'flow-1',
    timings: {
      memoryMs: 0,
      planningMs: 0,
      approvalMs: 0,
      toolMs: 0,
      synthesisMs: 0,
      deliveryMs: 0,
      totalMs: 0,
    },
    toolList: registry.list(),
    toolRegistry: registry,
    approvalService: new ApprovalService(true),
    selectedTools: [
      { name: 'memory_search', arguments: { query: 'meeting' }, priority: 1 },
      {
        name: 'gmail_search',
        arguments: { query: 'meeting' },
        priority: 2,
        dependsOn: ['memory_search'],
      },
    ],
    executionId: 'execution-dependency',
  });

  assert.equal(result.valid, true);
  assert.deepEqual(calls, ['memory_search', 'gmail_search']);
});

test('a failed dependency blocks its dependent tool but does not invoke it', async () => {
  const registry = new ToolRegistry();
  const calls: string[] = [];
  registry.register({
    name: 'memory_search',
    description: 'Search saved context.',
    risk: 'low',
    validateInput: (input) => z.object({ query: z.string() }).strict().parse(input),
    async execute() {
      calls.push('memory_search');
      return { notes: [] };
    },
  });
  registry.register({
    name: 'gmail_search',
    description: 'Search Gmail.',
    risk: 'low',
    validateInput: (input) => z.object({ query: z.string() }).strict().parse(input),
    async execute() {
      calls.push('gmail_search');
      return { messages: [] };
    },
  });

  const result = await executePlannedTools({
    request: { userId: 'user-1', message: 'Search emails using saved context.' },
    flowId: 'flow-1',
    timings: {
      memoryMs: 0,
      planningMs: 0,
      approvalMs: 0,
      toolMs: 0,
      synthesisMs: 0,
      deliveryMs: 0,
      totalMs: 0,
    },
    toolList: registry.list(),
    toolRegistry: registry,
    approvalService: new ApprovalService(true),
    selectedTools: [
      { name: 'memory_search', arguments: {}, priority: 1 },
      {
        name: 'gmail_search',
        arguments: { query: 'meeting' },
        priority: 2,
        dependsOn: ['memory_search'],
      },
    ],
    executionId: 'execution-failed-dependency',
  });

  assert.equal(result.valid, true);
  if (!result.valid) throw new Error('Expected tool-level dependency failures.');
  assert.deepEqual(calls, []);
  assert.deepEqual(result.providerToolResults.map(({ tool, error }) => ({
    tool,
    error: typeof error === 'object' && error ? error.code : undefined,
  })), [
    { tool: 'memory_search', error: 'INVALID_ARGUMENTS' },
    { tool: 'gmail_search', error: 'DEPENDENCY_FAILED' },
  ]);
});

test('approval controls still block an unapproved high-risk tool beside an independent valid tool', async () => {
  const registry = new ToolRegistry();
  const calls: string[] = [];
  registry.register({
    name: 'gmail_search',
    description: 'Search Gmail.',
    risk: 'low',
    validateInput: (input) => z.object({ query: z.string() }).strict().parse(input),
    async execute() {
      calls.push('gmail_search');
      return { messages: [] };
    },
  });
  registry.register({
    name: 'gmail_delete',
    description: 'Delete a Gmail message.',
    risk: 'high',
    validateInput: (input) => z.object({ messageId: z.string() }).strict().parse(input),
    async execute() {
      calls.push('gmail_delete');
      return { deleted: true };
    },
  });

  const result = await executePlannedTools({
    request: { userId: 'user-1', message: 'Search Gmail and delete a message.' },
    flowId: 'flow-1',
    timings: {
      memoryMs: 0,
      planningMs: 0,
      approvalMs: 0,
      toolMs: 0,
      synthesisMs: 0,
      deliveryMs: 0,
      totalMs: 0,
    },
    toolList: registry.list(),
    toolRegistry: registry,
    approvalService: new ApprovalService(false),
    selectedTools: [
      { name: 'gmail_search', arguments: { query: 'meeting' }, priority: 1 },
      { name: 'gmail_delete', arguments: { messageId: 'message-1' }, priority: 2 },
    ],
    executionId: 'execution-approval',
  });

  assert.equal(result.valid, true);
  if (!result.valid) throw new Error('Expected approval to be represented as a tool outcome.');
  assert.deepEqual(calls, ['gmail_search']);
  assert.match(result.pendingApproval ?? '', /approvals are disabled/i);
});
