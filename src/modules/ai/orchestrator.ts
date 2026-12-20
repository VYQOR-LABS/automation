import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { IntelligenceService } from '../intelligence/intelligence.service.js';
import { createUserReference } from '../observability/execution-trace.service.js';
import { executePlannedTools } from './orchestrator/tool-execution.js';
import { generateSynthesis } from './orchestrator/response.js';
import {
  appendAiDisclosureFooter,
  CustomerReplyValidationError,
} from '../whatsapp/compose-reply.js';
import { planRequest } from './orchestrator/planning.js';
import type {
  OrchestratorDependencies,
  OrchestratorRequest,
  OrchestratorState,
  OrchestratorTimings,
} from './orchestrator/types.js';
import { elapsedMs } from './orchestrator/utils.js';
import {
  extractBusinessKnowledgeGapQuestion,
  retrieveBusinessKnowledge,
} from '../organization/business-knowledge.js';
import { isExplicitCalendarRequest } from '../organization/organizational-knowledge.js';
import {
  detectCustomerIntents,
  hasNonSchedulingCustomerIntent,
} from '../intelligence/intelligence.service.js';
import { isUrgentCustomerMessage } from './customer-response-rules.js';
import {
  resolveCalendarDateExpressions,
  resolveCustomerCalendarWindow,
} from '../google/calendar/time-range.js';
import { extractDurationMinutes } from './booking-fields.js';

export type { OrchestratorRequest } from './orchestrator/types.js';

function formatClockForPreference(time: string) {
  const [hour, minute] = time.split(':').map(Number);
  return `${hour! % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''}${hour! < 12 ? 'am' : 'pm'}`;
}

export class AiOrchestrator {
  private readonly intelligence = new IntelligenceService();

  constructor(private readonly deps: OrchestratorDependencies) {}

  async process(request: OrchestratorRequest) {
    const latestCustomerIntents = detectCustomerIntents(request.message);
    const hasCurrentSchedulingRequest = latestCustomerIntents.some((intent) =>
      intent === 'demo_or_meeting_request' || intent === 'availability_question');
    if (
      request.bookingState &&
      hasNonSchedulingCustomerIntent(latestCustomerIntents) &&
      !hasCurrentSchedulingRequest
    ) {
      request = { ...request, bookingState: undefined };
    }
    const flowId = request.flowId ?? randomUUID();
    const executionId = request.executionId ?? randomUUID();
    if (!request.executionTraceStarted) {
      await this.deps.executionTrace?.start({
        executionId,
        flowId,
        message: request.message,
        userId: request.userId,
      });
    }
    const executionStartedAt = process.hrtime.bigint();
    try {
      const result = await this.processTracked({ ...request, executionId, flowId });
      const response = typeof result === 'object' && result !== null
        ? result as {
            intent?: string;
            toolResult?: { tool?: string };
            toolResults?: Array<{ tool?: string }>;
            provider?: string;
            model?: string;
            response?: string;
            sentByAi?: boolean;
            workflowStatus?: string;
            timings?: { totalMs?: number };
            fallbackUsed?: boolean;
            responseSource?: string;
          }
        : {};
      await this.deps.executionTrace?.update(executionId, {
        status: response.workflowStatus === 'failed' ? 'failed' : 'completed',
        intent: response.intent,
        tools: response.toolResults?.flatMap((tool) => tool.tool ? [tool.tool] : []) ??
          (response.toolResult?.tool ? [response.toolResult.tool] : []),
        model: response.model,
        fallbackUsed: response.fallbackUsed === true,
        finalResponse: response.response,
        durationMs: response.timings?.totalMs,
      });
      await this.deps.executionTrace?.record(executionId, {
        stage: 'final_response',
        status: 'completed',
        output: {
          response: response.response,
          provider: response.provider,
          model: response.model,
          responseSource: response.responseSource,
          sentByAi: response.sentByAi === true,
        },
      });
      return result;
    } catch (error) {
      if (error instanceof CustomerReplyValidationError) {
        error.executionId = executionId;
      }
      const errorCode = error !== null && typeof error === 'object' &&
        'code' in error && typeof error.code === 'string'
        ? error.code
        : 'EXECUTION_FAILED';
      const errorMessage = error instanceof Error
        ? error.message
        : 'The execution failed with an unknown error.';
      const lastEvent = await this.deps.executionTrace?.getLatestEvent(executionId);
      const failureStage = lastEvent?.status === 'failed' && lastEvent.stage !== 'request'
        ? lastEvent.stage
        : lastEvent?.stage ?? 'request';
      const durationMs = elapsedMs(executionStartedAt);
      await this.deps.executionTrace?.update(executionId, {
        status: 'failed',
        durationMs,
      });
      await this.deps.executionTrace?.record(executionId, {
        stage: 'request',
        status: 'failed',
        error: error instanceof Error ? error.name : 'UnknownError',
        durationMs,
        output: {
          failureStage,
          code: errorCode,
          message: errorMessage,
        },
      });
      throw error;
    }
  }

