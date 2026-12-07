import type { AiProvider, AiProviderInput, AiProviderResponse } from './types.js';

const RETRY_DELAYS_MS = [100, 250] as const;

export async function generateReplyWithRetry(
  provider: Pick<AiProvider, 'generateReply'>,
  input: AiProviderInput,
  onRetry?: (attempt: number, error: unknown) => void,
): Promise<AiProviderResponse> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_DELAYS_MS.length + 1; attempt += 1) {
    try {
      return await provider.generateReply(input);
    } catch (error) {
      lastError = error;
      if (attempt > RETRY_DELAYS_MS.length) break;
      onRetry?.(attempt, error);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt - 1]));
    }
  }
  throw lastError;
}
