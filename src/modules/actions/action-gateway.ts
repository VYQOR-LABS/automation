import { randomUUID } from 'node:crypto';
import type { calendar_v3 } from 'googleapis';
import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';

export type GatewayActionType =
  | 'calendar.create'
  | 'calendar.update'
  | 'calendar.delete'
  | 'gmail.send'
  | 'whatsapp.send'
  | 'reminder.schedule';

export type SimulatedActionRecord = {
  id: string;
  actionType: GatewayActionType;
  resourceId?: string;
  conversationKey?: string;
  payload: Record<string, unknown>;
  simulatedResult: Record<string, unknown>;
};

export interface SimulatedActionStore {
  record(action: SimulatedActionRecord): Promise<void>;
}

export type GatewayActionResult<T> =
  | { mode: 'live'; result: T }
  | { mode: 'test'; actionId: string; result: T };

export class ActionGateway {
  constructor(
    private readonly flowComplete = config.flowComplete,
    private readonly simulatedActionStore?: SimulatedActionStore,
  ) {
    logger.info({
      flowComplete: this.flowComplete,
      mode: this.flowComplete ? 'LIVE' : 'TEST MODE',
    }, 'flow_complete.state');
  }

  async perform<T>(input: {
    actionType: GatewayActionType;
    payload: Record<string, unknown>;
    resourceId?: string;
    conversationKey?: string;
    executeLive: () => Promise<T>;
    simulate: (actionId: string) => T;
  }): Promise<GatewayActionResult<T>> {
    const flowComplete = this.flowComplete;
    if (flowComplete) {
      return { mode: 'live', result: await input.executeLive() };
    }

    if (!this.simulatedActionStore) {
      throw new Error('Simulated action storage is not configured.');
    }
    const actionId = randomUUID();
    const result = input.simulate(actionId);
    await this.simulatedActionStore.record({
      id: actionId,
      actionType: input.actionType,
      ...(input.resourceId ? { resourceId: input.resourceId } : {}),
      ...(input.conversationKey ? { conversationKey: input.conversationKey } : {}),
      payload: input.payload,
      simulatedResult: toJsonRecord(result),
    });
    logger.info({
      actionId,
      actionType: input.actionType,
      resourceId: input.resourceId,
      conversationKey: input.conversationKey,
    }, 'action_gateway.simulated');
    return { mode: 'test', actionId, result };
  }

  createCalendarEvent(
    event: calendar_v3.Schema$Event,
    executeLive: () => Promise<calendar_v3.Schema$Event>,
    conversationKey?: string,
  ) {
    return this.perform({
      actionType: 'calendar.create',
      payload: eventToJsonRecord(event),
      ...(event.id ? { resourceId: event.id } : {}),
      ...(conversationKey ? { conversationKey } : {}),
      executeLive,
      simulate: (actionId) => createSimulatedCalendarEvent(event, actionId),
    });
  }

  sendBookingWhatsAppMessage(input: {
    to: string;
    text: string;
    conversationKey: string;
  }, executeLive: () => Promise<unknown>) {
    return this.sendWhatsAppMessage({
      ...input,
      purpose: 'booking_conversation_reply',
    }, executeLive);
  }

  sendWhatsAppMessage(input: {
    to: string;
    text: string;
    conversationKey?: string;
    purpose: 'booking_conversation_reply' | 'assistant_reply';
  }, executeLive: () => Promise<unknown>) {
    return this.perform({
      actionType: 'whatsapp.send',
      resourceId: input.to,
      ...(input.conversationKey ? { conversationKey: input.conversationKey } : {}),
      payload: {
        to: input.to,
        text: input.text,
        purpose: input.purpose,
      },
      executeLive,
      simulate: (actionId) => ({
        simulated: true,
        actionId,
        status: 'not_sent',
      }),
    });
  }
}

export function createSimulatedCalendarEvent(
  event: calendar_v3.Schema$Event,
  actionId: string,
): calendar_v3.Schema$Event {
  const simulatedEvent = structuredClone(event);
  simulatedEvent.id = `test-${actionId}`;
  if (simulatedEvent.conferenceData?.createRequest) {
    const meetingCode = actionId.replaceAll('-', '').slice(0, 12);
    const meetLink = `https://meet.google.test/${meetingCode}`;
    simulatedEvent.hangoutLink = meetLink;
    simulatedEvent.conferenceData.conferenceId = `TEST-${meetingCode}`;
    simulatedEvent.conferenceData.entryPoints = [{
      entryPointType: 'video',
      uri: meetLink,
      label: 'TEST MODE ONLY - not a real meeting',
    }];
  }
  return simulatedEvent;
}

function eventToJsonRecord(event: calendar_v3.Schema$Event) {
  return JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
}

function toJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { value: value ?? null };
  }
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}
