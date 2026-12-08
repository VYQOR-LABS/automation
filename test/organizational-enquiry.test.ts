import assert from 'node:assert/strict';
import { test } from 'node:test';
import { logger } from '../src/lib/logger.js';
import { AiOrchestrator } from '../src/modules/ai/orchestrator.js';
import type { AiProvider, AiProviderInput } from '../src/modules/ai/provider.js';
import { ApprovalService } from '../src/modules/tools/approval.service.js';
import { ToolRegistry } from '../src/modules/tools/tool-registry.js';
import { MemoryService } from '../src/modules/memory/memory.service.js';
import {
  ExecutionTraceService,
  type ExecutionStageEvent,
} from '../src/modules/observability/execution-trace.service.js';
import { ConversationMemoryService, customerConversationKey, type ConversationMemoryRepository } from '../src/modules/conversation/conversation-memory.service.js';
import {
  type ConversationBookingState,
  type ConversationMessage,
} from '../src/modules/conversation/types.js';
import { retrieveOrganizationalKnowledge } from '../src/modules/organization/organizational-knowledge.js';

const POS_ENQUIRY =
  'We are a retail business looking for a custom POS system. What is your development process, approximate cost and timeline? Can it be developed in phases, what technical support and maintenance do you offer, and how can we arrange a consultation?';

const POS_REPLY =
  'Thanks for outlining your retail POS project. Our POS terminals serve retail, hospitality and enterprise, with inventory sync, receipts and real-time reporting. We offer a free discovery/strategy call, scoped proposals within 48 hours and a dedicated engineer from day one; pricing, delivery dates, phased rollout and POS-specific maintenance depend on scope, while our general post-deployment support is available round the clock. You can reach our team on WhatsApp +254 791 614 036 or at kimaniwilfred95@gmail.com. How many outlets will use the POS?';

test('organizational retrieval returns verified company facts and explicitly marks unknown policies', () => {
  const knowledge = retrieveOrganizationalKnowledge(POS_ENQUIRY);

  assert.equal(knowledge.isOrganizationalEnquiry, true);
  assert.equal(knowledge.isProjectEnquiry, true);
  assert.ok(knowledge.facts.some((fact) => /We are MR VYQOR LAB.*official website is https:\/\/vyqor\.co\.ke/.test(fact)));
  assert.ok(knowledge.facts.some((fact) => /Our services include POS terminals for retail, hospitality, and enterprise.*inventory sync.*real-time reporting/.test(fact)));
  assert.ok(knowledge.facts.some((fact) => /We offer a free discovery session.*scoped proposals within 48 hours.*dedicated engineer from day one/.test(fact)));
  assert.ok(knowledge.facts.some((fact) => /We offer round-the-clock post-deployment support/.test(fact)));
  assert.ok(knowledge.facts.some((fact) => /Project-specific prices depend on scope.*not established/.test(fact)));
  assert.ok(knowledge.facts.some((fact) => /we have not confirmed.*offline sales processing or synchronization after connectivity returns.*cash or M-Pesa POS payment setup/.test(fact)));
  assert.ok(knowledge.facts.some((fact) => /WhatsApp (?:at )?\+254 791 614 036.*kimaniwilfred95@gmail.com/.test(fact)));
  assert.doesNotMatch(knowledge.facts.join('\n'), /the website (?:lists|offers|publishes)|source:/i);
});

test('location, services, custom POS, contact, and portfolio questions retrieve useful company facts', () => {
  const cases = [
    { message: 'Where are you located?', fact: /We are based in Kilifi, Kenya/ },
    { message: 'What services does your organization offer?', fact: /Our services include.*website and web-app development/ },
    { message: 'Do you develop custom POS systems?', fact: /Our services include POS terminals/ },
    { message: 'How can I contact your team?', fact: /WhatsApp (?:at )?\+254 791 614 036.*kimaniwilfred95@gmail.com/ },
    { message: 'Where can I see examples of your work?', fact: /Our official website is https:\/\/vyqor\.co\.ke/ },
  ];

  for (const { message, fact } of cases) {
    const knowledge = retrieveOrganizationalKnowledge(message);
    assert.equal(knowledge.isOrganizationalEnquiry, true, message);
    assert.ok(knowledge.facts.some((entry) => /Our official website is https:\/\/vyqor\.co\.ke/.test(entry)), message);
    assert.ok(knowledge.facts.some((entry) => fact.test(entry)), message);
  }
});

