import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { AiOrchestrator } from '../src/modules/ai/orchestrator.js';
import { PlanningSchemaError, type AiPlanningDecision, type AiProvider } from '../src/modules/ai/provider.js';
import { interpretGmailMessage } from '../src/modules/google/gmail-result-interpreter.js';
import { MemoryService } from '../src/modules/memory/memory.service.js';
import { ExecutionTraceService, type ExecutionStageEvent } from '../src/modules/observability/execution-trace.service.js';
import { ApprovalService } from '../src/modules/tools/approval.service.js';
import { ToolRegistry } from '../src/modules/tools/tool-registry.js';
import {
  gmailSearchArgumentsSchema,
  gmailSearchParameters,
} from '../src/modules/google/gmail-search-schema.js';
import type { OrchestratorDependencies } from '../src/modules/ai/orchestrator/types.js';

type ToolCall = {
  tool: string;
  success: boolean;
  data?: unknown;
  error?: string | { code: string; message: string };
};

class MemoryExecutionTrace extends ExecutionTraceService {
  readonly events: ExecutionStageEvent[] = [];

  override async start() {}

  override async record(_executionId: string, event: ExecutionStageEvent) {
    this.events.push(event);
    return undefined;
  }

  override async update() {}

  override async getLatestEvent() {
    return undefined;
  }
}

function decisionFor(message: string): AiPlanningDecision {
  const lower = message.toLowerCase();
  if (lower.includes('good morning')) {
    return { action: 'respond_directly' };
  }
  if (lower.includes('calendar and')) {
    return {
      action: 'execute_multiple_tools',
      objective: 'Check the calendar and find its invitation email.',
      confidence: 0.98,
      tools: [
        {
          name: 'calendar_lookup',
          arguments: { period: 'tomorrow' },
          priority: 1,
        },
        {
          name: 'gmail_search',
          arguments: {
            query: 'in:anywhere {invitation meeting}',
            requiresFullContent: true,
          },
          priority: 2,
        },
      ],
    };
  }
  if (lower.includes('email') || lower.includes('invitation')) {
    return {
      action: 'execute_tool',
      objective: 'Find relevant email and inspect its contents.',
      confidence: 0.97,
      tools: [{
        name: 'gmail_search',
        arguments: {
          query: 'in:anywhere {event meeting invitation appointment} newer_than:30d',
          requiresFullContent: true,
        },
        priority: 1,
      }],
    };
  }
  return {
    action: 'execute_tool',
    objective: 'Look up calendar events.',
    confidence: 0.98,
    tools: [{
      name: 'calendar_lookup',
      arguments: { period: 'tomorrow' },
      priority: 1,
    }],
  };
}

function makePlanner(
  calls: string[],
  selectedTools: string[],
  onPlan?: (message: string, input: Parameters<AiProvider['planRequest']>[0]) => void,
): AiProvider {
  return {
    async planRequest(input) {
      calls.push('planner');
      const decision = decisionFor(input.message);
      selectedTools.push(...(decision.tools ?? []).map(({ name }) => name));
      onPlan?.(input.message, input);
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: JSON.stringify(decision),
        decision,
      };
    },
    async generateReply(input) {
      calls.push('synthesis');
      const toolResults = input.toolResults ?? (input.toolResult ? [input.toolResult] : []);
      const states = input.toolExecutionStates ?? [];
      if (states.some(({ tool, status }) => tool === 'memory_search' && status === 'success_empty')) {
        return { provider: 'planner-test', model: 'synthesis-test', content: "I couldn't find anything relevant in your saved context." };
      }
      const partialGmail = states.find(({ tool, status }) => tool === 'gmail_search' && status === 'partial');
      if (partialGmail && !JSON.stringify(toolResults).includes('"messages":[{')) {
        return {
          provider: 'planner-test',
          model: 'synthesis-test',
          content: "I couldn't complete all of the Gmail searches, so I couldn't confirm whether matching emails exist.",
        };
      }
      const failedStates = states.filter(({ status }) =>
        ['failed', 'authentication_required', 'unauthorized', 'invalid_arguments'].includes(status));
      if (failedStates.length > 0) {
        const details = failedStates.map(({ tool, status }) =>
          status === 'authentication_required'
            ? 'The Gmail connection needs attention; reconnect your Google account to search email.'
            : status === 'unauthorized'
              ? 'The connected account does not have the permission needed for this lookup.'
              : `I couldn't complete the ${tool.replaceAll('_', ' ')} lookup.`);
        return { provider: 'planner-test', model: 'synthesis-test', content: details.join(' ') };
      }
      const resultText = JSON.stringify(toolResults);
      if (toolResults.some((tool) => tool.tool === 'gmail_search' && JSON.stringify(tool.data).includes('messages":[]'))) {
        return { provider: 'planner-test', model: 'synthesis-test', content: "I couldn't find any recent emails matching your request." };
      }
      if (toolResults.some((tool) => tool.tool === 'calendar_lookup' && JSON.stringify(tool.data).includes('"events":[]'))) {
        return { provider: 'planner-test', model: 'synthesis-test', content: "I couldn't find any calendar events for the requested period." };
      }
      if (resultText.includes('Quarterly meeting')) {
        return { provider: 'planner-test', model: 'synthesis-test', content: 'The email requests your confirmation for the quarterly meeting on December 4.' };
      }
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Here is what I found.' };
    },
  };
}

function createRegistry(options: {
  gmailResult?: 'email' | 'empty' | 'failure';
  gmailFailureCode?: string;
  calendarResult?: 'event' | 'empty' | 'failure';
  calls: string[];
  gmailQueries?: string[];
  gmailInputs?: Array<Record<string, unknown>>;
  calendarInputs?: Array<Record<string, unknown>>;
  gmailMessages?: Array<Record<string, unknown>>;
  calendarEvents?: Array<Record<string, unknown>>;
  schedulingInputs?: Array<Record<string, unknown>>;
  concurrentBarrier?: { count: number; release: () => void };
}) {
  const registry = new ToolRegistry();
  registry.register({
    name: 'calendar_lookup',
    description: 'Read calendar events by date period.',
    risk: 'low',
    parameters: {
      type: 'object',
      properties: {
        period: {
          type: 'string',
          enum: [
            'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight', 'tomorrow',
            'this_week', 'this_weekend', 'next_week', 'last_week', 'this_month', 'last_month',
            'next_month', 'upcoming',
          ],
        },
        timeZone: { type: 'string' },
        q: { type: 'string' },
        startDate: { type: 'string' },
        endDate: { type: 'string' },
      },
      required: ['period'],
      additionalProperties: false,
    },
    validateInput(input) {
      return z.object({
        period: z.enum([
          'yesterday', 'today', 'this_morning', 'this_afternoon', 'tonight', 'tomorrow',
          'this_week', 'this_weekend', 'next_week', 'last_week', 'this_month', 'last_month',
          'next_month', 'upcoming',
        ]).optional(),
        timeZone: z.string().refine((value) => {
          try {
            new Intl.DateTimeFormat('en', { timeZone: value }).format(new Date());
            return true;
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            return false;
          }
        }).optional(),
        q: z.string().min(1).max(200).optional(),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      }).strict().superRefine((value, context) => {
        for (const field of ['startDate', 'endDate'] as const) {
          const date = value[field];
          if (!date) continue;
          const parsed = new Date(`${date}T00:00:00.000Z`);
          if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
            context.addIssue({ code: 'custom', path: [field], message: `Invalid ${field}.` });
          }
        }
      }).parse(input);
    },
    async execute(input) {
      options.calls.push('calendar');
      options.calendarInputs?.push(input);
      await options.concurrentBarrier?.release();
      if (options.calendarResult === 'failure') {
        return {
          tool: 'calendar_lookup',
          success: false,
          error: { code: 'CALENDAR_LOOKUP_FAILED', message: 'Calendar lookup failed.' },
        };
      }
      return {
        tool: 'calendar_lookup',
        success: true,
        data: {
          events: options.calendarEvents ?? (options.calendarResult === 'empty'
            ? []
            : [{ summary: `Event for ${String(input.period)}` }]),
        },
      };
    },
  });
  registry.register({
    name: 'calendar_scheduling_lookup',
    description: 'Read historical patterns and next-week calendar commitments.',
    risk: 'low',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        timeZone: { type: 'string' },
        period: { type: 'string', enum: ['tomorrow', 'this_week', 'this_weekend', 'next_week', 'next_month'] },
        durationMinutes: { type: 'integer', minimum: 1, maximum: 480 },
        preferenceText: { type: 'string' },
        preferredTime: { type: 'string' },
        dayPart: { type: 'string', enum: ['morning', 'afternoon', 'evening'] },
        date: { type: 'string' },
        customerTimeZone: { type: 'string' },
        customerTimeZoneLabel: { type: 'string' },
        customerDate: { type: 'string' },
        customerStartTime: { type: 'string' },
        customerEndTime: { type: 'string' },
        nairobiStartTime: { type: 'string' },
        nairobiEndTime: { type: 'string' },
      },
      additionalProperties: false,
    },
    validateInput(input) {
      return z.object({
        q: z.string().min(1).optional(),
        timeZone: z.string().optional(),
        period: z.enum(['tomorrow', 'this_week', 'this_weekend', 'next_week', 'next_month']).optional(),
        durationMinutes: z.number().int().min(1).max(480).optional(),
        preferenceText: z.string().max(500).optional(),
        preferredTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
        dayPart: z.enum(['morning', 'afternoon', 'evening']).optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        customerTimeZone: z.string().optional(),
        customerTimeZoneLabel: z.string().optional(),
        customerDate: z.string().optional(),
        customerStartTime: z.string().optional(),
        customerEndTime: z.string().optional(),
        nairobiStartTime: z.string().optional(),
        nairobiEndTime: z.string().optional(),
      }).strict().parse(input);
    },
    async execute(input) {
      options.calls.push('calendar_scheduling_lookup');
      options.schedulingInputs?.push(input);
      const requestedDuration = typeof input.durationMinutes === 'number'
        ? input.durationMinutes
        : undefined;
      const period = typeof input.period === 'string' ? input.period : 'next_week';
      const date = period === 'tomorrow' ? '2026-12-02' : '2026-12-08';
      return {
        tool: 'calendar_scheduling_lookup',
        success: true,
        data: {
          query: {
            timeZone: 'Africa/Nairobi',
            availabilityPeriod: period,
            ...(typeof input.date === 'string' ? { date: input.date } : {}),
            ...(typeof input.preferenceText === 'string' ? { preferenceText: input.preferenceText } : {}),
            ...(typeof input.customerTimeZone === 'string' ? {
              customerWindow: {
                timeZone: input.customerTimeZone,
                timeZoneLabel: input.customerTimeZoneLabel,
                date: input.customerDate,
                startTime: input.customerStartTime,
                endTime: input.customerEndTime,
                nairobiStartTime: input.nairobiStartTime,
                nairobiEndTime: input.nairobiEndTime,
              },
            } : {}),
            ...(requestedDuration ? { durationMinutes: requestedDuration } : {}),
          },
          retrieval: {
            historicalStatus: 'completed',
            availabilityStatus: 'completed',
            partial: false,
          },
          period: {
            start: period === 'tomorrow' ? date : '2026-12-07',
            end: period === 'tomorrow' ? date : '2026-12-13',
            timeZone: 'Africa/Nairobi',
          },
          historicalEventCount: 1,
          historicalEvents: [{
            summary: 'AutoNest session',
            start: '2026-11-24T11:00:00Z',
            end: '2026-11-24T12:00:00Z',
          }],
          lastMeeting: {
            summary: 'AutoNest session',
            start: '2026-11-24T11:00:00Z',
          },
          mostFrequentStartTimes: ['14:00'],
          durationEvidence: requestedDuration ? 'requested' : 'single_observation',
          ...(requestedDuration ? {} : { durationSampleCount: 1 }),
          observedDurationMinutes: requestedDuration ?? 60,
          availabilityEventCount: 0,
          availabilityEvents: [],
          conflicts: [],
          candidateSlots: [{ date, time: '14:00', durationMinutes: requestedDuration ?? 60 }],
        },
      };
    },
  });
  registry.register({
    name: 'gmail_search',
    description: 'Search Gmail and read full message bodies.',
    risk: 'low',
    parameters: gmailSearchParameters,
    validateInput: (input) => gmailSearchArgumentsSchema.parse(input),
    async execute(input) {
      options.calls.push('gmail');
      options.gmailInputs?.push(input);
      if (typeof input.query === 'string') options.gmailQueries?.push(input.query);
      await options.concurrentBarrier?.release();
      if (options.gmailFailureCode) {
        return {
          tool: 'gmail_search',
          success: false,
          error: { code: options.gmailFailureCode, message: 'Gmail lookup failed.' },
        };
      }
      if (options.gmailResult === 'failure') {
        throw new Error('Private Gmail API diagnostic');
      }
      if (options.gmailResult === 'empty') {
        return { tool: 'gmail_search', success: true, data: { messages: [] } };
      }
      const fullMessage = interpretGmailMessage({
        id: 'message-1',
        threadId: 'thread-1',
        from: 'organizer@example.com',
        to: 'owner@example.com',
        subject: 'Quarterly meeting invitation',
        date: 'Tue, 24 Nov 2026 09:00:00 +0000',
        snippet: 'Please confirm your attendance.',
        body: 'Please confirm your attendance for the quarterly meeting on December 4. Reply by December 1.',
      });
      if (options.gmailMessages) {
        return {
          tool: 'gmail_search',
          success: true,
          data: {
            messages: options.gmailMessages,
            retrieval: {
              messageCount: options.gmailMessages.length,
              fullBodyCount: options.gmailMessages.length,
              requestedTopics: ['safariman'],
              requestedEntities: ['safariman'],
            },
          },
        };
      }
      return {
        tool: 'gmail_search',
        success: true,
        data: {
          messages: [fullMessage],
          retrieval: { messageCount: 1, fullBodyCount: 1 },
        },
      };
    },
  });
  return registry;
}