  private async processTracked(request: OrchestratorRequest) {
    const flowId = request.flowId!;
    const executionId = request.executionId!;
    const flowStartedAt = process.hrtime.bigint();
    const wallStartedAt = new Date().toISOString();
    const timings: OrchestratorTimings = {
      memoryMs: 0,
      planningMs: 0,
      approvalMs: 0,
      toolMs: 0,
      synthesisMs: 0,
      deliveryMs: 0,
      totalMs: 0,
    };

    await this.deps.executionTrace?.record(executionId, {
      stage: 'provider_resolution',
      status: 'completed',
      output: {
        configuredProvider: config.aiProvider,
        configuredModel: config.aiProvider === 'ollama'
          ? config.ollamaModel
          : config.aiProvider === 'groq'
            ? config.groqAiModel
            : config.openAiModel,
        providerInstance: this.deps.aiProvider.constructor.name,
      },
    });
    logger.info({
      flowId,
      executionId,
      userId: request.userId,
      userRef: createUserReference(request.userId),
      messageLength: request.message.length,
      requestTimestamp: wallStartedAt,
      provider: this.deps.aiProvider.constructor.name,
    }, 'ai.request.started');

    const businessKnowledge = retrieveBusinessKnowledge(
      request.message,
      await this.deps.businessKnowledgeService?.getContent() ?? '',
      request.conversationHistory,
    );
    const companyFacts = await this.deps.companyFactsService?.getFacts() ?? {
      companyName: '',
      website: '',
      businessHours: '',
      timeZone: config.appTimeZone,
      contactRoutes: [],
    };
    if (
      isUrgentCustomerMessage(request.message) &&
      request.conversationKey &&
      request.executionId
    ) {
      await this.deps.urgentConversationService?.flag({
        executionId: request.executionId,
        conversationKey: request.conversationKey,
      });
      await this.deps.executionTrace?.record(request.executionId, {
        stage: 'urgency_assessment',
        status: 'completed',
        output: { urgent: true },
      });
    }
    if (businessKnowledge.knowledgeGapRequired) {
      const gapQuestion = extractBusinessKnowledgeGapQuestion(request.message);
      if (gapQuestion) await this.deps.businessKnowledgeService?.recordGap(gapQuestion);
    }
    await this.deps.executionTrace?.record(executionId, {
      stage: 'organizational_knowledge_retrieval',
      status: 'completed',
      input: { messageLength: request.message.length },
      output: {
        factCount: businessKnowledge.facts.length,
        isOrganizationalEnquiry: businessKnowledge.isOrganizationalEnquiry,
        isProjectEnquiry: businessKnowledge.isProjectEnquiry,
        knowledgeGapRequired: businessKnowledge.knowledgeGapRequired,
        facts: businessKnowledge.facts,
      },
    });

    let memoryMatches: OrchestratorState['memoryMatches'] = [];
    const memoryStartedAt = process.hrtime.bigint();
    try {
      memoryMatches = config.features.memoryEnabled
        ? await this.deps.memoryService.search(request.userId, request.message)
        : [];
      await this.deps.executionTrace?.record(executionId, {
        stage: 'memory_search',
        status: 'completed',
        durationMs: elapsedMs(memoryStartedAt),
        input: { requested: config.features.memoryEnabled },
        output: {
          matchCount: memoryMatches.length,
          matches: memoryMatches.map(({ id, memoryDomain, confidence, sourceType }) => ({
            id,
            memoryDomain,
            confidence,
            sourceType,
          })),
        },
      });
    } finally {
      timings.memoryMs = elapsedMs(memoryStartedAt);
      logger.info({ flowId, userId: request.userId, event: 'memory', durationMs: timings.memoryMs, memoryMatchCount: memoryMatches.length, contextIncluded: memoryMatches.length > 0 }, 'ai.memory.completed');
    }

    const toolList = this.deps.toolRegistry.list();
    const context = memoryMatches.map((match) => match.factText);
    const state: OrchestratorState = {
      request,
      flowId,
      wallStartedAt,
      flowStartedAt,
      timings,
      memoryMatches,
      memorySearchRequested: config.features.memoryEnabled &&
        this.intelligence.understand(request.message).intent === 'memory_search',
      toolList,
      context,
      organizationalKnowledge: businessKnowledge.facts,
      isProjectEnquiry: businessKnowledge.isProjectEnquiry,
      companyFacts,
    };
    const planning = await planRequest({
      aiProvider: this.deps.aiProvider,
      intelligence: this.intelligence,
      request,
      flowId,
      memoryMatches,
      memorySearchCompleted: config.features.memoryEnabled,
      toolList,
      resolveOwnerName: this.deps.resolveOwnerName,
      context,
      organizationalKnowledge: businessKnowledge.facts,
      flowStartedAt,
      timings,
      executionId,
      executionTrace: this.deps.executionTrace,
    });
    let planningDecision = planning.decision;
    let responseSource: typeof planning.source = planning.source;
    let fallbackReason = planning.fallbackReason;

    let plannedToolNames = planningDecision.tools?.map(({ name }) => name) ??
      (planningDecision.tool ? [planningDecision.tool] : []);
    const claimedSpecificSlot =
      /\b(?:held|booked|reserved|confirmed)\b.{0,80}\b(?:slot|time|meeting|appointment)\b/i.test(request.message) &&
      /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|\d{4}-\d{2}-\d{2})\b/i.test(request.message) &&
      /\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b|\b(?:[01]\d|2[0-3]):[0-5]\d\b|\bnoon\b|\bmidnight\b/i.test(request.message);
    if (claimedSpecificSlot && !plannedToolNames.includes('calendar_lookup')) {
      planningDecision = {
        action: 'execute_tool',
        tool: 'calendar_lookup',
        parameters: {},
        tools: [{ name: 'calendar_lookup', arguments: {}, priority: 1 }],
        confidence: planningDecision.confidence,
        reason: 'A specifically claimed meeting slot must be checked against the real calendar.',
      };
      plannedToolNames = ['calendar_lookup'];
      responseSource = 'policy';
      fallbackReason = 'claimed_meeting_slot_requires_calendar_lookup';
      await this.deps.executionTrace?.record(executionId, {
        stage: 'claimed_slot_calendar_policy',
        status: 'completed',
        output: { action: planningDecision.action, tool: 'calendar_lookup' },
      });
    } else if (claimedSpecificSlot && plannedToolNames.includes('calendar_scheduling_lookup') &&
      !plannedToolNames.includes('calendar_lookup')) {
      const tools = (planningDecision.tools ?? [])
        .filter(({ name }) => name !== 'calendar_scheduling_lookup');
      tools.push({ name: 'calendar_lookup', arguments: {}, priority: 1 });
      planningDecision = {
        action: tools.length > 1 ? 'execute_multiple_tools' : 'execute_tool',
        tools,
        ...(tools.length === 1 ? { tool: 'calendar_lookup', parameters: {} } : {}),
        confidence: planningDecision.confidence,
        reason: 'A specifically claimed meeting slot must be checked against the real calendar.',
      };
      plannedToolNames = tools.map(({ name }) => name);
      responseSource = 'policy';
      fallbackReason = 'claimed_meeting_slot_requires_calendar_lookup';
    }
    const dateResolution = resolveCalendarDateExpressions(
      request.message,
      config.appTimeZone,
    );
    const customerWindow = resolveCustomerCalendarWindow(request.message);
    const hasSchedulingLanguage =
      /\b(?:available|availability|free|meet|meeting|demo|appointment|book|schedule|come|visit|attend|join|slot|call|talk)\b/i
        .test(request.message);
    const pendingTimeProposal =
      /\b(?:at|around|about|by)\s+\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b|\b(?:[01]\d|2[0-3]):[0-5]\d\b/i
        .test(request.message) &&
      hasSchedulingLanguage;
    const hasRequestedSlot = hasSchedulingLanguage &&
      (dateResolution.dates.some(({ date }) => date !== null) ||
        dateResolution.times.length > 0) ||
      this.intelligence.understand(request.message).customerIntents
        .includes('availability_question') && hasSchedulingLanguage ||
      pendingTimeProposal;
    if (hasRequestedSlot) {
      const specificSlot = dateResolution.dates.some(({ date }) => date !== null) ||
        dateResolution.times.some(({ time }) => time !== null);
      const requiredCalendarTool = specificSlot && !customerWindow
        ? 'calendar_lookup'
        : 'calendar_scheduling_lookup';
      if (!toolList.some(({ name }) => name === requiredCalendarTool)) {
        logger.error({
          flowId,
          executionId,
          requiredCalendarTool,
          dateResolution,
        }, 'ai.calendar.required_lookup_not_registered');
        throw new Error(`Required ${requiredCalendarTool} tool is not registered.`);
      }
      const currentTools = planningDecision.tools ?? (
        planningDecision.tool
          ? [{
              name: planningDecision.tool,
              arguments: planningDecision.parameters ?? {},
              priority: 1,
            }]
          : []
      );
      const retainedTools = currentTools.filter(({ name }) =>
        name !== 'calendar_lookup' && name !== 'calendar_scheduling_lookup');
      const requiredTool = {
        name: requiredCalendarTool,
        arguments: requiredCalendarTool === 'calendar_scheduling_lookup'
          ? customerWindow
            ? {
                date: customerWindow.nairobiDate,
                timeZone: config.appTimeZone,
                ...(extractDurationMinutes(request.message)
                  ? { durationMinutes: extractDurationMinutes(request.message) }
                  : {}),
                preferenceText: `${new Intl.DateTimeFormat('en', {
                  weekday: 'long',
                  timeZone: 'UTC',
                }).format(new Date(`${customerWindow.nairobiDate}T12:00:00.000Z`))} between ${formatClockForPreference(customerWindow.nairobiStartTime)} and ${formatClockForPreference(customerWindow.nairobiEndTime)}`,
                customerTimeZone: customerWindow.timeZone,
                customerTimeZoneLabel: customerWindow.timeZoneLabel,
                customerDate: customerWindow.date,
                customerStartTime: customerWindow.startTime,
                customerEndTime: customerWindow.endTime,
                nairobiStartTime: customerWindow.nairobiStartTime,
                nairobiEndTime: customerWindow.nairobiEndTime,
              }
            : { preferenceText: request.message }
          : {},
        priority: 1,
      };
      const forcedTools = [requiredTool, ...retainedTools];
      planningDecision = {
        action: forcedTools.length > 1 ? 'execute_multiple_tools' : 'execute_tool',
        tools: forcedTools,
        ...(forcedTools.length === 1
          ? { tool: requiredCalendarTool, parameters: {} }
          : {}),
        confidence: planningDecision.confidence,
        reason: 'A requested meeting slot must be checked before writing the customer reply.',
      };
      plannedToolNames = forcedTools.map(({ name }) => name);
      responseSource = 'policy';
      fallbackReason = 'requested_slot_requires_calendar_lookup';
      await this.deps.executionTrace?.record(executionId, {
        stage: 'requested_slot_calendar_policy',
        status: 'completed',
        input: { requestedSlot: true, dateResolution },
        output: { requiredCalendarTool, plannedToolNames },
      });
    }
    const selectedUnrequestedCalendarLookup = plannedToolNames.some((name) =>
      ['calendar_lookup', 'calendar_scheduling_lookup'].includes(name));
    const explicitlyOrganizationalMultiPartRequest = /\b(?:POS|point of sale|project|development process|cost|pricing|timeline|support|maintenance|phased|phases|reseller|channel partner|partnership|distributor|commission|exclusiv\w*|affiliate|api|agreement)\b/i.test(request.message);
    const organizationalEnquiryNeedsAnAnswer = businessKnowledge.isOrganizationalEnquiry &&
      !this.intelligence.understand(request.message).projectStatusRequest &&
      (!isExplicitCalendarRequest(request.message) || explicitlyOrganizationalMultiPartRequest);
    if (
      organizationalEnquiryNeedsAnAnswer &&
      (planningDecision.action === 'request_clarification' ||
        selectedUnrequestedCalendarLookup && !claimedSpecificSlot && !hasRequestedSlot)
    ) {
      const previousAction = planningDecision.action;
      planningDecision = {
        action: 'respond_directly',
        confidence: planningDecision.confidence,
        reason: 'Answer the latest organizational question from supplied knowledge before asking for clarification or using an unrequested lookup.',
      };
      responseSource = 'policy';
      fallbackReason = 'organizational_enquiry_must_be_answered_from_verified_knowledge';
      logger.info({
        flowId,
        executionId,
        userId: request.userId,
        previousAction,
        selectedUnrequestedCalendarLookup,
      }, 'ai.customer_enquiry.policy_applied');
      await this.deps.executionTrace?.record(executionId, {
        stage: 'customer_enquiry_policy',
        status: 'completed',
        input: { previousAction, plannedToolNames },
        output: {
          action: planningDecision.action,
          reason: planningDecision.reason,
        },
      });
    }