test('location retrieval answers the latest question without inheriting prior POS topics', async () => {
  let plannerInput: AiProviderInput | undefined;
  let synthesisInput: AiProviderInput | undefined;
  let planningCalls = 0;
  let replyCalls = 0;
  const provider: AiProvider = {
    async planRequest(input) {
      planningCalls += 1;
      plannerInput = input;
      return {
        provider: 'test',
        model: 'test-model',
        raw: '{"action":"request_clarification"}',
        decision: {
          action: 'request_clarification',
          clarification: 'Are you asking about the POS project or a consultation?',
        },
      };
    },
    async generateReply(input) {
      replyCalls += 1;
      synthesisInput = input;
      return {
        provider: 'test',
        model: 'test-model',
        content: 'We are based in Kilifi, Kenya.',
      };
    },
  };
  const orchestrator = new AiOrchestrator({
    memoryService: new MemoryService(),
    toolRegistry: new ToolRegistry(),
    approvalService: new ApprovalService(true),
    aiProvider: provider,
  });

  const result = await orchestrator.process({
    userId: 'owner-1',
    conversationKey: customerConversationKey('+254 791 000 111'),
    conversationHistory: [
      { role: 'user', content: 'I operate three retail outlets in Kilifi and need a POS system with centralized reporting, employee permissions, M-Pesa integration and offline sales synchronization.' },
      { role: 'assistant', content: 'We can discuss the published POS services and scope the unverified requirements.' },
    ],
    message: 'Where is MR VYQOR LAB located?',
  });

  const selectedFacts = plannerInput?.organizationalKnowledge ?? [];
  assert.equal(planningCalls, 1);
  assert.equal(replyCalls, 1);
  assert.ok(selectedFacts.some((fact) => /Kilifi, Kenya/.test(fact)));
  assert.ok(selectedFacts.some((fact) => /No street address for customer visits is confirmed/.test(fact)));
  assert.equal(selectedFacts.some((fact) => /POS terminals|M-Pesa|offline sales/.test(fact)), false);
  assert.deepEqual(synthesisInput?.conversationHistory, [
    { role: 'user', content: 'I operate three retail outlets in Kilifi and need a POS system with centralized reporting, employee permissions, M-Pesa integration and offline sales synchronization.' },
    { role: 'assistant', content: 'We can discuss the published POS services and scope the unverified requirements.' },
  ]);
  assert.match(result.response, /Kilifi, Kenya/);
  assert.match(result.response, /we are based in Kilifi, Kenya/i);
  assert.doesNotMatch(result.response, /website|lists|according to|exact customer-facing office address/i);
  assert.doesNotMatch(result.response, /POS|M-Pesa|discovery call|outlets/i);
});