function createOrchestrator(
  provider: AiProvider,
  toolRegistry: ToolRegistry,
  resolveUserTimeZone?: (userId: string) => Promise<string | undefined>,
  approvalService = new ApprovalService(true),
  executionTrace?: OrchestratorDependencies['executionTrace'],
) {
  return new AiOrchestrator({
    memoryService: new MemoryService(),
    toolRegistry,
    approvalService,
    aiProvider: provider,
    resolveUserTimeZone,
    executionTrace,
  });
}

function fixedPlanner(decision: AiPlanningDecision, calls: string[]): AiProvider {
  return {
    async planRequest() {
      calls.push('planner');
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: JSON.stringify(decision),
        decision,
      };
    },
    async generateReply(input) {
      calls.push('synthesis');
      const results = input.toolResults ?? (input.toolResult ? [input.toolResult] : []);
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: `Synthesized ${results.map(({ tool, success }) => `${tool}:${success}`).join(', ')}.`,
      };
    },
  };
}

test('email event needing attention is planned and full content is available to synthesis', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  let observedInput: Parameters<AiProvider['planRequest']>[0] | undefined;
  const provider = makePlanner(calls, selected, (_message, input) => {
    observedInput = input;
  });

  const registry = createRegistry({ calls, gmailResult: 'email' });
  const result = await createOrchestrator(provider, registry).process({
    userId: 'user-1',
    message: 'What event in my email needs my attention?',
  });

  assert.deepEqual(calls, ['planner', 'gmail', 'synthesis']);
  assert.deepEqual(selected, ['gmail_search']);
  assert.ok(observedInput);
  assert.deepEqual(observedInput.availableTools?.map(({ name }) => name), [
    'calendar_lookup',
    'calendar_scheduling_lookup',
    'gmail_search',
  ]);
  assert.ok(observedInput.planningHints?.every((hint) => /non-binding/i.test(hint)));
  assert.equal(result.toolResult && JSON.stringify(result.toolResult).includes('Reply by December 1.'), true);
  assert.match(result.response, /December 4/);
});

test('greetings and pricing questions do not run planner-selected Google lookups', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const result = await createOrchestrator(
    makePlanner(calls, selected),
    createRegistry({ calls }),
  ).process({
    userId: 'user-1',
    message: 'Hi, how much is your POS?',
  });

  assert.deepEqual(selected, ['calendar_lookup']);
  assert.deepEqual(calls, ['planner', 'synthesis']);
  assert.match(result.response, /Here is what I found/);
});

