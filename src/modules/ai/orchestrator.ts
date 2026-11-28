import { randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { IntelligenceService } from '../intelligence/intelligence.service.js';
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
      });
    }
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
            timings?: { totalMs?: number };
          }
        : {};
      await this.deps.executionTrace?.update(executionId, {
        status: 'completed',
        intent: response.intent,
        tools: [
          ...(response.toolResult?.tool ? [response.toolResult.tool] : []),
          ...(response.toolResults?.flatMap((tool) => tool.tool ? [tool.tool] : []) ?? []),
        ],
        model: response.model,
        fallbackUsed: response.provider !== 'ollama' && response.provider !== 'openai',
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
        },
      });
      return result;
    } catch (error) {
      await this.deps.executionTrace?.update(executionId, { status: 'failed' });
      await this.deps.executionTrace?.record(executionId, {
        stage: 'request',
        status: 'failed',
        error: error instanceof Error ? error.name : 'UnknownError',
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

    logger.info({ flowId, userId: request.userId, messageLength: request.message.length, requestTimestamp: wallStartedAt, provider: this.deps.aiProvider.constructor.name }, 'ai.request.started');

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
      toolList,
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
      userId: request.userId,
      action: planningDecision.action,
      confidence: planningDecision.confidence ?? null,
      selectedToolCount: plannedTools.length,
      selectedToolNames: plannedTools.map(({ name }) => name),
    }, 'ai.execution.decision');

    if (planningDecision.action === 'request_clarification') {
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
      return finishDirect(
        state,
        'I could not determine which information source you meant. Should I check your email or your calendar?',
        'planner',
        'clarification',
      );
    }

    const selectedTools = [...plannedTools]
      .sort((left, right) => (left.priority ?? Number.MAX_SAFE_INTEGER) - (right.priority ?? Number.MAX_SAFE_INTEGER));
    if (
      selectedTools.length === 0 ||
      (planningDecision.action === 'execute_multiple_tools' && selectedTools.length < 2)
    ) {
      logger.error({
        flowId,
        userId: request.userId,
        validationReason: selectedTools.length === 0 ? 'empty_tool_plan' : 'insufficient_tool_count',
        selectedToolCount: selectedTools.length,
      }, 'ai.tool.plan_validation.failed');
      return finishDirect(
        state,
        'I could not safely validate the requested lookup plan. Please rephrase your request.',
        'planner',
        'validation',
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
