import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFlowComplete } from '../src/config.js';
import { ActionGateway } from '../src/modules/actions/action-gateway.js';
import type { SimulatedActionRecord } from '../src/modules/actions/action-gateway.js';

test('FLOW_COMPLETE defaults to false and rejects invalid values', () => {
  assert.equal(loadFlowComplete({}), false);
  assert.equal(loadFlowComplete({ FLOW_COMPLETE: 'invalid' }), false);
  assert.equal(loadFlowComplete({ FLOW_COMPLETE: 'false' }), false);
  assert.equal(loadFlowComplete({ FLOW_COMPLETE: 'true' }), true);
  assert.equal(loadFlowComplete({ FLOW_COMPLETE: ' TRUE ' }), true);
});

test('test mode persists a simulated calendar event and never calls Google', async () => {
  const saved: SimulatedActionRecord[] = [];
  let liveActionCalled = false;
  const gateway = new ActionGateway(false, {
    async record(action) {
      saved.push(action);
    },
  });
  const event = {
    summary: 'Test meeting',
    description: 'Project discussion',
    start: { dateTime: '2026-12-10T10:00:00+03:00', timeZone: 'Africa/Nairobi' },
    end: { dateTime: '2026-12-10T10:30:00+03:00', timeZone: 'Africa/Nairobi' },
    attendees: [{ email: 'customer@example.com' }],
    conferenceData: {
      createRequest: {
        requestId: 'conference-request',
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    },
  };

  const action = await gateway.createCalendarEvent(event, async () => {
    liveActionCalled = true;
    return event;
  }, 'conversation-1');

  assert.equal(action.mode, 'test');
  assert.equal(liveActionCalled, false);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.actionType, 'calendar.create');
  assert.equal(saved[0]?.conversationKey, 'conversation-1');
  assert.deepEqual(saved[0]?.payload, event);

  const simulatedEvent = action.result;
  assert.match(simulatedEvent.id ?? '', /^test-/);
  assert.match(simulatedEvent.hangoutLink ?? '', /^https:\/\/meet\.google\.test\//);
  assert.equal(
    simulatedEvent.conferenceData?.entryPoints?.[0]?.label,
    'TEST MODE ONLY - not a real meeting',
  );
  assert.equal(simulatedEvent.summary, event.summary);
  assert.deepEqual(simulatedEvent.attendees, event.attendees);
});

test('test mode records WhatsApp booking replies without sending them', async () => {
  const saved: SimulatedActionRecord[] = [];
  let sent = false;
  const gateway = new ActionGateway(false, {
    async record(action) {
      saved.push(action);
    },
  });

  const result = await gateway.sendBookingWhatsAppMessage({
    to: '+254700000000',
    text: 'A simulated booking confirmation.',
    conversationKey: 'conversation-2',
  }, async () => {
    sent = true;
    return { accepted: true };
  });

  assert.equal(result.mode, 'test');
  assert.equal(sent, false);
  assert.equal(saved[0]?.actionType, 'whatsapp.send');
  assert.equal(saved[0]?.payload.text, 'A simulated booking confirmation.');
  assert.deepEqual(result.result, {
    simulated: true,
    actionId: result.actionId,
    status: 'not_sent',
  });
});

test('test mode also holds model-written assistant replies from WhatsApp', async () => {
  const saved: SimulatedActionRecord[] = [];
  let sent = false;
  const gateway = new ActionGateway(false, {
    async record(action) {
      saved.push(action);
    },
  });

  const result = await gateway.sendWhatsAppMessage({
    to: '+254700000000',
    text: 'A naturally composed assistant response.',
    conversationKey: 'conversation-3',
    purpose: 'assistant_reply',
  }, async () => {
    sent = true;
    return { accepted: true };
  });

  assert.equal(result.mode, 'test');
  assert.equal(sent, false);
  assert.equal(saved[0]?.actionType, 'whatsapp.send');
  assert.equal(saved[0]?.conversationKey, 'conversation-3');
  assert.equal(saved[0]?.payload.purpose, 'assistant_reply');
});

test('live mode executes the action without storing a simulation', async () => {
  let saved = false;
  let liveActionCalled = false;
  const gateway = new ActionGateway(true, {
    async record() {
      saved = true;
    },
  });

  const result = await gateway.perform({
    actionType: 'calendar.delete',
    payload: { eventId: 'event-1' },
    executeLive: async () => {
      liveActionCalled = true;
      return { deleted: true };
    },
    simulate: () => ({ deleted: false }),
  });

  assert.deepEqual(result, { mode: 'live', result: { deleted: true } });
  assert.equal(liveActionCalled, true);
  assert.equal(saved, false);
});
