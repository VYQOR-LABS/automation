import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeFlowStageLog } from '../src/lib/terminal-log-filter.js';

test('keeps flow stage summaries and omits message content', () => {
  assert.deepEqual(
    summarizeFlowStageLog('ai.planning.completed', {
      flowId: 'flow-123',
      provider: 'groq',
      model: 'test-model',
      durationMs: 42,
      parsedDecision: 'execute_tool',
      selectedTools: [{ name: 'calendar_lookup', arguments: { date: 'private value' } }],
      plannerResponse: 'private prompt contents',
      userId: 'private-user-id',
    }),
    {
      fields: {
        stage: 'planning',
        status: 'success',
        flowId: 'flow-123',
        provider: 'groq',
        model: 'test-model',
        durationMs: 42,
        action: 'execute_tool',
        selectedTools: ['calendar_lookup'],
      },
      message: 'planning succeeded: execute_tool',
    },
  );
});

test('logs recognized intents without logging the customer message', () => {
  assert.deepEqual(
    summarizeFlowStageLog('ai.intelligence.completed', {
      flowId: 'flow-456',
      intent: 'calendar_availability',
      customerIntent: 'availability_booking',
      customerIntents: ['availability_question', 'demo_or_meeting_request'],
      message: 'private customer message',
    }),
    {
      fields: {
        stage: 'understanding',
        status: 'success',
        flowId: 'flow-456',
        intent: 'calendar_availability',
        customerIntent: 'availability_booking',
        customerIntents: ['availability_question', 'demo_or_meeting_request'],
      },
      message: 'understanding succeeded: calendar_availability',
    },
  );
});

test('shows the configured booking action mode', () => {
  assert.deepEqual(
    summarizeFlowStageLog('flow_complete.state', {
      flowComplete: false,
      mode: 'TEST MODE',
    }),
    {
      fields: {
        stage: 'booking_mode',
        status: 'success',
        flowComplete: false,
        mode: 'TEST MODE',
      },
      message: 'booking_mode succeeded',
    },
  );
});

test('suppresses routine logs and keeps compact planner fallback stages', () => {
  assert.equal(
    summarizeFlowStageLog('ai.model.input', { prompt: 'private prompt contents' }),
    undefined,
  );
  assert.equal(summarizeFlowStageLog('ai.planning.started', {}), undefined);
  assert.equal(summarizeFlowStageLog('Background workers started', {}), undefined);
  assert.deepEqual(
    summarizeFlowStageLog('ai.planning.fallback', {
      reason: 'invalid_planner_response',
      action: 'respond_directly',
      explanation: 'Do not print this detailed explanation.',
    }),
    {
      fields: {
        stage: 'planning',
        status: 'fallback',
        reason: 'invalid_planner_response',
        action: 'respond_directly',
      },
      message: 'planning fallback: respond_directly',
    },
  );
});