test('availability request keeps Calendar and rejects an unrequested Gmail lookup', async () => {
  const calls: string[] = [];
  const decision: AiPlanningDecision = {
    action: 'execute_multiple_tools',
    tools: [
      { name: 'calendar_lookup', arguments: { period: 'upcoming' }, priority: 1 },
      {
        name: 'gmail_search',
        arguments: { query: 'Thursday at 3', requiresFullContent: true },
        priority: 2,
      },
    ],
  };
  const provider: AiProvider = {
    async planRequest() {
      calls.push('planner');
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: JSON.stringify(decision),
        decision,
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Thursday at 3 is available.' };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({ userId: 'user-1', message: 'Are you free Thursday at 3?' });

  assert.deepEqual(calls, ['planner', 'calendar', 'synthesis']);
  assert.match(result.response, /Thursday at 3(?: Nairobi time)? is available/);
});

test('a recipient email address does not trigger a Gmail search', async () => {
  const calls: string[] = [];
  const decision: AiPlanningDecision = {
    action: 'execute_tool',
    tool: 'gmail_search',
    tools: [{
      name: 'gmail_search',
      arguments: { query: 'daniel@example.com', requiresFullContent: true },
      priority: 1,
    }],
  };
  const provider: AiProvider = {
    async planRequest() {
      calls.push('planner');
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: JSON.stringify(decision),
        decision,
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return { provider: 'planner-test', model: 'synthesis-test', content: 'I will send it to that email address.' };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({
    userId: 'user-1',
    message: 'Please send the setup link to daniel@example.com.',
  });

  assert.deepEqual(calls, ['planner', 'synthesis']);
  assert.match(result.response, /send it to that email address/);
});

test('a requested meeting slot forces a calendar lookup when the planner answers directly', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const provider: AiProvider = {
    async planRequest() {
      calls.push('planner');
      const decision: AiPlanningDecision = { action: 'respond_directly' };
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: JSON.stringify(decision),
        decision,
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: "I couldn't find any calendar events for the requested period.",
      };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({
      calls,
      calendarResult: 'empty',
      calendarInputs,
    }),
  ).process({
    userId: 'user-1',
    message: 'Can we book a demo tomorrow at 10am?',
  });

  assert.ok(calls.includes('calendar'));
  assert.match(String(calendarInputs[0]?.startDate), /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(result.response);
});

test('project status checks Gmail and Calendar and uses the specified empty-results reply', async () => {
  const calls: string[] = [];
  const gmailInputs: Array<Record<string, unknown>> = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const message = 'What is the status of the safariman project?';
  const provider: AiProvider = {
    async planRequest() {
      calls.push('planner');
      const decision: AiPlanningDecision = { action: 'respond_directly' };
      return {
        provider: 'groq-test',
        model: 'planner-test',
        raw: JSON.stringify(decision),
        decision,
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return {
        provider: 'groq-test',
        model: 'synthesis-test',
        content: "I can't help to answer that; no relevant emails and no calendar events came up. The team will reach out shortly with a clear response. Stay in touch.",
      };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({
      calls,
      gmailResult: 'empty',
      calendarResult: 'empty',
      gmailInputs,
      calendarInputs,
    }),
  ).process({ userId: 'owner-1', message });

  assert.ok(calls.includes('gmail'));
  assert.ok(calls.includes('calendar'));
  assert.ok(calls.includes('synthesis'));
  assert.equal(gmailInputs[0]?.query, message);
  assert.ok(
    (gmailInputs[0]?.searchQueries as string[]).includes('"safariman" status'),
  );
  assert.equal(gmailInputs[0]?.requiresFullContent, true);
  assert.equal(calendarInputs[0]?.q, 'safariman');
  assert.equal(calendarInputs[0]?.period, 'upcoming');
  assert.equal(
    result.response,
    "I can't help to answer that; no relevant emails and no calendar events came up. The team will reach out shortly with a clear response. Stay in touch.",
  );
});

test('project status reply may use relevant Gmail findings without disclosing an empty Calendar result', async () => {
  const calls: string[] = [];
  const message = 'What is the status of the safariman project?';
  const provider = makePlanner(calls, []);
  provider.generateReply = async () => ({
    provider: 'groq-test',
    model: 'synthesis-test',
    content: 'The Safariman project email reports ongoing site indexing issues. The team will follow up with more information.',
  });
  const projectEmail = interpretGmailMessage({
    id: 'safariman-update',
    from: 'Search Console <search@example.com>',
    subject: 'Safariman site indexing progress',
    snippet: 'Pages are not appearing in search results.',
    body: 'Google Search Console reports that some Safariman pages are not indexed.',
  });
  const result = await createOrchestrator(
    provider,
    createRegistry({
      calls,
      gmailMessages: [projectEmail],
      calendarResult: 'empty',
    }),
  ).process({ userId: 'owner-1', message });

  assert.ok(calls.includes('gmail'));
  assert.ok(calls.includes('calendar'));
  assert.match(result.response, /site indexing issues/i);
  assert.match(result.response, /team will follow up/i);
  assert.doesNotMatch(result.response, /SYNTHESIS_RESPONSE_VALIDATION_FAILED/);
});

test('model chooses the calendar lookup and writes the customer availability answer from its result', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  let planningInput: Parameters<AiProvider['planRequest']>[0] | undefined;
  let replySummary: Record<string, unknown> | undefined;
  const provider: AiProvider = {
    async planRequest(input) {
      calls.push('planner');
      planningInput = input;
      const decision: AiPlanningDecision = {
        action: 'execute_tool',
        tool: 'calendar_lookup',
        tools: [{
          name: 'calendar_lookup',
          arguments: { period: 'tomorrow' },
          priority: 1,
        }],
      };
      return { provider: 'groq-test', model: 'planner-test', raw: JSON.stringify(decision), decision };
    },
    async generateReply(input) {
      calls.push(input.message.startsWith('{') ? 'compose_reply' : 'synthesis');
      if (input.message.startsWith('{')) {
        const payload = JSON.parse(input.message) as {
          structuredSummary: Record<string, unknown>;
        };
        replySummary = payload.structuredSummary;
        const resolvedDate = typeof replySummary.resolvedDate === 'string'
          ? new Intl.DateTimeFormat('en-GB', {
              weekday: 'long',
              day: 'numeric',
              month: 'long',
              timeZone: 'UTC',
            }).format(new Date(`${replySummary.resolvedDate}T12:00:00.000Z`))
          : 'tomorrow';
        return {
          provider: 'groq-test',
          model: 'compose-test',
          content: `We are available ${resolvedDate}; we don't have any scheduled activity then. Would you like us to schedule a meeting?`,
        };
      }
      return {
        provider: 'groq-test',
        model: 'synthesis-test',
        content: 'The requested time is available.',
      };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, calendarResult: 'empty', calendarInputs }),
    async () => 'Africa/Nairobi',
  ).process({
    userId: 'owner-1',
    conversationKey: 'customer-1',
    message: 'Is Wilfred free tomorrow at noon?',
  });

  assert.deepEqual(calls, ['planner', 'calendar', 'synthesis', 'compose_reply']);
  assert.ok(planningInput);
  assert.deepEqual(planningInput.availableTools?.map(({ name }) => name), [
    'calendar_lookup',
    'calendar_scheduling_lookup',
    'gmail_search',
  ]);
  assert.ok(planningInput.planningHints?.some((hint) => /answer directly.*conversation memory.*registered lookup/i.test(hint)));
  assert.equal(calendarInputs.length, 1);
  assert.equal(replySummary?.isFree, true);
  assert.equal(replySummary?.lookupStatus, 'completed');
  assert.match(result.response, /we are available/i);
  assert.match(result.response, /don't have any scheduled activity/i);
  assert.match(result.response, /would you like us to schedule/i);
  assert.doesNotMatch(result.response, /team will reach out/i);
});

test('historical-pattern scheduling executes read-only Calendar retrieval before synthesis', async () => {
  const calls: string[] = [];
  const schedulingInputs: Array<Record<string, unknown>> = [];
  let availableTools: string[] = [];
  let synthesisResults: ToolCall[] = [];
  const provider = fixedPlanner({
    action: 'execute_tool',
    tool: 'calendar_scheduling_lookup',
    tools: [{
      name: 'calendar_scheduling_lookup',
      arguments: { q: 'AutoNest' },
      priority: 1,
    }],
  }, calls);
  const planRequest = provider.planRequest.bind(provider);
  provider.planRequest = async (input) => {
    availableTools = input.availableTools?.map(({ name }) => name) ?? [];
    return planRequest(input);
  };
  provider.generateReply = async (input) => {
    calls.push('synthesis');
    synthesisResults = input.toolResults ??
      (input.toolResult ? [input.toolResult] : []) as ToolCall[];
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: "I retrieved 1 matching record from calendar scheduling lookup, but couldn't reliably summarize the result.",
    };
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, schedulingInputs }),
    async () => 'Africa/Nairobi',
  ).process({
    userId: 'user-1',
    message: "I think it's time we had another session with the AutoNest team. Check my calendar and see when we last met. I'd like to schedule another session next week, preferably at the same time we usually meet if that time is still available. Let me know what works best before adding anything to my calendar.",
  });

  assert.deepEqual(calls, ['planner', 'calendar_scheduling_lookup', 'synthesis']);
  assert.ok(availableTools.includes('calendar_scheduling_lookup'));
  assert.ok(!availableTools.some((name) => /create|update|delete/.test(name)));
  assert.equal(schedulingInputs[0]?.q, 'AutoNest');
  assert.equal(schedulingInputs[0]?.timeZone, 'Africa/Nairobi');
  assert.match(String(schedulingInputs[0]?.message), /before adding anything to my calendar/);
  assert.equal(synthesisResults[0]?.success, true);
  assert.match(JSON.stringify(synthesisResults), /AutoNest session/);
  assert.match(result.response, /1 past matching calendar occurrence/);
  assert.match(result.response, /Tuesday, December 8, 2026 at 2:00 PM/);
  assert.match(result.response, /60-minute duration/);
  assert.match(result.response, /does not confirm the other attendees are available/);
  assert.match(result.response, /Would you like me to schedule one of these times/);
  assert.match(result.response, /Available options/);
  assert.doesNotMatch(result.response, /couldn't reliably summarize/);
});

test('booking availability facts survive planner clarification and reach scheduling lookup', async () => {
  const calls: string[] = [];
  const schedulingInputs: Array<Record<string, unknown>> = [];
  const provider = fixedPlanner({
    action: 'request_clarification',
    clarification: 'Who or what is the meeting about, and how long should it be?',
  }, calls);
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, schedulingInputs }),
    async () => 'Africa/Nairobi',
  ).process({
    userId: 'owner-1',
    message: 'hi wilfred, i wanted to book a session with you tomorrow in the afternoon are you available for a 15minutes session?',
  });

  assert.deepEqual(calls, ['planner', 'calendar_scheduling_lookup', 'synthesis']);
  assert.equal(schedulingInputs.length, 1);
  assert.equal(schedulingInputs[0]?.q, undefined);
  assert.equal(schedulingInputs[0]?.period, 'tomorrow');
  assert.equal(schedulingInputs[0]?.dayPart, 'afternoon');
  assert.equal(schedulingInputs[0]?.durationMinutes, 15);
  assert.doesNotMatch(result.response, /how long should (?:the )?session be/i);
  assert.match(result.response, /15-minute/i);
});

test('a new time for a proposed meeting forces an exact-date calendar check', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const date = '2099-12-15';
  const result = await createOrchestrator(
    fixedPlanner({ action: 'respond_directly' }, calls),
    createRegistry({ calls, calendarResult: 'empty', calendarInputs }),
    async () => 'Africa/Nairobi',
  ).process({
    userId: 'owner-1',
    message: 'We should do it at 10AM.',
    conversationHistory: [{
      role: 'assistant',
      content: "I'll confirm Tuesday 15 December with the team and get back to you.",
    }],
    bookingState: {
      date,
      time: '10:00',
      durationMinutes: 30,
      meetingType: null,
      status: 'none',
    },
  });

  assert.deepEqual(calls.slice(0, 3), ['planner', 'calendar', 'synthesis']);
  assert.equal(calendarInputs[0]?.startDate, date);
  assert.equal(calendarInputs[0]?.endDate, date);
  assert.equal(calendarInputs[0]?.timeZone, 'Africa/Nairobi');
  assert.equal(result.intent, 'calendar_lookup');
});

test('a proposed meeting date that has passed is not checked or offered as available', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const result = await createOrchestrator(
    fixedPlanner({ action: 'respond_directly' }, calls),
    createRegistry({ calls, calendarInputs }),
  ).process({
    userId: 'owner-1',
    message: 'We should do it at 10AM.',
    bookingState: {
      date: '2000-12-15',
      time: '10:00',
      durationMinutes: 30,
      meetingType: null,
      status: 'proposed',
    },
  });

  assert.deepEqual(calls, ['planner']);
  assert.equal(calendarInputs.length, 0);
  assert.match(result.response, /suggested meeting time has already passed/i);
});

test('a stated noon is not requested again when the planner asks for a time', async () => {
  const calls: string[] = [];
  const provider = fixedPlanner({
    action: 'request_clarification',
    clarification: 'What time of day works best for you?',
  }, calls);
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({
    userId: 'owner-1',
    message: 'i want to book a session tomorrow noon',
  });

  assert.deepEqual(calls, ['planner', 'calendar_scheduling_lookup', 'synthesis']);
  assert.doesNotMatch(result.response, /how long should the session be/i);
  assert.doesNotMatch(result.response, /what time of day works best/i);
});

test('only relevance-ranked Gmail messages are forwarded to synthesis', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  let synthesisData: Record<string, unknown> | undefined;
  const provider = makePlanner(calls, selected);
  provider.generateReply = async (input) => {
    synthesisData = (input.toolResults?.[0] ?? input.toolResult)?.data as Record<string, unknown>;
    return { provider: 'planner-test', model: 'synthesis-test', content: 'PayAssure update.' };
  };
  const registry = createRegistry({ calls, gmailResult: 'email' });
  registry.register({
    name: 'gmail_search',
    description: 'Search Gmail messages.',
    risk: 'low',
    async execute() {
      return {
        tool: 'gmail_search',
        success: true,
        data: {
          messages: [{ id: 'payassure-1', subject: 'PayAssure settlement update' }],
          retrieval: { candidateCount: 2, rejectedCount: 1, messageCount: 1 },
          rankedMatches: [
            {
              id: 'payassure-1',
              relevance: 'direct_match',
              relevanceScore: 95,
              classification: 'directly_relevant',
              evidence: ['subject contains requested entity: payassure'],
            },
            {
              id: 'google-1',
              relevance: 'unrelated',
              relevanceScore: 0,
              classification: 'unrelated',
              evidence: [],
            },
          ],
        },
      };
    },
  });

  await createOrchestrator(provider, registry).process({
    userId: 'user-1',
    message: 'Search my email for PayAssure.',
  });

  assert.deepEqual((synthesisData?.messages as Array<{ id: string }>).map(({ id }) => id), [
    'payassure-1',
  ]);
  assert.deepEqual(
    (synthesisData?.rankedMatches as Array<{ id: string }>).map(({ id }) => id),
    ['payassure-1'],
  );
  assert.equal(JSON.stringify(synthesisData).includes('google-1'), false);
});

test('citation requests fall back to source-grounded subjects and dates when model output omits them', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const trace = new MemoryExecutionTrace();
  const provider = makePlanner(calls, selected);
  provider.generateReply = async () => ({
    provider: 'planner-test',
    model: 'synthesis-test',
    content: 'Please confirm your attendance by December 1.',
  });
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, gmailResult: 'email' }),
    undefined,
    undefined,
    trace,
  ).process({
    userId: 'user-1',
    message: 'Review my recent email. Cite the email subject and date supporting each conclusion.',
  });

  assert.equal(result.provider, 'gmail-fallback');
  assert.match(result.response, /Quarterly meeting invitation/);
  assert.match(result.response, /24 Nov 2026/);
  const responseGeneration = trace.events.find(({ stage }) => stage === 'response_generation');
  assert.deepEqual(responseGeneration?.output, {
    path: 'validated_contextual_fallback',
    provider: 'gmail-fallback',
    model: 'validated-contextual-fallback',
    fallbackReason: 'response_validation_failed',
    evidenceEvaluationOutcome: 'source_findings_available',
    clarificationRequested: false,
    finalResponseCategory: 'fallback',
  });
  assert.doesNotMatch(
    JSON.stringify(trace.events),
    /Please confirm your attendance for the quarterly meeting on December 4/,
  );
});