test('POS customer enquiry answers the full request even when planning proposes a premature clarification', async () => {
  let plannerInput: AiProviderInput | undefined;
  let synthesisInput: AiProviderInput | undefined;
  let composeInput: AiProviderInput | undefined;
  const provider: AiProvider = {
    async planRequest(input) {
      plannerInput = input;
      return {
        provider: 'test',
        model: 'test',
        raw: '{"action":"request_clarification","clarification":"How long would you like the consultation to be?"}',
        decision: {
          action: 'request_clarification',
          clarification: 'How long would you like the consultation to be?',
        },
      };
    },
    async generateReply(input) {
      if (input.contextualAnalysis) {
        synthesisInput = input;
      } else {
        composeInput = input;
      }
      return { provider: 'test', model: 'test', content: POS_REPLY };
    },
  };
  const orchestrator = new AiOrchestrator({
    memoryService: new MemoryService(),
    toolRegistry: new ToolRegistry(),
    approvalService: new ApprovalService(true),
    aiProvider: provider,
  });

  const result = await orchestrator.process({
    userId: 'owner-1',
    conversationKey: customerConversationKey('+254 791 000 111'),
    message: POS_ENQUIRY,
  });

  assert.ok(plannerInput?.organizationalKnowledge?.some((fact) => /POS terminals for retail/.test(fact)));
  assert.ok(synthesisInput?.organizationalKnowledge?.some((fact) => /round-the-clock post-deployment support/.test(fact)));
  const composedMessage = JSON.parse(composeInput?.message ?? '{}') as {
    draftResponse?: string;
    verifiedOrganizationalKnowledge?: string[];
  };
  assert.match(composedMessage.draftResponse ?? '', /free discovery/i);
  assert.ok(composedMessage.verifiedOrganizationalKnowledge?.some((fact) => /POS terminals for retail/.test(fact)));
  assert.match(result.response, /retail POS project/i);
  assert.match(result.response, /POS terminals serve retail, hospitality and enterprise, with inventory sync, receipts and real-time reporting/i);
  assert.match(result.response, /we offer a free discovery\/strategy call, scoped proposals within 48 hours and a dedicated engineer from day one/i);
  assert.match(result.response, /pricing, delivery dates, phased rollout and POS-specific maintenance depend on scope/i);
  assert.match(result.response, /our general post-deployment support is available round the clock/i);
  assert.match(result.response, /reach our team on WhatsApp/i);
  assert.match(result.response, /WhatsApp \+254 791 614 036.*kimaniwilfred95@gmail.com/i);
  assert.doesNotMatch(result.response, /how long.*consultation/i);
  assert.equal((result.response.match(/\?/g) ?? []).length, 1);
});

test('an offline sales question uses prior POS context and distinguishes unverified capability', async () => {
  let calendarExecutions = 0;
  let composeSummary: Record<string, unknown> | undefined;
  let synthesisInput: AiProviderInput | undefined;
  const answer =
    'Our POS terminals include inventory sync, receipts, and real-time reporting. We have not confirmed offline sales processing or synchronization after connectivity returns, so our team would need to verify that capability.';
  const toolRegistry = new ToolRegistry();
  toolRegistry.register({
    name: 'calendar_scheduling_lookup',
    description: 'Look up possible consultation times.',
    risk: 'low',
    execute: async () => {
      calendarExecutions += 1;
      return { candidateSlots: [] };
    },
  });
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'test',
        model: 'test',
        raw: '{"action":"execute_tool","tool":"calendar_scheduling_lookup"}',
        decision: {
          action: 'execute_tool',
          tool: 'calendar_scheduling_lookup',
          parameters: {},
        },
      };
    },
    async generateReply(input) {
      if (input.contextualAnalysis) synthesisInput = input;
      if (!input.contextualAnalysis) {
        const parsed = JSON.parse(input.message) as {
          structuredSummary?: Record<string, unknown>;
        };
        composeSummary = parsed.structuredSummary;
      }
      return { provider: 'test', model: 'test', content: answer };
    },
  };
  const orchestrator = new AiOrchestrator({
    memoryService: new MemoryService(),
    toolRegistry,
    approvalService: new ApprovalService(true),
    aiProvider: provider,
  });

  const result = await orchestrator.process({
    userId: 'owner-1',
    conversationKey: customerConversationKey('+254 791 000 111'),
    conversationHistory: [
      { role: 'user', content: 'I operate three Kilifi outlets and need a POS with centralized reporting, employee permissions, M-Pesa integration, and offline sales synchronization.' },
      { role: 'assistant', content: POS_REPLY },
    ],
    message: 'What would happen if our internet connection went down while processing sales?',
  });

  assert.equal(calendarExecutions, 0);
  assert.equal(composeSummary?.intent, 'organizational_enquiry');
  assert.ok(synthesisInput?.conversationHistory?.some(({ content }) => /three Kilifi outlets/.test(content)));
  assert.ok(synthesisInput?.organizationalKnowledge?.some((fact) => /offline sales processing or synchronization after connectivity returns/.test(fact)));
  assert.match(result.response, /our POS terminals include inventory sync, receipts, and real-time reporting/i);
  assert.match(result.response, /we have not confirmed offline sales processing or synchronization after connectivity returns/i);
  assert.doesNotMatch(result.response, /our POS supports offline|sales sync automatically/i);
});