    const plannedTools = planningDecision.tools ?? (
      planningDecision.tool
        ? [{
            name: planningDecision.tool,
            arguments: planningDecision.parameters ?? {},
            priority: 1,
          }]
        : []
    );
    logger.info({
      flowId,
      executionId,
      userId: request.userId,
      action: planningDecision.action,
      confidence: planningDecision.confidence ?? null,
      selectedToolCount: plannedTools.length,
      selectedToolNames: plannedTools.map(({ name }) => name),
    }, 'ai.execution.decision');

    if (planningDecision.action === 'request_clarification') {
      logger.info({
        flowId,
        executionId,
        userId: request.userId,
        intent: this.intelligence.understand(request.message).intent,
        selectedToolNames: plannedTools.map(({ name }) => name),
        clarificationRequested: true,
        finalResponseCategory: 'clarification',
        responseSource,
        provider: planning.provider,
        model: planning.model,
        fallbackUsed: false,
        ...(fallbackReason ? { plannerFallbackReason: fallbackReason } : {}),
      }, 'ai.planning.clarification_requested');
      const clarification = planningDecision.clarification?.trim();
      if (!clarification) {
        throw new Error('Planner clarification was empty.');
      }
      timings.planningMs = 0;
      timings.totalMs = 0;
      return {
        intent: 'clarification',
        response: appendAiDisclosureFooter(clarification),
        provider: planning.provider,
        model: planning.model,
        responseSource: 'model_planner_clarification',
        fallbackUsed: false,
        workflowStatus: 'completed',
        toolResults: [],
        timings,
      };
    }