test('executes a valid Gmail plan when optional planner confidence is missing', async () => {
  const calls: string[] = [];
  const gmailQueries: string[] = [];
  let synthesisInput: Parameters<AiProvider['generateReply']>[0] | undefined;
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '{"action":"execute_tool","tool":"gmail_search"}',
        decision: {
          action: 'execute_tool',
          tool: 'gmail_search',
          parameters: { query: 'in:inbox today', maxResults: 3 },
          tools: [{
            name: 'gmail_search',
            arguments: { query: 'in:inbox today', maxResults: 3 },
            priority: 1,
          }],
        },
      };
    },
    async generateReply(input) {
      calls.push('synthesis');
      synthesisInput = input;
      return { provider: 'planner-test', model: 'synthesis-test', content: 'I found an email.' };
    },
  };

  const result = await createOrchestrator(provider, createRegistry({
    calls,
    gmailQueries,
    gmailResult: 'email',
  })).process({
    userId: 'user-1',
    message: 'What is on my email today?',
  });

  assert.deepEqual(calls, ['gmail', 'synthesis']);
  assert.deepEqual(gmailQueries, ['in:inbox today']);
  assert.equal((result.toolResult as ToolCall).tool, 'gmail_search');
  assert.equal(synthesisInput?.toolResult?.tool, 'gmail_search');
  assert.equal(synthesisInput?.toolResult?.success, true);
  assert.deepEqual((synthesisInput?.toolResult?.data as { messages: unknown[] }).messages.length, 1);
});

test('executes valid Gmail plans with high and low confidence without confidence-based routing', async () => {
  for (const confidence of [0.9, 0.2]) {
    const calls: string[] = [];
    const provider: AiProvider = {
      async planRequest() {
        return {
          provider: 'planner-test',
          model: 'planner-test',
          raw: JSON.stringify({ action: 'execute_tool', tool: 'gmail_search', confidence }),
          decision: {
            action: 'execute_tool',
            tool: 'gmail_search',
            confidence,
            tools: [{ name: 'gmail_search', arguments: { query: 'latest email' }, priority: 1 }],
          },
        };
      },
      async generateReply() {
        calls.push('synthesis');
        return { provider: 'planner-test', model: 'synthesis-test', content: 'Lookup completed.' };
      },
    };

    await createOrchestrator(provider, createRegistry({ calls, gmailResult: 'email' })).process({
      userId: 'user-1',
      message: 'Search my email.',
    });
    assert.deepEqual(calls, ['gmail', 'synthesis']);
  }
});

test('meeting schedule requests are selected by the planner using intelligence hints', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const result = await createOrchestrator(
    makePlanner(calls, selected),
    createRegistry({ calls }),
  ).process({ userId: 'user-1', message: 'What meetings do I have tomorrow?' });

  assert.deepEqual(selected, ['calendar_lookup']);
  assert.deepEqual(calls, ['planner', 'calendar', 'synthesis']);
  assert.equal(JSON.stringify(result.toolResult).includes('Event for tomorrow'), true);
});

test('meeting invitation requests are routed to Gmail by the planner', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const result = await createOrchestrator(
    makePlanner(calls, selected),
    createRegistry({ calls, gmailResult: 'email' }),
  ).process({ userId: 'user-1', message: 'Did anyone send me a meeting invitation?' });

  assert.deepEqual(selected, ['gmail_search']);
  assert.deepEqual(calls, ['planner', 'gmail', 'synthesis']);
  assert.equal(JSON.stringify(result.toolResult).includes('fullBodyCount'), true);
});

test('explicit calendar source selects Calendar through the planner', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const result = await createOrchestrator(
    makePlanner(calls, selected),
    createRegistry({ calls }),
  ).process({ userId: 'user-1', message: 'What is on my calendar tomorrow?' });

  assert.deepEqual(selected, ['calendar_lookup']);
  assert.deepEqual(calls, ['planner', 'calendar', 'synthesis']);
  assert.equal(JSON.stringify(result.toolResult).includes('calendar_lookup'), true);
});

test('upcoming appointment email is read and execution state is available to synthesis', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  let synthesisStates: unknown;
  const provider = makePlanner(calls, selected);
  const generateReply = provider.generateReply;
  provider.generateReply = async (input) => {
    synthesisStates = input.toolExecutionStates;
    return generateReply(input);
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, gmailResult: 'email' }),
  ).process({ userId: 'user-1', message: 'Find the email about my upcoming appointment.' });

  assert.deepEqual(selected, ['gmail_search']);
  assert.deepEqual(calls, ['planner', 'gmail', 'synthesis']);
  assert.equal(JSON.stringify(result.toolResult).includes('December 1'), true);
  assert.match(result.response, /confirmation/);
  assert.deepEqual(synthesisStates, [{
    tool: 'gmail_search',
    status: 'success',
    resultCount: 1,
  }]);
});

test('independent Gmail and Calendar tools are executed concurrently and aggregated', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  let complete!: () => void;
  const ready = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const concurrentBarrier = {
    count: 0,
    release: async () => {
      concurrentBarrier.count += 1;
      if (concurrentBarrier.count === 2) complete();
      await ready;
    },
  };
  let receivedResults: ToolCall[] | undefined;
  const provider = makePlanner(calls, selected);
  const originalSynthesis = provider.generateReply;
  provider.generateReply = async (input) => {
    receivedResults = input.toolResults as ToolCall[];
    return originalSynthesis(input);
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, gmailResult: 'email', concurrentBarrier }),
  ).process({
    userId: 'user-1',
    message: 'Check my calendar and find the invitation in my email.',
  });

  assert.deepEqual(selected, ['calendar_lookup', 'gmail_search']);
  assert.equal(calls.includes('calendar'), true);
  assert.equal(calls.includes('gmail'), true);
  assert.equal(receivedResults?.length, 2);
  assert.deepEqual(receivedResults?.map(({ tool, success }) => ({ tool, success })), [
    { tool: 'calendar_lookup', success: true },
    { tool: 'gmail_search', success: true },
  ]);
  assert.deepEqual(
    (receivedResults?.find(({ tool }) => tool === 'calendar_lookup')?.data as { events: unknown[] }).events.length,
    1,
  );
  assert.deepEqual(
    (receivedResults?.find(({ tool }) => tool === 'gmail_search')?.data as { messages: unknown[] }).messages.length,
    1,
  );
  assert.equal(Array.isArray((result as { toolResults?: unknown[] }).toolResults), true);
});

test('broad closest-upcoming requests remove generic Calendar filters and search upcoming events', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const result = await createOrchestrator(
    fixedPlanner({
      action: 'execute_multiple_tools',
      objective: 'Find email commitments and matching upcoming events.',
      confidence: 0.98,
      tools: [
        {
          name: 'calendar_lookup',
          arguments: {
            q: 'meeting, task, commitment',
            period: 'this_week',
            timeZone: 'UTC',
          },
          priority: 1,
        },
        {
          name: 'gmail_search',
          arguments: { query: 'closest upcoming event mentioned in emails' },
          priority: 2,
        },
      ],
    }, calls),
    createRegistry({ calls, calendarInputs }),
  ).process({
    userId: 'user-1',
    message: 'Check my recent emails and calendar events. Identify the closest upcoming event and its connection to my emails.',
  });

  assert.equal(calendarInputs[0]?.period, 'upcoming');
  assert.equal(calendarInputs[0]?.q, undefined);
  assert.match(result.response, /no clear connection/i);
});

test('the original cross-source request strips Gmail-only limits from Calendar and combines both results', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const trace = new MemoryExecutionTrace();
  let synthesisResults: ToolCall[] | undefined;
  const provider = fixedPlanner({
    action: 'execute_multiple_tools',
    tools: [
      {
        name: 'calendar_lookup',
        arguments: {
          period: 'this_week',
          maxResults: 10,
        },
      },
      {
        name: 'gmail_search',
        arguments: {
          searchQueries: ['meeting request', 'task commitment'],
          searchTerms: ['meeting', 'commitment'],
          requestedTopics: ['meeting', 'task'],
          requestedEntities: [],
          maxResults: 10,
          requiresFullContent: true,
        },
      },
    ],
  }, calls);
  provider.generateReply = async (input) => {
    calls.push('synthesis');
    synthesisResults = input.toolResults as ToolCall[];
    assert.equal(input.message, request);
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'The email requests confirmation for the quarterly meeting on December 4. The closest matching calendar event is the Quarterly meeting on December 4; prepare the Q4 settlement report.',
    };
  };
  const request = 'Check my recent emails and calendar events. Is there anything scheduled in my calendar that relates to a meeting, task or commitment mentioned in my emails? Identify the closest upcoming event, explain the connection, and tell me if there is anything I need to prepare. If you cannot find a clear connection, say so rather than guessing.';

  const result = await createOrchestrator(
    provider,
    createRegistry({
      calls,
      calendarInputs,
      calendarEvents: [{
        summary: 'Quarterly meeting',
        start: '2026-12-04T10:00:00+03:00',
        description: 'Review the Q4 settlement report.',
      }],
    }),
    undefined,
    undefined,
    trace,
  ).process({ userId: 'user-1', message: request });

  assert.deepEqual(calls, ['planner', 'calendar', 'gmail', 'synthesis']);
  assert.equal(calendarInputs.length, 1);
  assert.equal(calendarInputs[0]?.period, 'upcoming');
  assert.equal(calendarInputs[0]?.timeZone, 'Africa/Nairobi');
  assert.equal(calendarInputs[0]?.q, undefined);
  assert.equal(calendarInputs[0]?.startDate, undefined);
  assert.equal(calendarInputs[0]?.endDate, undefined);
  assert.equal(calendarInputs[0]?.maxResults, undefined);
  assert.equal(synthesisResults?.length, 2);
  assert.ok(synthesisResults?.every(({ success }) => success));
  assert.match(JSON.stringify(synthesisResults), /Quarterly meeting/);
  assert.match(JSON.stringify(synthesisResults), /December 4/);
  assert.match(result.response, /closest upcoming matching event/i);
  assert.match(result.response, /Quarterly meeting/);
  assert.match(result.response, /04 Dec 2026/);
  assert.match(result.response, /Please confirm your attendance/);
  const argumentResolution = trace.events.find(({ stage }) => stage === 'calendar_argument_resolution');
  assert.ok(argumentResolution);
  assert.deepEqual(
    (argumentResolution.output as { adjustments: string[] }).adjustments,
    ['removed_gmail_only_argument:maxResults', 'period:this_week->upcoming'],
  );
  const validation = trace.events.find(({ stage }) => stage === 'tool_plan_validation');
  assert.equal((validation?.output as { status: string }).status, 'validated');
  for (const tool of ['calendar_lookup', 'gmail_search']) {
    assert.equal(
      trace.events.filter(({ stage }) => stage === `tool:${tool}`).at(-1)?.status,
      'completed',
    );
  }
});

