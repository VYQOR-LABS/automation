import { config } from '../../../config.js';
import { logger } from '../../../lib/logger.js';
import type { AiProvider, AiProviderInput, AiProviderResponse } from './types.js';
import { PlanningJsonError, PlanningSchemaError } from './planning-parser.js';

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
const NETWORK_ERROR_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export type ModelCallStage = 'planning' | 'synthesis' | 'customer_reply';

export type ModelCallEvent = {
  stage: ModelCallStage;
  status: 'started' | 'retrying' | 'completed' | 'failed';
  attempt: number;
  retries: number;
  provider?: string;
  model?: string;
  host?: string;
  fallback?: boolean;
  durationMs?: number;
  error?: {
    name: string;
    code?: string;
    networkCode?: string;
    statusCode?: number;
    message: string;
  };
};

export class ModelCallError extends Error {
  readonly code: 'MODEL_UNAVAILABLE' | 'MODEL_CALL_FAILED';

  constructor(
    readonly stage: ModelCallStage,
    readonly attempts: number,
    readonly retries: number,
    readonly retryable: boolean,
    cause: unknown,
  ) {
    const category = describeModelError(cause);
    const code = retryable ? 'MODEL_UNAVAILABLE' : 'MODEL_CALL_FAILED';
    super(
      retryable
        ? `Model unavailable during ${stage}: ${category} after ${retries} retries.`
        : `Model call failed during ${stage}: ${category}.`,
      { cause },
    );
    this.name = 'ModelCallError';
    this.code = code;
  }
}

function getProperty<T>(error: unknown, key: string): T | undefined {
  return typeof error === 'object' && error !== null && key in error
    ? (error as Record<string, unknown>)[key] as T
    : undefined;
}

export function isRetryableModelError(error: unknown) {
  if (error instanceof PlanningJsonError || error instanceof PlanningSchemaError) return false;
  const status = getProperty<number>(error, 'status') ??
    getProperty<number>(error, 'statusCode');
  if (status !== undefined) return status === 429 || status >= 500 && status <= 599;

  const code = getProperty<string>(error, 'code')?.toUpperCase();
  if (code === 'AI_PROVIDER_TIMEOUT' || code === 'AI_PROVIDER_CONNECTION_ERROR') return true;
  if (code && NETWORK_ERROR_CODES.has(code)) return true;
  const name = error instanceof Error ? error.name : getProperty<string>(error, 'name');
  return Boolean(
    name && /APIConnection(?:Timeout)?Error|TimeoutError|AbortError/i.test(name),
  );
}

function describeModelError(error: unknown) {
  const status = getProperty<number>(error, 'status') ??
    getProperty<number>(error, 'statusCode');
  const code = getProperty<string>(error, 'code');
  const name = error instanceof Error ? error.name : getProperty<string>(error, 'name');
  if (status === 429) return 'rate limit';
  if (status !== undefined && status >= 500) return `provider server error (${status})`;
  if (code === 'AI_PROVIDER_TIMEOUT' || name && /timeout|abort/i.test(name)) return 'timeout';
  if (
    code === 'AI_PROVIDER_CONNECTION_ERROR' ||
    (code && NETWORK_ERROR_CODES.has(code.toUpperCase())) ||
    name && /APIConnectionError/i.test(name)
  ) return 'connection error';
  return error instanceof Error ? error.message : String(error);
}