    if (planningDecision.action === 'respond_directly') {
      return generateSynthesis(this.deps, state);
    }

    if (
      planningDecision.action !== 'execute_tool' &&
      planningDecision.action !== 'execute_multiple_tools' &&
      planningDecision.action !== 'require_approval'
    ) {
      logger.info({
        flowId,
        executionId,
        userId: request.userId,
        intent: this.intelligence.understand(request.message).intent,
        selectedToolNames: [],
        clarificationRequested: true,
        finalResponseCategory: 'clarification',
      }, 'ai.planning.clarification_requested');
      return generateSynthesis(this.deps, state);
    }

    const selectedTools = [...plannedTools]
      .sort((left, right) => (left.priority ?? Number.MAX_SAFE_INTEGER) - (right.priority ?? Number.MAX_SAFE_INTEGER));
    const planShapeValidationStartedAt = process.hrtime.bigint();
    if (
      selectedTools.length === 0 ||
      (planningDecision.action === 'execute_multiple_tools' && selectedTools.length < 2)
    ) {
      const code = selectedTools.length === 0 ? 'EMPTY_TOOL_PLAN' : 'INSUFFICIENT_TOOL_COUNT';
      const reason = selectedTools.length === 0 ? 'empty_tool_plan' : 'insufficient_tool_count';
      const failedRule = selectedTools.length === 0 ? 'non_empty_plan' : 'multiple_tool_count';
      const explanation = selectedTools.length === 0
        ? 'The planner selected tool execution but did not provide any tools.'
        : 'A multi-tool action must select at least two tools.';
      logger.error({
        flowId,
        userId: request.userId,
        validationReason: reason,
        validationCode: code,
        failedRule,
        explanation,
        selectedToolCount: selectedTools.length,
      }, 'ai.tool.plan_validation.failed');
      await this.deps.executionTrace?.record(executionId, {
        stage: 'tool_plan_validation',
        status: 'failed',
        durationMs: elapsedMs(planShapeValidationStartedAt),
        input: { action: planningDecision.action, rejectedPlan: selectedTools },
        output: {
          status: 'rejected',
          code,
          failedRule,
          explanation,
          rejectedPlan: selectedTools,
        },
      });
      return generateSynthesis(this.deps, state);
    }