test('long cross-source requests do not become oversized Gmail query arguments during planner fallback', async () => {
  const calls: string[] = [];
  const gmailInputs: Array<Record<string, unknown>> = [];
  const trace = new MemoryExecutionTrace();
  const request = 'Check my recent emails and calendar events. Is there anything scheduled in my calendar that relates to a meeting, task or commitment mentioned in my emails? Identify the closest upcoming event and tell me what I need to prepare.';
  const longRequest = `${request} ${'Please compare the meeting, task, commitment and preparation details. '.repeat(12)}`;
  const provider = fixedPlanner({
    action: 'execute_multiple_tools',
    tool: '',
    tools: [
      {
        name: 'gmail_search',
        arguments: {
          searchQueries: ['meeting request', 'unanswered client conversation'],
          searchTerms: ['meeting', 'client'],
          requestedTopics: ['meeting', 'client conversation'],
          requestedEntities: [],
          maxResults: 10,
          requiresFullContent: true,
        },
      },
      { name: 'calendar_lookup', arguments: { startDate: '2026-12-03', endDate: '2026-12-06', q: 'meeting' } },
      {
        name: 'calendar_scheduling_lookup',
        arguments: { q: 'client meeting', durationMinutes: 30, period: 'next_week' },
      },
    ],
  }, calls);
  provider.generateReply = async () => ({
    provider: 'planner-test',
    model: 'synthesis-test',
    content: "I couldn't find the customer's original meeting request in your Gmail. No clear email-calendar connection could be established from the available results. A conflict-free slot is available Tuesday, December 8, 2026 at 2:00 PM.",
  });
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, gmailInputs }),
    undefined,
    undefined,
    trace,
  ).process({ userId: 'user-1', message: longRequest });

  assert.ok(longRequest.length > 500);
  assert.ok(calls.includes('gmail'));
  assert.ok(calls.includes('calendar'));
  assert.equal(calls.includes('calendar_scheduling_lookup'), false);
  assert.equal(gmailInputs[0]?.query, undefined);
  assert.ok(result.toolResults?.every(({ success }) => success));
  assert.ok(trace.events.some(({ stage, status }) =>
    stage === 'request_planning' && status === 'completed'));
  assert.ok(trace.events.some(({ stage }) => stage === 'planning_fallback'));
});

test('Calendar scope normalization maps supported natural-language periods and explicit dates', async (t) => {
  const cases: Array<{
    label: string;
    message: string;
    expected: Record<string, unknown>;
  }> = [
    { label: 'upcoming', message: 'Show upcoming events.', expected: { period: 'upcoming' } },
    { label: 'today', message: 'Show events today.', expected: { period: 'today' } },
    { label: 'this week', message: 'Show events this week.', expected: { period: 'this_week' } },
    { label: 'this weekend', message: 'Show events this weekend.', expected: { period: 'this_weekend' } },
    { label: 'next week', message: 'Show events next week.', expected: { period: 'next_week' } },
    {
      label: 'explicit date range',
      message: 'Show events from 2026-11-20 to 2026-11-22.',
      expected: { startDate: '2026-11-20', endDate: '2026-11-22' },
    },
  ];

  for (const { label, message, expected } of cases) {
    await t.test(label, async () => {
      const calls: string[] = [];
      const calendarInputs: Array<Record<string, unknown>> = [];
      await createOrchestrator(
        fixedPlanner({
          action: 'execute_tool',
          tool: 'calendar_lookup',
          tools: [{
            name: 'calendar_lookup',
            arguments: {
              period: 'tomorrow',
              startDate: '2023-04-01',
              endDate: '2inclusive',
              q: '',
            },
          }],
        }, calls),
        createRegistry({ calls, calendarInputs }),
      ).process({ userId: 'user-1', message });

      for (const [field, value] of Object.entries(expected)) {
        assert.equal(calendarInputs[0]?.[field], value);
      }
      if ('period' in expected) {
        assert.equal(calendarInputs[0]?.startDate, undefined);
        assert.equal(calendarInputs[0]?.endDate, undefined);
      }
      assert.equal(calendarInputs[0]?.q, undefined);
    });
  }
});

test('resolves a named weekday and clock time using the saved user timezone', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const timeZone = 'America/Los_Angeles';
  const localToday = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const [year, month, day] = localToday.split('-').map(Number);
  const weekday = new Date(Date.UTC(year!, month! - 1, day!)).getUTCDay();
  const daysAhead = (1 - weekday + 7) % 7 || 7;
  const nextMonday = new Date(Date.UTC(year!, month! - 1, day! + daysAhead))
    .toISOString()
    .slice(0, 10);

  await createOrchestrator(
    fixedPlanner({
      action: 'execute_tool',
      tool: 'calendar_lookup',
      tools: [{
        name: 'calendar_lookup',
        arguments: { period: 'upcoming' },
      }],
    }, calls),
    createRegistry({ calls, calendarInputs }),
    async () => timeZone,
  ).process({
    userId: 'user-1',
    message: 'Check my availability next Monday at 2 PM.',
  });

  assert.equal(calendarInputs[0]?.timeZone, timeZone);
  assert.equal(calendarInputs[0]?.startDate, nextMonday);
  assert.equal(calendarInputs[0]?.endDate, nextMonday);
  assert.equal(calendarInputs[0]?.period, undefined);

  await createOrchestrator(
    fixedPlanner({
      action: 'execute_tool',
      tool: 'calendar_lookup',
      tools: [{
        name: 'calendar_lookup',
        arguments: { period: 'today' },
      }],
    }, calls),
    createRegistry({ calls, calendarInputs }),
    async () => timeZone,
  ).process({
    userId: 'user-1',
    message: 'Is my calendar free tomorrow at noon?',
  });
  assert.equal(calendarInputs[1]?.period, 'tomorrow');
  assert.equal(calendarInputs[1]?.startDate, undefined);
  assert.equal(calendarInputs[1]?.endDate, undefined);
});

test('recent Calendar requests use explicit date bounds rather than unsupported periods', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  await createOrchestrator(
    fixedPlanner({
      action: 'execute_tool',
      tool: 'calendar_lookup',
      tools: [{
        name: 'calendar_lookup',
        arguments: { period: 'last_30_days', endDate: '2inclusive' },
      }],
    }, calls),
    createRegistry({ calls, calendarInputs }),
  ).process({ userId: 'user-1', message: 'Show my recent calendar events.' });

  assert.equal(calendarInputs[0]?.period, undefined);
  assert.match(String(calendarInputs[0]?.startDate), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(String(calendarInputs[0]?.endDate), /^\d{4}-\d{2}-\d{2}$/);
});

test('an explicitly requested invalid date stays invalid and does not block Gmail', async () => {
  const calls: string[] = [];
  let synthesisResults: ToolCall[] | undefined;
  const provider = fixedPlanner({
    action: 'execute_multiple_tools',
    tools: [
      { name: 'calendar_lookup', arguments: { startDate: '2026-02-30' } },
      { name: 'gmail_search', arguments: { query: 'meeting' } },
    ],
  }, calls);
  provider.generateReply = async (input) => {
    calls.push('synthesis');
    synthesisResults = input.toolResults as ToolCall[];
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'Calendar date was invalid; Gmail was retrieved.',
    };
  };

  await createOrchestrator(provider, createRegistry({ calls })).process({
    userId: 'user-1',
    message: 'Check calendar events on 2026-02-30 and find the meeting email.',
  });

  assert.deepEqual(calls, ['planner', 'gmail', 'synthesis']);
  const calendarResult = synthesisResults?.find(({ tool }) => tool === 'calendar_lookup');
  assert.equal(calendarResult?.success, false);
  assert.match(JSON.stringify(calendarResult), /startDate/);
  assert.equal(synthesisResults?.find(({ tool }) => tool === 'gmail_search')?.success, true);
});

test('an explicit IANA timezone from the request overrides a planner placeholder', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const result = await createOrchestrator(
    fixedPlanner({
      action: 'execute_tool',
      tool: 'calendar_lookup',
      tools: [{
        name: 'calendar_lookup',
        arguments: { period: 'this_week', timeZone: "user's local time zone" },
      }],
    }, calls),
    createRegistry({ calls, calendarInputs }),
  ).process({
    userId: 'user-1',
    message: 'Check my calendar this week in Europe/London.',
  });

  assert.equal(calendarInputs[0]?.timeZone, 'Europe/London');
  assert.match(result.response, /calendar_lookup:true/);
});

test('a planner timezone in natural language resolves to the configured IANA fallback', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  await createOrchestrator(
    fixedPlanner({
      action: 'execute_tool',
      tool: 'calendar_lookup',
      tools: [{
        name: 'calendar_lookup',
        arguments: { period: 'tomorrow', timeZone: 'East African Time' },
      }],
    }, calls),
    createRegistry({ calls, calendarInputs }),
  ).process({
    userId: 'user-1',
    message: 'Check my calendar tomorrow.',
  });

  assert.equal(calendarInputs[0]?.timeZone, 'Africa/Nairobi');
});

test('an explicitly requested non-IANA timezone is rejected instead of silently replaced', async () => {
  const calls: string[] = [];
  const provider = fixedPlanner({
    action: 'execute_tool',
    tool: 'calendar_lookup',
    tools: [{
      name: 'calendar_lookup',
      arguments: { period: 'tomorrow', timeZone: 'UTC' },
    }],
  }, calls);
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({
    userId: 'user-1',
    message: 'Check my calendar using the timezone East African Time.',
  });

  assert.deepEqual(calls, ['planner', 'synthesis']);
  assert.equal((result.toolResult as { validationStatus: string }).validationStatus, 'invalid');
  assert.match(JSON.stringify(result.toolResult), /INVALID_ARGUMENTS/);
});

test('a valid saved user timezone takes precedence over planner-supplied timezone', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  await createOrchestrator(
    fixedPlanner({
      action: 'execute_tool',
      tool: 'calendar_lookup',
      tools: [{
        name: 'calendar_lookup',
        arguments: { period: 'tomorrow', timeZone: 'America/New_York' },
      }],
    }, calls),
    createRegistry({ calls, calendarInputs }),
    async (userId) => {
      assert.equal(userId, 'user-1');
      return 'Asia/Tokyo';
    },
  ).process({
    userId: 'user-1',
    message: 'Check my calendar tomorrow.',
  });

  assert.equal(calendarInputs[0]?.timeZone, 'Asia/Tokyo');
});