class InMemoryConversationRepository implements ConversationMemoryRepository {
  private readonly records = new Map<string, {
    history: ConversationMessage[];
    summary: string;
    bookingState: ConversationBookingState;
  }>();

  async load(ownerUserId: string, conversationKey: string) {
    const stored = this.records.get(`${ownerUserId}:${conversationKey}`);
    return stored
      ? { ...stored, history: [...stored.history] }
      : undefined;
  }

  async saveTurn(input: {
    ownerUserId: string;
    conversationKey: string;
    customerMessage: string;
    assistantReply: string;
    bookingState: ConversationBookingState;
    summary: string;
  }) {
    const key = `${input.ownerUserId}:${input.conversationKey}`;
    const existing = this.records.get(key);
    this.records.set(key, {
      history: [
        ...(existing?.history ?? []),
        { role: 'user', content: input.customerMessage },
        { role: 'assistant', content: input.assistantReply },
      ],
      summary: input.summary,
      bookingState: input.bookingState,
    });
  }

  async clear(ownerUserId: string, conversationKey: string) {
    this.records.delete(`${ownerUserId}:${conversationKey}`);
  }
}

class RecordingExecutionTrace extends ExecutionTraceService {
  readonly events: Array<{ executionId: string; event: ExecutionStageEvent }> = [];

  override async start(_input: {
    executionId: string;
    flowId: string;
    message: string;
    userId?: string;
  }) {}

  override async record(executionId: string, event: ExecutionStageEvent) {
    this.events.push({ executionId, event: structuredClone(event) });
  }

  override async update(_executionId: string, _update: {
    status?: 'running' | 'completed' | 'failed';
    intent?: string;
    tools?: string[];
    model?: string;
    fallbackUsed?: boolean;
    finalResponse?: string;
    durationMs?: number;
  }) {}

  override async getLatestEvent(executionId: string) {
    const latest = this.events.filter((entry) => entry.executionId === executionId).at(-1)?.event;
    return latest ? { stage: latest.stage, status: latest.status } : undefined;
  }
}

