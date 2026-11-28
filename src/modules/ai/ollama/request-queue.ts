import { logger } from '../../../lib/logger.js';
import type { AiProviderSettings } from '../provider.js';

type ScheduledRequest<T> = {
  kind: 'planning' | 'synthesis';
  flowId?: string;
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  queuedAt: number;
};

export class OllamaRequestQueue {
  private readonly requestQueue: Array<ScheduledRequest<unknown>> = [];
  private activeRequests = 0;

  constructor(private readonly settings: AiProviderSettings) {}

  schedule<T>(kind: 'planning' | 'synthesis', flowId: string | undefined, task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const scheduled: ScheduledRequest<T> = { kind, flowId, task, resolve, reject, queuedAt: Date.now() };
      this.requestQueue.push(scheduled as ScheduledRequest<unknown>);
      this.drainQueue();
    });
  }

  private drainQueue() {
    const maxConcurrent = this.settings.ollamaMaxConcurrent ?? 1;
    while (this.activeRequests < maxConcurrent && this.requestQueue.length > 0) {
      const scheduled = this.requestQueue.shift();
      if (!scheduled) break;
      this.activeRequests += 1;
      const startedAt = Date.now();
      const queueWaitMs = startedAt - scheduled.queuedAt;
      logger.info({ flowId: scheduled.flowId, provider: 'ollama', model: this.settings.ollamaModel, stage: scheduled.kind, queueWaitMs, activeRequests: this.activeRequests }, 'Ollama request queue started');
      Promise.resolve().then(scheduled.task).then(scheduled.resolve, scheduled.reject).finally(() => {
        this.activeRequests -= 1;
        this.drainQueue();
      });
    }
  }
}