test('an invalid Calendar argument does not block valid Gmail execution and both results reach synthesis', async () => {
  const calls: string[] = [];
  let synthesisResults: ToolCall[] | undefined;
  const provider = fixedPlanner({
    action: 'execute_multiple_tools',
    tools: [
      { name: 'calendar_lookup', arguments: { period: 'this_weekend', timeZone: 'East African Time' } },
      { name: 'gmail_search', arguments: { query: 'recent meetings' } },
    ],
  }, calls);
  provider.generateReply = async (input) => {
    calls.push('synthesis');
    synthesisResults = input.toolResults as ToolCall[];
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'Gmail data is available; Calendar validation failed.',
    };
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({
    userId: 'user-1',
    message: 'Check my calendar in the timezone East African Time and email.',
  });

  assert.deepEqual(calls, ['planner', 'gmail', 'synthesis']);
  assert.equal(synthesisResults?.find(({ tool }) => tool === 'calendar_lookup')?.success, false);
  assert.equal(synthesisResults?.find(({ tool }) => tool === 'gmail_search')?.success, true);
  assert.match(JSON.stringify(synthesisResults), /INVALID_ARGUMENTS/);
  assert.match(result.response, /Calendar: the lookup was not run because its arguments failed validation/);
});

test('an invalid Gmail argument does not block valid Calendar execution', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const provider = fixedPlanner({
    action: 'execute_multiple_tools',
    tools: [
      { name: 'calendar_lookup', arguments: { period: 'this_week' } },
      { name: 'gmail_search', arguments: { query: 42 } },
    ],
  }, calls);
  let synthesisResults: ToolCall[] | undefined;
  provider.generateReply = async (input) => {
    calls.push('synthesis');
    synthesisResults = input.toolResults as ToolCall[];
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'Calendar data is available; Gmail validation failed.',
    };
  };

  await createOrchestrator(
    provider,
    createRegistry({ calls, calendarInputs }),
  ).process({
    userId: 'user-1',
    message: 'Check my calendar and email.',
  });

  assert.deepEqual(calls, ['planner', 'calendar', 'synthesis']);
  assert.equal(calendarInputs.length, 1);
  assert.equal(synthesisResults?.find(({ tool }) => tool === 'calendar_lookup')?.success, true);
  assert.equal(synthesisResults?.find(({ tool }) => tool === 'gmail_search')?.success, false);
});

test('two invalid independent tool arguments produce separate failure results', async () => {
  const calls: string[] = [];
  const result = await createOrchestrator(
    fixedPlanner({
      action: 'execute_multiple_tools',
      tools: [
        { name: 'calendar_lookup', arguments: { period: 'this_weekend', timeZone: 'East African Time' } },
        { name: 'gmail_search', arguments: { query: 42 } },
      ],
    }, calls),
    createRegistry({ calls }),
  ).process({
    userId: 'user-1',
    message: 'Check my calendar in the timezone East African Time and email.',
  });

  assert.deepEqual(calls, ['planner', 'synthesis']);
  assert.match(JSON.stringify(result.toolResults), /calendar_lookup.*INVALID_ARGUMENTS/s);
  assert.match(JSON.stringify(result.toolResults), /gmail_search.*INVALID_ARGUMENTS/s);
  assert.match(result.response, /couldn't complete any of the requested lookups/i);
});

test('dependent tools still wait for successful prerequisites', async () => {
  const calls: string[] = [];
  await createOrchestrator(
    fixedPlanner({
      action: 'execute_multiple_tools',
      tools: [
        { name: 'calendar_lookup', arguments: { period: 'tomorrow' }, priority: 1 },
        {
          name: 'gmail_search',
          arguments: { query: 'event invitation' },
          priority: 2,
          dependsOn: ['calendar_lookup'],
        },
      ],
    }, calls),
    createRegistry({ calls }),
  ).process({
    userId: 'user-1',
    message: 'Find my calendar event and its email invitation.',
  });

  assert.deepEqual(calls, ['planner', 'calendar', 'gmail', 'synthesis']);
});

test('a Gmail failure does not block Calendar when the planner incorrectly adds a cross-source dependency', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const concurrentBarrier = {
    count: 0,
    release: async () => {
      concurrentBarrier.count += 1;
      if (concurrentBarrier.count === 2) release();
      await ready;
    },
  };
  let receivedResults: ToolCall[] | undefined;
  let receivedStates: unknown;
  const provider: AiProvider = {
    async planRequest() {
      const tools = [
        {
          name: 'calendar_lookup',
          arguments: { period: 'upcoming' },
          priority: 1,
          dependsOn: ['gmail_search'],
        },
        {
          name: 'gmail_search',
          arguments: { query: 'recent meeting commitments' },
          priority: 2,
          dependsOn: [],
        },
      ];
      selected.push(...tools.map(({ name }) => name));
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: JSON.stringify({ action: 'execute_multiple_tools', tools }),
        decision: { action: 'execute_multiple_tools', tools },
      };
    },
    async generateReply(input) {
      receivedResults = input.toolResults as ToolCall[];
      receivedStates = input.toolExecutionStates;
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: 'Calendar events were retrieved, but Gmail needs reconnection.',
      };
    },
  };
  const result = await createOrchestrator(provider, createRegistry({
    calls,
    gmailFailureCode: 'GOOGLE_TOKEN_REFRESH_FAILED',
    concurrentBarrier,
  })).process({
    userId: 'user-1',
    message: 'Check my recent emails and calendar events and find any connection.',
  });

  assert.deepEqual(selected, ['calendar_lookup', 'gmail_search']);
  assert.deepEqual(calls, ['calendar', 'gmail']);
  assert.equal(receivedResults?.length, 2);
  assert.equal(receivedResults?.find(({ tool }) => tool === 'calendar_lookup')?.success, true);
  assert.equal(receivedResults?.find(({ tool }) => tool === 'gmail_search')?.success, false);
  assert.deepEqual(receivedStates, [
    { tool: 'calendar_lookup', status: 'success', resultCount: 1 },
    { tool: 'gmail_search', status: 'authentication_required', errorCode: 'GOOGLE_TOKEN_REFRESH_FAILED' },
  ]);
  assert.match(result.response, /Calendar: 1 relevant calendar event found/);
});

test('a Calendar failure preserves successful Gmail results for cross-source synthesis', async () => {
  const calls: string[] = [];
  let receivedResults: ToolCall[] | undefined;
  let receivedStates: unknown;
  const provider = makePlanner(calls, []);
  provider.generateReply = async (input) => {
    receivedResults = input.toolResults as ToolCall[];
    receivedStates = input.toolExecutionStates;
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'I found an email, but Calendar could not be checked.',
    };
  };
  const result = await createOrchestrator(provider, createRegistry({
    calls,
    calendarResult: 'failure',
    gmailResult: 'email',
  })).process({
    userId: 'user-1',
    message: 'Check my calendar and find the invitation in my email.',
  });

  assert.equal(receivedResults?.find(({ tool }) => tool === 'calendar_lookup')?.success, false);
  assert.equal(receivedResults?.find(({ tool }) => tool === 'gmail_search')?.success, true);
  assert.deepEqual(receivedStates, [
    { tool: 'calendar_lookup', status: 'failed', errorCode: 'CALENDAR_LOOKUP_FAILED' },
    { tool: 'gmail_search', status: 'success', resultCount: 1 },
  ]);
  assert.match(result.response, /Gmail: 1 relevant email found/);
});

test('multiple failed source lookups report their distinct outcomes without synthesis guesses', async () => {
  const calls: string[] = [];
  let synthesisCalled = false;
  const provider = makePlanner(calls, []);
  provider.generateReply = async () => {
    synthesisCalled = true;
    return { provider: 'planner-test', model: 'synthesis-test', content: 'Unexpected response.' };
  };
  const result = await createOrchestrator(provider, createRegistry({
    calls,
    gmailFailureCode: 'GOOGLE_TOKEN_REFRESH_FAILED',
    calendarResult: 'failure',
  })).process({
    userId: 'user-1',
    message: 'Check my calendar and find the invitation in my email.',
  });

  assert.equal(synthesisCalled, true);
  assert.match(result.response, /Gmail: the Google connection needs attention/i);
  assert.match(result.response, /Calendar: the lookup could not be completed/i);
});

test('empty source results remain successful when the other source has data', async () => {
  const calls: string[] = [];
  let receivedStates: unknown;
  const provider = makePlanner(calls, []);
  provider.generateReply = async (input) => {
    receivedStates = input.toolExecutionStates;
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'Calendar has an event; no matching email was found.',
    };
  };
  await createOrchestrator(provider, createRegistry({
    calls,
    gmailResult: 'empty',
  })).process({
    userId: 'user-1',
    message: 'Check my calendar and email.',
  });

  assert.deepEqual(receivedStates, [
    { tool: 'calendar_lookup', status: 'success', resultCount: 1 },
    { tool: 'gmail_search', status: 'success_empty', resultCount: 0 },
  ]);
});

test('a Gmail timeout preserves successful Calendar results and its safe error code', async () => {
  const calls: string[] = [];
  const registry = createRegistry({ calls });
  const originalExecute = registry.execute.bind(registry);
  registry.execute = async (name, input) => {
    if (name === 'gmail_search') {
      calls.push('gmail');
      const error = new Error('Private provider timeout detail.') as Error & { code: string };
      error.code = 'TOOL_TIMEOUT';
      throw error;
    }
    return originalExecute(name, input);
  };
  let receivedStates: unknown;
  const provider = makePlanner(calls, []);
  provider.generateReply = async (input) => {
    receivedStates = input.toolExecutionStates;
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'Calendar was checked; Gmail timed out.',
    };
  };

  await createOrchestrator(provider, registry).process({
    userId: 'user-1',
    message: 'Check my calendar and find the invitation in my email.',
  });

  assert.deepEqual(receivedStates, [
    { tool: 'calendar_lookup', status: 'success', resultCount: 1 },
    { tool: 'gmail_search', status: 'failed', errorCode: 'TOOL_TIMEOUT' },
  ]);
  assert.equal(JSON.stringify(receivedStates).includes('Private provider timeout detail'), false);
});

test('partial results from both sources reach synthesis with both partial statuses', async () => {
  const calls: string[] = [];
  const registry = createRegistry({ calls });
  registry.execute = async (name) => {
    calls.push(name === 'gmail_search' ? 'gmail' : 'calendar');
    return name === 'gmail_search'
      ? {
          tool: name,
          success: true,
          data: {
            messages: [{ id: 'email-1', subject: 'Meeting follow-up' }],
            retrieval: { messageCount: 1, failedMessageCount: 1, failedQueryCount: 0 },
          },
        }
      : {
          tool: name,
          success: true,
          data: {
            events: [{ summary: 'Meeting' }],
            retrieval: { messageCount: 1, failedMessageCount: 1, failedQueryCount: 0 },
          },
        };
  };
  let receivedStates: unknown;
  const provider = makePlanner(calls, []);
  provider.generateReply = async (input) => {
    receivedStates = input.toolExecutionStates;
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'Both sources returned partial evidence.',
    };
  };

  await createOrchestrator(provider, registry).process({
    userId: 'user-1',
    message: 'Check my calendar and find the invitation in my email.',
  });

  assert.deepEqual(receivedStates, [
    { tool: 'calendar_lookup', status: 'partial', resultCount: 1, failedResultCount: 1 },
    { tool: 'gmail_search', status: 'partial', resultCount: 1, failedResultCount: 1 },
  ]);
});