test('A-G customer follow-ups preserve context while each latest message drives the reply', async (t) => {
  const ownerUserId = 'owner-sequence';
  const conversationKey = customerConversationKey('+254 791 000 111');
  const originalRequirements =
    'I operate three retail outlets in Kilifi and need a POS system with centralized reporting, employee permissions, M-Pesa integration and offline sales synchronization.';
  const tomorrowDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + 24 * 60 * 60 * 1000));
  const conversationMemory = new ConversationMemoryService(new InMemoryConversationRepository());
  await conversationMemory.saveCustomerTurn({
    ownerUserId,
    conversationKey,
    customerMessage: originalRequirements,
    assistantReply: 'I can help with the published POS services and identify features that need technical confirmation.',
  });
  const memoryService = new MemoryService();
  await memoryService.addMemory({ userId: ownerUserId, factText: originalRequirements, memoryDomain: 'work' });
  const expectedReplies = new Map([
    ['Where is MR VYQOR LAB located?', 'We are based in Kilifi, Kenya.'],
    ['Do you develop websites as well?', 'Yes, we develop websites and web apps, as well as e-commerce stores and marketplaces. Explore more at https://vyqor.co.ke.'],
    ['What would happen if our internet connection went down while processing sales?', 'Our POS terminals include inventory sync, receipts, and real-time reporting. We have not confirmed offline sales processing or synchronization after connectivity returns, so our team would need to verify that capability.'],
    ['Can I speak to someone from your team tomorrow?', `The team has available consultation slots tomorrow, ${tomorrowDate}, at 10:00 AM and 2:00 PM. Which time works better for you?`],
    ['What did I tell you about my three outlets?', 'You said you operate three retail outlets in Kilifi and need centralized reporting, employee permissions, M-Pesa integration, and offline sales synchronization.'],
    ['How much will the entire project cost?', 'A reliable quote needs scoping; cost depends on outlets and registers, integrations, data migration, permissions, and offline requirements. Which features are essential for the first release?'],
    ['Thank you. I will get back to you.', 'You are welcome. Take your time, and I will be here when you are ready.'],
  ]);
  const plannerMessages: string[] = [];
  const plannerHistories: ConversationMessage[][] = [];
  const replyMessages: string[] = [];
  const toolCalls: string[] = [];
  const logs: Array<{ fields: Record<string, unknown>; event: string }> = [];
  const executionTrace = new RecordingExecutionTrace();
  t.mock.method(logger, 'info', (fields: Record<string, unknown>, event: string) => {
    logs.push({ fields, event });
  });
  const toolRegistry = new ToolRegistry();
  toolRegistry.register({
    name: 'calendar_scheduling_lookup',
    description: 'Find available consultation times.',
    risk: 'low',
    parameters: { type: 'object', additionalProperties: true },
    execute: async () => {
      toolCalls.push('calendar_scheduling_lookup');
      return {
        tool: 'calendar_scheduling_lookup',
        success: true,
        data: {
          query: { availabilityPeriod: 'tomorrow', timeZone: 'Africa/Nairobi' },
          retrieval: { historicalStatus: 'completed', availabilityStatus: 'completed', partial: false },
          candidateSlots: [
            { date: tomorrowDate, time: '10:00', durationMinutes: 30 },
            { date: tomorrowDate, time: '14:00', durationMinutes: 30 },
          ],
          availabilityEvents: [],
        },
      };
    },
  });
  const provider: AiProvider = {
    async planRequest(input) {
      plannerMessages.push(input.message);
      plannerHistories.push(input.conversationHistory ?? []);
      await input.trace?.({ stage: 'model_input', model: 'test-model', input: { phase: 'planner' } });
      if (input.message === 'Where is MR VYQOR LAB located?') {
        return {
          provider: 'test',
          model: 'test-model',
          raw: '{"action":"request_clarification"}',
          decision: { action: 'request_clarification', clarification: 'Which project are you asking about?' },
        };
      }
      if (input.message === 'Can I speak to someone from your team tomorrow?') {
        await input.trace?.({ stage: 'model_output', model: 'test-model', output: { action: 'execute_tool' } });
        return {
          provider: 'test',
          model: 'test-model',
          raw: '{"action":"execute_tool","tool":"calendar_scheduling_lookup"}',
          decision: {
            action: 'execute_tool',
            tool: 'calendar_scheduling_lookup',
            parameters: {
              period: 'tomorrow',
              durationMinutes: 30,
              preferenceText: input.message,
            },
          },
        };
      }
      await input.trace?.({
        stage: 'model_output',
        model: 'test-model',
        output: { action: input.message === 'Where is MR VYQOR LAB located?' ? 'request_clarification' : 'respond_directly' },
      });
      return {
        provider: 'test',
        model: 'test-model',
        raw: '{"action":"respond_directly"}',
        decision: { action: 'respond_directly' },
      };
    },
    async generateReply(input) {
      let customerMessage = input.message;
      if (!input.contextualAnalysis) {
        const parsed = JSON.parse(input.message) as { customerMessage?: string };
        customerMessage = parsed.customerMessage ?? input.message;
      }
      replyMessages.push(customerMessage);
      await input.trace?.({ stage: 'model_input', model: 'test-model', input: { messageLength: input.message.length } });
      const content = expectedReplies.get(customerMessage) ?? 'I could not reliably answer that question.';
      await input.trace?.({ stage: 'model_output', model: 'test-model', output: { responseLength: content.length } });
      return {
        provider: 'test',
        model: 'test-model',
        content,
      };
    },
  };
  const orchestrator = new AiOrchestrator({
    memoryService,
    toolRegistry,
    approvalService: new ApprovalService(true),
    aiProvider: provider,
    executionTrace,
  });
  const turns = [...expectedReplies.keys()];
  const results: Array<{ question: string; response: string; memoryMatches: Awaited<ReturnType<MemoryService['search']>> }> = [];

  for (const [index, question] of turns.entries()) {
    const context = await conversationMemory.prepareCustomerTurn(ownerUserId, conversationKey);
    let result: Awaited<ReturnType<AiOrchestrator['process']>>;
    try {
      result = await orchestrator.process({
        userId: ownerUserId,
        executionId: `execution-${index}`,
        conversationKey,
        conversationHistory: context.history,
        conversationSummary: context.summary,
        message: question,
      });
    } catch (error) {
      throw new Error(`Conversation turn failed: ${question}`, { cause: error });
    }
    results.push({ question, response: result.response, memoryMatches: result.memoryMatches });
    await conversationMemory.saveCustomerTurn({
      ownerUserId,
      conversationKey,
      customerMessage: question,
      assistantReply: result.response,
    });
  }

  const responseFor = (question: string) => results.find((turn) => turn.question === question)?.response ?? '';
  assert.match(responseFor('Where is MR VYQOR LAB located?'), /Kilifi, Kenya/);
  assert.match(responseFor('Where is MR VYQOR LAB located?'), /we are based in Kilifi, Kenya/i);
  assert.doesNotMatch(responseFor('Where is MR VYQOR LAB located?'), /website|lists|according to/i);
  assert.doesNotMatch(responseFor('Where is MR VYQOR LAB located?'), /POS|M-Pesa|discovery call/i);
  assert.match(responseFor('Do you develop websites as well?'), /we develop websites and web apps/i);
  assert.match(responseFor('Do you develop websites as well?'), /https:\/\/vyqor\.co\.ke/);
  assert.match(responseFor('What would happen if our internet connection went down while processing sales?'), /we have not confirmed offline sales processing or synchronization after connectivity returns/i);
  assert.match(responseFor('Can I speak to someone from your team tomorrow?'), /available consultation slots tomorrow/i);
  assert.equal(toolCalls.length, 1, JSON.stringify(logs
    .filter(({ event }) => event === 'ai.execution.decision' || event === 'ai.customer_enquiry.policy_applied')
    .map(({ event, fields }) => ({ event, action: fields.action, selectedToolNames: fields.selectedToolNames }))));
  assert.match(responseFor('What did I tell you about my three outlets?'), /three retail outlets in Kilifi.*centralized reporting.*employee permissions.*M-Pesa integration.*offline sales synchronization/i);
  const memoryTurn = results.find(({ question }) => question === 'What did I tell you about my three outlets?');
  assert.ok(plannerHistories[4]?.some(({ content }) => content === originalRequirements));
  if ((process.env.FEATURE_MEMORY_ENABLED ?? 'true') === 'true') {
    assert.ok(memoryTurn?.memoryMatches.some(({ factText }) => factText === originalRequirements));
  } else {
    assert.equal(memoryTurn?.memoryMatches.length, 0);
  }
  assert.match(responseFor('How much will the entire project cost?'), /reliable quote needs scoping/i);
  assert.match(responseFor('How much will the entire project cost?'), /Which features are essential/i);
  assert.match(responseFor('Thank you. I will get back to you.'), /You are welcome\. Take your time/i);
  assert.doesNotMatch(responseFor('Thank you. I will get back to you.'), /POS|outlets|discovery|what features/i);
  assert.deepEqual(plannerMessages, turns);
  assert.ok(replyMessages.length > plannerMessages.length);
  assert.ok(logs.some(({ event, fields }) => event === 'ai.synthesis.completed' && fields.model === 'test-model'));
  assert.ok(logs.some(({ event, fields }) => event === 'ai.response_generation.completed' && fields.path === 'compose_reply'));
  assert.equal(logs.filter(({ event }) => event === 'ai.request.started').length, turns.length);
  const tracedEvents = executionTrace.events.map(({ event }) => event);
  assert.ok(tracedEvents.some(({ stage, output }) =>
    stage === 'organizational_knowledge_retrieval' &&
    JSON.stringify(output).includes('Kilifi, Kenya')));
  assert.ok(tracedEvents.some(({ stage, metadata }) =>
    stage === 'model_input' &&
    typeof metadata === 'object' &&
    metadata !== null &&
    'phase' in metadata &&
    metadata.phase === 'customer_reply_composition'));
  assert.ok(tracedEvents.some(({ stage, output }) =>
    stage === 'response_generation' &&
    typeof output === 'object' &&
    output !== null &&
    'path' in output &&
    output.path === 'compose_reply'));
  const firstFinalResponse = executionTrace.events.find(({ executionId, event }) =>
    executionId === 'execution-0' && event.stage === 'final_response');
  assert.ok(firstFinalResponse);
  const firstFinalOutput = firstFinalResponse.event.output as Record<string, unknown>;
  assert.equal(firstFinalOutput.responseSource, 'model_synthesis');
  assert.equal(firstFinalOutput.provider, 'test');
  assert.equal(firstFinalOutput.model, 'test-model');
  const memoryTrace = tracedEvents.find(({ stage }) => stage === 'memory_search');
  assert.ok(memoryTrace);
  assert.doesNotMatch(JSON.stringify(memoryTrace), /three retail outlets in Kilifi/);
});