    const execution = await executePlannedTools({
      request,
      flowId,
      timings,
      toolList,
      toolRegistry: this.deps.toolRegistry,
      approvalService: this.deps.approvalService,
      selectedTools,
      executionId,
      resolveUserTimeZone: this.deps.resolveUserTimeZone,
      executionTrace: this.deps.executionTrace,
    });
    if (!execution.valid) {
      if (hasRequestedSlot) {
        logger.error({
          flowId,
          executionId,
          reason: execution.reason,
        }, 'ai.calendar.requested_slot_lookup_missing');
        throw new Error('The requested meeting slot could not be checked before writing a reply.');
      }
      return generateSynthesis(this.deps, state);
    }

    const { providerToolResults, rawToolResults, pendingApproval } = execution;
    if (
      hasRequestedSlot &&
      !providerToolResults.some(({ tool }) =>
        tool === 'calendar_lookup' || tool === 'calendar_scheduling_lookup')
    ) {
      logger.error({
        flowId,
        executionId,
        plannedToolNames,
        returnedToolNames: providerToolResults.map(({ tool }) => tool),
      }, 'ai.calendar.requested_slot_lookup_missing');
      throw new Error('The requested meeting slot could not be checked before writing a reply.');
    }
    if (pendingApproval && selectedTools.length === 1) {
      return generateSynthesis(this.deps, state, {
        toolResults: providerToolResults,
        rawToolResults,
      });
    }

    const primary = providerToolResults[0];
    const rawPrimary = rawToolResults[0] ?? null;
    return generateSynthesis(this.deps, state, {
      toolResult: primary,
      rawToolResult: rawPrimary,
      toolResults: providerToolResults,
      rawToolResults,
      executionId,
      executionTrace: this.deps.executionTrace,
    });
  }
}