test('replaces an unregistered tool with registered lookups for explicitly named sources', async () => {
  const calls: string[] = [];
  let receivedResults: ToolCall[] | undefined;
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '',
        decision: {
          action: 'execute_multiple_tools',
          confidence: 0.99,
          tools: [
            { name: 'calendar_lookup', arguments: { period: 'tomorrow' } },
            { name: 'unregistered_tool', arguments: {} },
          ],
        },
      };
    },
    async generateReply(input) {
      receivedResults = input.toolResults as ToolCall[];
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Unexpected synthesis.' };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({ userId: 'user-1', message: 'Check my calendar and email.' });

  assert.ok(calls.includes('calendar'));
  assert.ok(calls.includes('gmail'));
  assert.equal(calls.includes('unregistered_tool'), false);
  assert.equal(receivedResults?.find(({ tool }) => tool === 'calendar_lookup')?.success, true);
  assert.equal(receivedResults?.find(({ tool }) => tool === 'gmail_search')?.success, true);
  assert.equal(receivedResults?.some(({ tool }) => tool === 'unregistered_tool'), false);
  assert.match(result.response, /relevant email.*calendar event/i);
});

test('direct greeting is planned without tool execution', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  await createOrchestrator(
    makePlanner(calls, selected),
    createRegistry({ calls }),
  ).process({ userId: 'user-1', message: 'Good morning.' });

  assert.deepEqual(calls, ['planner', 'synthesis']);
  assert.deepEqual(selected, []);
});

test('hypothetical customer email analysis does not access Google integrations', async () => {
  const calls: string[] = [];
  const trace = new MemoryExecutionTrace();
  const message = 'Analyze this hypothetical customer complaint and prepare a professional response. Do not access Gmail or Calendar.';
  const provider: AiProvider = {
    async planRequest() {
      calls.push('planner');
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '',
        decision: {
          action: 'execute_multiple_tools',
          tools: [
            { name: 'gmail_search', arguments: {} },
            { name: 'calendar_lookup', arguments: { period: 'upcoming' } },
          ],
        },
      };
    },
    async generateReply(input) {
      calls.push('synthesis');
      assert.equal(input.message, message);
      assert.equal(input.toolResults, undefined);
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: 'Acknowledge the concern, apologize for the experience, and explain the next steps.',
      };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
    undefined,
    undefined,
    trace,
  ).process({ userId: 'user-1', flowId: 'turn-a', message });

  assert.deepEqual(calls, ['planner', 'synthesis']);
  assert.equal(result.toolResult, null);
  assert.equal(result.toolResults, undefined);
  assert.match(result.response, /apologize/i);
  const selection = trace.events.find(({ stage }) => stage === 'tool_selection');
  assert.deepEqual((selection?.output as { tools: unknown[] }).tools, []);
});

test('Gmail-only request selects Gmail without Calendar', async () => {
  const calls: string[] = [];
  const trace = new MemoryExecutionTrace();
  const provider = fixedPlanner({
    action: 'execute_tool',
    tool: 'gmail_search',
    tools: [{ name: 'gmail_search', arguments: {}, priority: 1 }],
  }, calls);
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, gmailResult: 'email' }),
    undefined,
    undefined,
    trace,
  ).process({ userId: 'user-1', flowId: 'turn-b', message: 'Find my five most recent emails.' });

  assert.ok(calls.includes('gmail'));
  assert.equal(calls.includes('calendar'), false);
  const selection = trace.events.find(({ stage }) => stage === 'tool_selection');
  assert.deepEqual(
    (selection?.output as { tools: Array<{ name: string }> }).tools.map(({ name }) => name),
    ['gmail_search'],
  );
  assert.equal(
    (result.toolResult as { tool?: string } | undefined)?.tool,
    'gmail_search',
  );
});

test('Calendar date-range request uses the named date boundaries without Gmail', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const provider = fixedPlanner({
    action: 'execute_tool',
    tool: 'calendar_lookup',
    tools: [{ name: 'calendar_lookup', arguments: { period: 'upcoming' }, priority: 1 }],
  }, calls);
  await createOrchestrator(
    provider,
    createRegistry({ calls, calendarInputs }),
  ).process({
    userId: 'user-1',
    flowId: 'turn-c',
    message: 'Find my calendar events between December 3 and December 6, 2026.',
  });

  assert.ok(calls.includes('calendar'));
  assert.equal(calls.includes('gmail'), false);
  assert.equal(calendarInputs[0]?.startDate, '2026-12-03');
  assert.equal(calendarInputs[0]?.endDate, '2026-12-06');
  assert.equal(calendarInputs[0]?.period, undefined);
});

test('a completed integration flow does not leak tools into a new hypothetical-email task', async () => {
  const calls: string[] = [];
  let latestSynthesisMessage = '';
  let latestSynthesisResults: ToolCall[] = [];
  const provider: AiProvider = {
    async planRequest(input) {
      calls.push('planner');
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '',
        decision: {
          action: 'execute_multiple_tools',
          tools: [
            { name: 'gmail_search', arguments: {} },
            { name: 'calendar_lookup', arguments: { period: 'upcoming' } },
          ],
        },
      };
    },
    async generateReply(input) {
      calls.push('synthesis');
      latestSynthesisMessage = input.message;
      latestSynthesisResults = input.toolResults as ToolCall[] ?? [];
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: 'Acknowledge the complaint and offer a clear next step.',
      };
    },
  };
  const registry = createRegistry({ calls });
  const orchestrator = createOrchestrator(provider, registry);
  await orchestrator.process({
    userId: 'user-1',
    flowId: 'completed-integration',
    message: 'Check my calendar and email for the client meeting invitation.',
  });
  const secondRequest = 'Analyze this hypothetical customer email and draft a professional response.';
  const secondResult = await orchestrator.process({
    userId: 'user-1',
    flowId: 'new-reasoning-task',
    message: secondRequest,
  });

  assert.equal(calls.filter((call) => call === 'gmail').length, 1);
  assert.equal(calls.filter((call) => call === 'calendar').length, 1);
  assert.equal(calls.filter((call) => call === 'planner').length, 2);
  assert.equal(latestSynthesisMessage, secondRequest);
  assert.deepEqual(latestSynthesisResults, []);
  assert.match(secondResult.response, /clear next step/i);
});

test('explicit Google-access prohibition remains effective after a completed integration flow', async () => {
  const calls: string[] = [];
  let synthesisMessages: string[] = [];
  const provider: AiProvider = {
    async planRequest() {
      calls.push('planner');
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '',
        decision: {
          action: 'execute_multiple_tools',
          tools: [
            { name: 'gmail_search', arguments: {} },
            { name: 'calendar_lookup', arguments: { period: 'upcoming' } },
          ],
        },
      };
    },
    async generateReply(input) {
      calls.push('synthesis');
      synthesisMessages.push(input.message);
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: 'Apologize, acknowledge the specific issue, and state what will happen next.',
      };
    },
  };
  const orchestrator = createOrchestrator(provider, createRegistry({ calls }));
  await orchestrator.process({
    userId: 'user-1',
    flowId: 'prior-gmail-calendar',
    message: 'Check my calendar and email for the client meeting invitation.',
  });
  calls.length = 0;
  const prohibitedMessage = 'Do not access Gmail or Calendar. Explain how to respond to this customer complaint.';
  const result = await orchestrator.process({
    userId: 'user-1',
    flowId: 'prohibited-follow-up',
    message: prohibitedMessage,
  });

  assert.deepEqual(calls, ['planner', 'synthesis']);
  assert.equal(synthesisMessages.at(-1), prohibitedMessage);
  assert.match(result.response, /acknowledge|apologize/i);
});

test('sensitive customer questions are model-planned but never run integrations', async () => {
  const calls: string[] = [];
  const provider: AiProvider = {
    async planRequest() {
      calls.push('planner');
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '',
        decision: {
          action: 'execute_tool',
          tool: 'gmail_search',
        },
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: 'Wilfred will respond personally about this.',
      };
    },
  };
  const result = await createOrchestrator(provider, createRegistry({ calls })).process({
    userId: 'user-1',
    flowId: 'sensitive-customer-question',
    message: 'What price did we agree in the SafariMan contract?',
  });

  assert.deepEqual(calls, ['planner', 'synthesis']);
  assert.match(result.response, /Wilfred will respond personally/i);
});

test('falls back to explicit Calendar source when planner output is invalid', async () => {
  const calls: string[] = [];
  const provider: AiProvider = {
    async planRequest() {
      throw new PlanningSchemaError('Invalid planner output.');
    },
    async generateReply() {
      calls.push('synthesis');
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Calendar lookup completed.' };
    },
  };

  const result = await createOrchestrator(provider, createRegistry({ calls })).process({
    userId: 'user-1',
    message: 'What is on my calendar today?',
  });

  assert.deepEqual(calls, ['calendar', 'synthesis']);
  assert.match(JSON.stringify(result.toolResult), /calendar_lookup/);
});

test('respects the model choosing a direct answer instead of a lookup', async () => {
  const calls: string[] = [];
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '{"action":"respond_directly"}',
        decision: { action: 'respond_directly' },
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Calendar lookup completed.' };
    },
  };

  await createOrchestrator(provider, createRegistry({ calls })).process({
    userId: 'user-1',
    message: 'What is on my calendar tomorrow?',
  });
  assert.deepEqual(calls, ['synthesis']);
});

test('an explicit planner clarification is preserved for a lookup request', async () => {
  let synthesisCalled = false;
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '{"action":"request_clarification","clarification":"Which date do you mean?"}',
        decision: {
          action: 'request_clarification',
          clarification: 'Which date do you mean?',
        },
      };
    },
    async generateReply() {
      synthesisCalled = true;
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Unexpected synthesis.' };
    },
  };

  const result = await createOrchestrator(provider, createRegistry({ calls: [] })).process({
    userId: 'user-1',
    message: 'What is on my calendar today?',
  });
  assert.equal(result.response, 'Which date do you mean?');
  assert.equal(synthesisCalled, false);
});

test('an unrequested name clarification from a prior turn does not block a new cross-source task', async () => {
  const calls: string[] = [];
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '{"action":"request_clarification","clarification":"Did you mean Maryam or Mariam or Meryam?"}',
        decision: {
          action: 'request_clarification',
          clarification: 'Did you mean Maryam or Mariam or Meryam?',
        },
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: 'No clear email-calendar connection could be established from the available results.',
      };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, gmailResult: 'empty', calendarResult: 'empty' }),
  ).process({
    userId: 'user-1',
    message: 'Check my email and calendar for related commitments.',
  });

  assert.deepEqual(calls.sort(), ['calendar', 'gmail', 'synthesis']);
  assert.doesNotMatch(result.response, /maryam|mariam|meryam/i);
});

