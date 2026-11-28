import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiOrchestrator } from '../src/modules/ai/orchestrator.js';
import { PlanningSchemaError, type AiPlanningDecision, type AiProvider } from '../src/modules/ai/provider.js';
import { interpretGmailMessage } from '../src/modules/google/gmail-result-interpreter.js';
import { MemoryService } from '../src/modules/memory/memory.service.js';
import { ApprovalService } from '../src/modules/tools/approval.service.js';
import { ToolRegistry } from '../src/modules/tools/tool-registry.js';

type ToolCall = {
  tool: string;
  success: boolean;
  data?: unknown;
  error?: string | { code: string; message: string };
};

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
      const resultText = JSON.stringify(toolResults);
      if (toolResults.some((tool) => tool.success === false)) {
        return { provider: 'planner-test', model: 'synthesis-test', content: 'I could not retrieve the email.' };
      }
      if (toolResults.some((tool) => tool.tool === 'gmail_search' && JSON.stringify(tool.data).includes('messages":[]'))) {
        return { provider: 'planner-test', model: 'synthesis-test', content: 'I found no matching emails.' };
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
  calls: string[];
  gmailQueries?: string[];
  concurrentBarrier?: { count: number; release: () => void };
}) {
  const registry = new ToolRegistry();
  registry.register({
    name: 'calendar_lookup',
    description: 'Read calendar events by date period.',
    risk: 'low',
    parameters: {
      type: 'object',
      properties: { period: { type: 'string', enum: ['today', 'tomorrow', 'this_week', 'upcoming'] } },
      required: ['period'],
      additionalProperties: false,
    },
    validateInput(input) {
      assert.equal(typeof input.period, 'string');
      return input;
    },
    async execute(input) {
      options.calls.push('calendar');
      await options.concurrentBarrier?.release();
      return {
        tool: 'calendar_lookup',
        success: true,
        data: { events: [{ summary: `Event for ${String(input.period)}` }] },
      };
    },
  });
  registry.register({
    name: 'gmail_search',
    description: 'Search Gmail and read full message bodies.',
    risk: 'low',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 500 },
        requiresFullContent: { type: 'boolean' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    validateInput(input) {
      assert.equal(typeof input.query, 'string');
      return input;
    },
    async execute(input) {
      options.calls.push('gmail');
      options.gmailQueries?.push(String(input.query));
      await options.concurrentBarrier?.release();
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
) {
  return new AiOrchestrator({
    memoryService: new MemoryService(),
    toolRegistry,
    approvalService: new ApprovalService(true),
    aiProvider: provider,
  });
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
  assert.deepEqual(observedInput.availableTools?.map(({ name }) => name), ['calendar_lookup', 'gmail_search']);
  assert.ok(observedInput.planningHints?.every((hint) => /non-binding/i.test(hint)));
  assert.equal(result.toolResult && JSON.stringify(result.toolResult).includes('Reply by December 1.'), true);
  assert.match(result.response, /December 4/);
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
  assert.equal(Array.isArray((result as { toolResults?: unknown[] }).toolResults), true);
});

test('rejects a multi-tool plan with an unregistered tool before any integration executes', async () => {
  const calls: string[] = [];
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
    async generateReply() {
      return { provider: 'planner-test', model: 'synthesis-test', content: 'Unexpected synthesis.' };
    },
  };
  const result = await createOrchestrator(
    provider,
    createRegistry({ calls }),
  ).process({ userId: 'user-1', message: 'Check my calendar and email.' });

  assert.deepEqual(calls, []);
  assert.match(result.response, /could not safely validate/i);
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

test('uses phrase fallback when planner returns no tool for a clear lookup', async () => {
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
  assert.deepEqual(calls, ['calendar', 'synthesis']);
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

test('falls back to Gmail for email phrases and asks when both sources are named', async () => {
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
  assert.deepEqual(bothCalls, []);
  assert.match(bothResult.response, /calendar or.*email/i);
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
  assert.deepEqual(calls, ['planner', 'gmail']);
  assert.equal(
    result.response,
    "I couldn't find any recent emails from Austine Jefwa in your connected Gmail account.",
  );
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
  assert.deepEqual(calls, ['planner', 'gmail']);
  assert.match(result.response, /couldn't complete the Gmail search/);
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
    assert.deepEqual(calls, ['planner', 'gmail']);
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

  assert.equal(synthesisCalled, false);
  assert.match(result.response, /couldn't complete all of the Gmail searches/i);
  assert.doesNotMatch(result.response, /couldn't find any/i);
});

test('calendar empty results are deterministic and are not described as an access failure', async () => {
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

  assert.deepEqual(calls, ['planner', 'calendar']);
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

  assert.deepEqual(calls, []);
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
  assert.deepEqual(calls, []);
  assert.match(result.response, /validate the requested lookup plan/i);
  assert.doesNotMatch(result.response, /which information source/i);
});
