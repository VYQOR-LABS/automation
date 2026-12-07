import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { IntelligenceService } from '../intelligence/intelligence.service.js';
import { createUserReference } from '../observability/execution-trace.service.js';
import { executePlannedTools } from './orchestrator/tool-execution.js';
import { finishDirect, generateSynthesis } from './orchestrator/response.js';
import { planRequest } from './orchestrator/planning.js';
import type {
  OrchestratorDependencies,
  OrchestratorRequest,
  OrchestratorState,
  OrchestratorTimings,
} from './orchestrator/types.js';
import { elapsedMs } from './orchestrator/utils.js';

export type { OrchestratorRequest } from './orchestrator/types.js';

export class AiOrchestrator {
  private readonly intelligence = new IntelligenceService();

  constructor(private readonly deps: OrchestratorDependencies) {}

  async process(request: OrchestratorRequest) {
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
          sentByAi: response.sentByAi === true,
        },
      });
      return result;
    } catch (error) {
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
        output: { matchCount: memoryMatches.length, matches: memoryMatches },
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
    };
    const planningDecision = await planRequest({
      aiProvider: this.deps.aiProvider,
      intelligence: this.intelligence,
      request,
      flowId,
      memoryMatches,
      memorySearchCompleted: config.features.memoryEnabled,
      toolList,
      resolveOwnerName: this.deps.resolveOwnerName,
      context,
      flowStartedAt,
      timings,
      executionId,
      executionTrace: this.deps.executionTrace,
    });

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
      }, 'ai.response_generation.completed');
      return finishDirect(
        state,
        planningDecision.clarification ?? 'Could you provide more details?',
        'approval-service',
        'risk-policy',
      );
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
      }, 'ai.response_generation.completed');
      return finishDirect(
        state,
        'I could not determine which information source you meant. Should I check your email or your calendar?',
        'planner',
        'clarification',
      );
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
      return finishDirect(
        state,
        'I could not safely validate the requested lookup plan. Please rephrase your request.',
        'planner',
        'validation',
        {
          validationStatus: 'invalid',
          error: { code: 'INVALID_ARGUMENTS', message: 'The calendar request arguments could not be validated.' },
        },
      );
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
      return finishDirect(
        state,
        execution.reason === 'dependencies'
          ? 'I could not safely validate the requested lookup dependencies.'
          : 'I could not safely validate the requested lookup plan. Please rephrase your request.',
        'planner',
        'validation',
        {
          validationStatus: 'invalid',
          error: { code: 'INVALID_ARGUMENTS', message: 'The calendar request arguments could not be validated.' },
        },
      );
    }

    const { providerToolResults, rawToolResults, pendingApproval } = execution;
    if (pendingApproval && selectedTools.length === 1) {
      return finishDirect(
        state,
        pendingApproval,
        'approval-service',
        'risk-policy',
        rawToolResults[0],
      );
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