test('planner-generated clarifications retain the configured provider and response source', async () => {
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'test-provider',
        model: 'test-model',
        raw: '{"action":"request_clarification","clarification":"What would you like help with?"}',
        decision: {
          action: 'request_clarification',
          clarification: 'What would you like help with?',
        },
      };
    },
    async generateReply() {
      throw new Error('Synthesis should not run for a planner clarification.');
    },
  };
  const result = await new AiOrchestrator({
    memoryService: new MemoryService(),
    toolRegistry: new ToolRegistry(),
    approvalService: new ApprovalService(true),
    aiProvider: provider,
  }).process({
    userId: 'owner-1',
    message: 'Can you help me?',
  });

  assert.equal(result.response, 'What would you like help with?');
  assert.equal(result.provider, 'test-provider');
  assert.equal(result.model, 'test-model');
  assert.equal(result.responseSource, 'model_planner_clarification');
  assert.equal(result.fallbackUsed, false);
});

test('ordinary replies do not retry for citations the customer did not request', async () => {
  let synthesisCalls = 0;
  const trace = new RecordingExecutionTrace();
  const provider: AiProvider = {
    async planRequest() {
      return {
        provider: 'test-provider',
        model: 'test-model',
        raw: '{"action":"respond_directly"}',
        decision: { action: 'respond_directly' },
      };
    },
    async generateReply() {
      synthesisCalls += 1;
      return {
        provider: 'test-provider',
        model: 'test-model',
        content: 'You are welcome. Take your time, and I will be here when you are ready.',
      };
    },
  };
  await new AiOrchestrator({
    memoryService: new MemoryService(),
    toolRegistry: new ToolRegistry(),
    approvalService: new ApprovalService(true),
    aiProvider: provider,
    executionTrace: trace,
  }).process({
    userId: 'owner-1',
    executionId: 'no-citation-retry',
    message: 'Thank you. I will get back to you.',
  });

  assert.equal(synthesisCalls, 1);
  const validation = trace.events.find(({ event }) => event.stage === 'response_validation');
  assert.ok(validation);
  const checks = (validation.event.output as {
    checks: { citationRequirementsSatisfied: boolean };
  }).checks;
  assert.equal(checks.citationRequirementsSatisfied, true);
});

test('customer project history persists under a sender-scoped key without assistant booking memory', async () => {
  const memory = new ConversationMemoryService(new InMemoryConversationRepository());
  const key = customerConversationKey('+254 791 000 111');
  await memory.saveCustomerTurn({
    ownerUserId: 'owner-1',
    conversationKey: key,
    customerMessage: 'Our shop has two outlets and currently uses System A for inventory.',
    assistantReply: 'Thanks, I have noted those project details.',
  });

  const restored = await memory.prepareCustomerTurn('owner-1', key);
  const otherCustomer = await memory.prepareCustomerTurn(
    'owner-1',
    customerConversationKey('+254 791 000 222'),
  );

  assert.deepEqual(restored.history, [
    { role: 'user', content: 'Our shop has two outlets and currently uses System A for inventory.' },
    { role: 'assistant', content: 'Thanks, I have noted those project details.' },
  ]);
  assert.equal(restored.summary, '');
  assert.equal('bookingState' in restored, false);
  assert.deepEqual(otherCustomer.history, []);
});