function safeErrorEvent(error: unknown): NonNullable<ModelCallEvent['error']> {
  const statusCode = getProperty<number>(error, 'status') ??
    getProperty<number>(error, 'statusCode');
  const code = getProperty<string>(error, 'code');
  const causeCode = getProperty<string>(getProperty<unknown>(error, 'cause'), 'code');
  const name = error instanceof Error ? error.name : getProperty<string>(error, 'name');
  const message = describeModelError(error).replace(/(?:sk-|gsk_)[A-Za-z0-9_-]+/g, '[REDACTED]');
  return {
    name: name ?? 'UnknownError',
    ...(code ? { code } : {}),
    ...(causeCode ? { networkCode: causeCode } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    message: message.slice(0, 300),
  };
}

export function getConfiguredModelHost() {
  if (config.aiProvider === 'ollama') {
    try {
      return new URL(config.ollamaBaseUrl).host;
    } catch {
      return 'unknown';
    }
  }
  return config.aiProvider === 'groq' ? 'api.groq.com' : 'api.openai.com';
}

export async function callModelWithRetry<T>(
  operation: () => Promise<T>,
  options: {
    stage: ModelCallStage;
    fallback?: {
      operation: () => Promise<T>;
      provider: string;
      model: string;
      host: string;
    };
    onEvent?: (event: ModelCallEvent) => Promise<void> | void;
    sleep?: (milliseconds: number) => Promise<void>;
    random?: () => number;
    now?: () => number;
  },
): Promise<T> {
  const sleep = options.sleep ?? ((milliseconds) =>
    new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const now = options.now ?? Date.now;
  let lastError: unknown;

  for (let attempt = 1; attempt <= RETRY_DELAYS_MS.length + 1; attempt += 1) {
    const startedAt = now();
    await options.onEvent?.({
      stage: options.stage,
      status: 'started',
      attempt,
      retries: attempt - 1,
    });
    try {
      const result = await operation();
      await options.onEvent?.({
        stage: options.stage,
        status: 'completed',
        attempt,
        retries: attempt - 1,
        durationMs: now() - startedAt,
      });
      return result;
    } catch (error) {
      lastError = error;
      const retryable = isRetryableModelError(error);
      const hasRetry = retryable && attempt <= RETRY_DELAYS_MS.length;
      logger[hasRetry ? 'warn' : 'error']({
        stage: options.stage,
        attempt,
        retries: attempt - 1,
        host: getConfiguredModelHost(),
        durationMs: now() - startedAt,
        ...safeErrorEvent(error),
      }, hasRetry ? 'ai.model_call.retrying' : 'ai.model_call.failed');
      await options.onEvent?.({
        stage: options.stage,
        status: hasRetry ? 'retrying' : 'failed',
        attempt,
        retries: attempt - 1,
        durationMs: now() - startedAt,
        error: safeErrorEvent(error),
      });
      if (!hasRetry) {
        if (options.fallback) {
          const fallbackAttempt = attempt + 1;
          const fallbackStartedAt = now();
          logger.warn({
            stage: options.stage,
            attempt: fallbackAttempt,
            retries: attempt - 1,
            provider: options.fallback.provider,
            model: options.fallback.model,
            host: options.fallback.host,
          }, 'ai.model_call.backup_started');
          await options.onEvent?.({
            stage: options.stage,
            status: 'started',
            attempt: fallbackAttempt,
            retries: attempt - 1,
            provider: options.fallback.provider,
            model: options.fallback.model,
            host: options.fallback.host,
            fallback: true,
          });
          try {
            const result = await options.fallback.operation();
            await options.onEvent?.({
              stage: options.stage,
              status: 'completed',
              attempt: fallbackAttempt,
              retries: attempt - 1,
              provider: options.fallback.provider,
              model: options.fallback.model,
              host: options.fallback.host,
              fallback: true,
              durationMs: now() - fallbackStartedAt,
            });
            logger.info({
              stage: options.stage,
              attempt: fallbackAttempt,
              retries: attempt - 1,
              provider: options.fallback.provider,
              model: options.fallback.model,
              host: options.fallback.host,
              durationMs: now() - fallbackStartedAt,
            }, 'ai.model_call.backup_succeeded');
            return result;
          } catch (backupError) {
            const combinedCause = new AggregateError(
              [error, backupError],
              'Both the primary and backup model calls failed.',
            );
            const failure = new Error(
              `${describeModelError(error)} after ${attempt - 1} retries; backup model failed: ${describeModelError(backupError)}`,
              { cause: combinedCause },
            );
            const retryableFailure = isRetryableModelError(error) ||
              isRetryableModelError(backupError);
            logger.error({
              stage: options.stage,
              attempt: fallbackAttempt,
              retries: attempt - 1,
              provider: options.fallback.provider,
              model: options.fallback.model,
              host: options.fallback.host,
              durationMs: now() - fallbackStartedAt,
              ...safeErrorEvent(backupError),
            }, 'ai.model_call.backup_failed');
            await options.onEvent?.({
              stage: options.stage,
              status: 'failed',
              attempt: fallbackAttempt,
              retries: attempt - 1,
              provider: options.fallback.provider,
              model: options.fallback.model,
              host: options.fallback.host,
              fallback: true,
              durationMs: now() - fallbackStartedAt,
              error: safeErrorEvent(backupError),
            });
            throw new ModelCallError(
              options.stage,
              fallbackAttempt,
              attempt - 1,
              retryableFailure,
              failure,
            );
          }
        }
        throw new ModelCallError(
          options.stage,
          attempt,
          attempt - 1,
          retryable,
          error,
        );
      }

      const delay = RETRY_DELAYS_MS[attempt - 1]! +
        Math.floor((options.random ?? Math.random)() * 251);
      await sleep(delay);
    }
  }

  throw new ModelCallError(
    options.stage,
    RETRY_DELAYS_MS.length + 1,
    RETRY_DELAYS_MS.length,
    true,
    lastError,
  );
}

export async function generateReplyWithRetry(
  provider: Pick<AiProvider, 'generateReply'> & Partial<Pick<AiProvider, 'backupProvider' | 'backupModel' | 'backupHost'>>,
  input: AiProviderInput,
  onRetry?: (attempt: number, error: unknown) => void,
  stage: 'synthesis' | 'customer_reply' = 'synthesis',
): Promise<AiProviderResponse> {
  return callModelWithRetry(
    () => provider.generateReply(input),
    {
      stage,
      ...(provider.backupProvider && provider.backupModel && provider.backupHost
        ? {
            fallback: {
              operation: () => provider.backupProvider!.generateReply(input),
              provider: provider.backupProvider.constructor.name,
              model: provider.backupModel,
              host: provider.backupHost,
            },
          }
        : {}),
      onEvent: async (event) => {
        if (event.status === 'retrying' || event.status === 'failed') {
          onRetry?.(event.attempt, event.error);
        }
        await input.trace?.({
          stage: 'model_call',
          model: event.model ?? provider.constructor.name,
          durationMs: event.durationMs,
          output: {
            ...event,
            host: event.host ?? getConfiguredModelHost(),
          },
        });
      },
    },
  );
}
