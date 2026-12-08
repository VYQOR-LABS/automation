import { db } from '../../db/client.js';
import { simulatedActions } from '../../db/schema.js';
import type {
  SimulatedActionRecord,
  SimulatedActionStore,
} from './action-gateway.js';

export class PostgresSimulatedActionStore implements SimulatedActionStore {
  async record(action: SimulatedActionRecord) {
    await db.insert(simulatedActions).values({
      id: action.id,
      actionType: action.actionType,
      resourceId: action.resourceId ?? null,
      conversationKey: action.conversationKey ?? null,
      payload: action.payload,
      simulatedResult: action.simulatedResult,
    });
  }
}
