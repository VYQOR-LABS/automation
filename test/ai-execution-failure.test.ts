import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiOrchestrator } from '../src/modules/ai/orchestrator.js';
import { AiProviderError, type AiProvider } from '../src/modules/ai/provider.js';
import type { ExecutionStageEvent } from '../src/modules/observability/execution-trace.service.js';
import { ExecutionTraceService } from '../src/modules/observability/execution-trace.service.js';
import { MemoryService } from '../src/modules/memory/memory.service.js';
import { ApprovalService } from '../src/modules/tools/approval.service.js';
import { ToolRegistry } from '../src/modules/tools/tool-registry.js';

class MemoryExecutionTrace extends ExecutionTraceService {
  readonly events: ExecutionStageEvent[] = [];
  readonly updates: Parameters<ExecutionTraceService['update']>[1][] = [];

  override async record(_executionId: string, event: ExecutionStageEvent) {
    this.events.push(event);
    return event;
  }

  override async update(
    _executionId: string,
    update: Parameters<ExecutionTraceService['update']>[1],
  ) {
    this.updates.push(update);
  }

  override async getLatestEvent() {
    const latest = this.events.at(-1);
    return latest
      ? { stage: latest.stage, status: latest.status }
      : undefined;
  }
}

test('records a failed planning execution with stage, provider code, message, and duration', async () => {
  const trace = new MemoryExecutionTrace();
  const provider: AiProvider = {
    async planRequest() {
      throw new AiProviderError('AI_PROVIDER_TIMEOUT');
    },
    async generateReply() {
      throw new Error('Synthesis must not run when planning fails.');
    },
  };
  const orchestrator = new AiOrchestrator({
    memoryService: new MemoryService(),
    toolRegistry: new ToolRegistry(),
    approvalService: new ApprovalService(true),
    aiProvider: provider,
    executionTrace: trace,
  });

  await assert.rejects(orchestrator.process({
    userId: 'user-1',
    message: 'Search my email for PayAssure.',
    executionId: 'execution-1',
    flowId: 'flow-1',
    executionTraceStarted: true,
  }), (error: unknown) =>
    error instanceof AiProviderError && error.code === 'AI_PROVIDER_TIMEOUT');

  const planningFailure = trace.events.find(({ stage, status }) =>
    stage === 'request_planning' && status === 'failed');
  assert.ok(planningFailure);
  assert.equal(planningFailure.status, 'failed');
  assert.equal(
    (planningFailure.output as { code: string }).code,
    'AI_PROVIDER_TIMEOUT',
  );
  assert.equal((planningFailure.output as { message: string }).message,
    'The AI provider could not complete the request.');

  const terminalFailure = trace.events.find(({ stage }) => stage === 'request');
  assert.ok(terminalFailure);
  assert.equal(terminalFailure.status, 'failed');
  assert.ok(typeof terminalFailure.durationMs === 'number');
  assert.deepEqual(terminalFailure.output, {
    failureStage: 'request_planning',
    code: 'AI_PROVIDER_TIMEOUT',
    message: 'The AI provider could not complete the request.',
  });
  assert.equal(trace.updates.at(-1)?.status, 'failed');
  assert.ok(typeof trace.updates.at(-1)?.durationMs === 'number');
  assert.equal(trace.events.some(({ stage }) => stage === 'final_response'), false);
});