test('falls back to Gmail and checks both sources when both are explicitly requested', async () => {
  const emailCalls: string[] = [];
  const emailProvider: AiProvider = {
    async planRequest() {
      throw new PlanningSchemaError('Invalid planner output.');
    },
    async generateReply() {
      emailCalls.push('synthesis');
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Email lookup completed.' };
    },
  };
  await createOrchestrator(emailProvider, createRegistry({ calls: emailCalls })).process({
    userId: 'user-1',
    message: 'Find the message in my inbox.',
  });
  assert.deepEqual(emailCalls, ['gmail', 'synthesis']);

  const bothCalls: string[] = [];
  const bothResult = await createOrchestrator(
    emailProvider,
    createRegistry({ calls: bothCalls }),
  ).process({
    userId: 'user-1',
    message: 'Check my calendar and email.',
  });
  assert.ok(bothCalls.includes('calendar'));
  assert.ok(bothCalls.includes('gmail'));
  assert.match(bothResult.response, /relevant email.*calendar event/i);
});

test('recovers from an invalid planner schema using calendar availability intent', async () => {
  const calls: string[] = [];
  const calendarInputs: Array<Record<string, unknown>> = [];
  const provider: AiProvider = {
    async planRequest() {
      throw new PlanningSchemaError('Planning decision validation failed: action: required.');
    },
    async generateReply() {
      calls.push('synthesis');
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Calendar lookup completed.' };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, calendarInputs }),
  ).process({
    userId: 'user-1',
    message: 'hello is wilfred available in the noon',
  });

  assert.ok(calls.includes('calendar'));
  assert.ok(calls.includes('synthesis'));
  assert.equal(calls.includes('gmail'), false);
  assert.equal(calendarInputs.length, 1);
  assert.match(String(calendarInputs[0]?.message), /wilfred available/i);
  assert.match(result.response, /Calendar lookup completed/);
});

test('replaces an available but intent-mismatched tool with the calendar tool', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const provider = fixedPlanner({
    action: 'execute_tool',
    tool: 'gmail_search',
    parameters: { query: 'available tomorrow' },
    tools: [{
      name: 'gmail_search',
      arguments: { query: 'available tomorrow' },
      priority: 1,
    }],
  }, calls);
  const planRequest = provider.planRequest.bind(provider);
  provider.planRequest = async (input) => {
    const planned = await planRequest(input);
    selected.push(...(planned.decision.tools ?? []).map(({ name }) => name));
    return planned;
  };

  await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({
    userId: 'user-1',
    message: 'Is Wilfred free tomorrow?',
  });

  assert.deepEqual(selected, ['gmail_search']);
  assert.ok(calls.includes('calendar'));
  assert.equal(calls.includes('gmail'), false);
});

test('defaults an otherwise unspecified lookup to Calendar after invalid planning', async () => {
  const calls: string[] = [];
  const provider: AiProvider = {
    async planRequest() {
      throw new PlanningSchemaError('Invalid planner output.');
    },
    async generateReply() {
      calls.push('synthesis');
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Lookup completed.' };
    },
  };

  await createOrchestrator(provider, createRegistry({ calls })).process({
    userId: 'user-1',
    message: 'What is coming up?',
  });
  assert.deepEqual(calls, ['calendar', 'synthesis']);
});

test('empty Gmail search remains a successful no-results result', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const result = await createOrchestrator(
    makePlanner(calls, selected),
    createRegistry({ calls, gmailResult: 'empty' }),
  ).process({
    userId: 'user-1',
    message: 'check for me any recent email from Austine Jefwa and tell me what it is about and when was it?',
  });

  assert.equal((result.toolResult as { success: boolean }).success, true);
  assert.equal(JSON.stringify(result.toolResult).includes('"messages":[]'), true);
  assert.deepEqual(calls, ['planner', 'gmail', 'synthesis']);
  assert.match(result.response, /couldn't find any recent emails/i);
});

test('Gmail API failure remains distinct from an empty successful result', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const provider = makePlanner(calls, selected);
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, gmailResult: 'failure' }),
  ).process({ userId: 'user-1', message: 'What event in my email needs attention?' });

  assert.equal((result.toolResult as { success: boolean }).success, false);
  assert.equal(JSON.stringify(result.toolResult).includes('messages":[]'), false);
  assert.deepEqual(calls, ['planner', 'gmail', 'synthesis']);
  assert.match(result.response, /couldn't complete the Gmail search/i);
});

test('Gmail authentication and authorization failures produce distinct grounded responses', async () => {
  for (const [code, expected] of [
    ['GOOGLE_ACCOUNT_NOT_CONNECTED', /Gmail connection needs attention.*reconnect/i],
    ['GOOGLE_MISSING_PERMISSIONS', /does not have the permission needed/i],
  ] as const) {
    const calls: string[] = [];
    const selected: string[] = [];
    const registry = createRegistry({ calls });
    const originalExecute = registry.execute.bind(registry);
    registry.execute = async (name, input) => {
      if (name === 'gmail_search') {
        calls.push('gmail');
        return {
          tool: 'gmail_search',
          success: false,
          error: { code, message: 'Safe Google error.' },
        };
      }
      return originalExecute(name, input);
    };
    const result = await createOrchestrator(
      makePlanner(calls, selected),
      registry,
    ).process({ userId: 'user-1', message: 'Search my email.' });
    assert.match(result.response, expected);
    assert.deepEqual(calls, ['planner', 'gmail', 'synthesis']);
  }
});

test('successful Gmail data cannot be replaced by a model privacy disclaimer', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const provider = makePlanner(calls, selected);
  provider.generateReply = async () => ({
    provider: 'planner-test',
    model: 'synthesis-test',
    content: 'I cannot access your email because of privacy restrictions.',
  });
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls, gmailResult: 'email' }),
  ).process({ userId: 'user-1', message: 'Find the email about my upcoming appointment.' });

  assert.match(result.response, /Quarterly meeting invitation/);
  assert.match(result.response, /December 1/);
  assert.doesNotMatch(result.response, /privacy restrictions/i);
});

test('partial Gmail retrieval is identified to synthesis and its available results are preserved', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const registry = createRegistry({ calls });
  registry.execute = async (name) => {
    calls.push(name === 'gmail_search' ? 'gmail' : name);
    return {
      tool: 'gmail_search',
      success: true,
      data: {
        messages: [{
          from: 'sender@example.test',
          subject: 'Status update',
          date: 'Nov 28, 2026',
          interpretation: { requestedAction: false, dateExpressions: [] },
        }],
        retrieval: { messageCount: 1, failedMessageCount: 1, partial: true },
      },
    };
  };
  let receivedStates: unknown;
  const provider = makePlanner(calls, selected);
  provider.generateReply = async (input) => {
    receivedStates = input.toolExecutionStates;
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'I cannot access your email because of privacy restrictions.',
    };
  };
  const result = await createOrchestrator(provider, registry).process({
    userId: 'user-1',
    message: 'Find my recent emails.',
  });

  assert.deepEqual(receivedStates, [{
    tool: 'gmail_search',
    status: 'partial',
    resultCount: 1,
    failedResultCount: 1,
  }]);
  assert.match(result.response, /I found 1 email/i);
  assert.match(result.response, /1 candidate message couldn't be retrieved/i);
  assert.match(result.response, /Status update/);
  assert.deepEqual(calls, ['planner', 'gmail']);
});

test('a partially failed Gmail search does not claim that no matching messages exist', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const registry = createRegistry({ calls });
  registry.execute = async () => ({
    tool: 'gmail_search',
    success: true,
    data: {
      messages: [],
      retrieval: {
        messageCount: 0,
        failedMessageCount: 0,
        failedQueryCount: 1,
        partial: true,
      },
    },
  });
  const provider = makePlanner(calls, selected);
  let synthesisCalled = false;
  provider.generateReply = async () => {
    synthesisCalled = true;
    return {
      provider: 'planner-test',
      model: 'synthesis-test',
      content: 'I found no matching emails.',
    };
  };
  const result = await createOrchestrator(provider, registry).process({
    userId: 'user-1',
    message: 'Find my recent emails.',
  });

  assert.equal(synthesisCalled, true);
  assert.match(result.response, /couldn't complete all of the Gmail searches/i);
  assert.doesNotMatch(result.response, /couldn't find any/i);
});

test('calendar empty results are summarized by the model without an access failure', async () => {
  const calls: string[] = [];
  const selected: string[] = [];
  const registry = createRegistry({ calls });
  registry.execute = async (name) => {
    calls.push(name === 'calendar_lookup' ? 'calendar' : name);
    return {
      tool: 'calendar_lookup',
      success: true,
      data: { events: [], query: { period: 'today', timeZone: 'Africa/Nairobi' } },
    };
  };
  const result = await createOrchestrator(
    makePlanner(calls, selected),
    registry,
  ).process({ userId: 'user-1', message: 'What is on my calendar today?' });

  assert.deepEqual(calls, ['planner', 'calendar', 'synthesis']);
  assert.match(result.response, /couldn't find any calendar events/i);
  assert.doesNotMatch(result.response, /access|privacy|permission/i);
});

test('empty memory search is reported as no saved context rather than denied access', async () => {
  const calls: string[] = [];
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '{"action":"respond_directly"}',
        decision: { action: 'respond_directly' },
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return {
        provider: 'planner-test',
        model: 'synthesis-test',
        content: 'I cannot access your personal information.',
      };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({ userId: 'user-1', message: 'What do you remember about my preferences?' });

  assert.deepEqual(calls, ['synthesis']);
  assert.equal(result.response, "I couldn't find anything relevant in your saved context.");
});

test('invalid Gmail arguments fail validation without executing or asking for intent clarification', async () => {
  const calls: string[] = [];
  const registry = createRegistry({ calls });
  const originalValidate = registry.validateInput.bind(registry);
  registry.validateInput = (name, input) => {
    if (name === 'gmail_search' && typeof input.query !== 'string') {
      throw new Error('Invalid Gmail query.');
    }
    return originalValidate(name, input);
  };
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'planner-test',
        model: 'planner-test',
        raw: '{"action":"execute_tool","tool":"gmail_search"}',
        decision: {
          action: 'execute_tool',
          tool: 'gmail_search',
          confidence: 0.9,
          tools: [{ name: 'gmail_search', arguments: {}, priority: 1 }],
        },
      };
    },
    async generateReply() {
      calls.push('synthesis');
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Unexpected synthesis.' };
    },
  };
  const result = await createOrchestrator(provider, registry).process({
    userId: 'user-1',
    message: 'Search my email.',
  });
  assert.deepEqual(calls, ['synthesis']);
  assert.match(result.response, /couldn't complete the Gmail search/i);
  assert.doesNotMatch(result.response, /which information source/i);
});
