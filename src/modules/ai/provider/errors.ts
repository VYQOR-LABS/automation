export class AiProviderError extends Error {
  readonly code: 'AI_PROVIDER_ERROR' | 'AI_PROVIDER_TIMEOUT' | 'AI_PROVIDER_CONNECTION_ERROR' | 'AI_PROVIDER_INVALID_RESPONSE' | 'AI_PROVIDER_HTTP_ERROR';
  readonly statusCode?: number;

  constructor(
    code: 'AI_PROVIDER_ERROR' | 'AI_PROVIDER_TIMEOUT' | 'AI_PROVIDER_CONNECTION_ERROR' | 'AI_PROVIDER_INVALID_RESPONSE' | 'AI_PROVIDER_HTTP_ERROR' = 'AI_PROVIDER_ERROR',
    options: { statusCode?: number; cause?: unknown } = {},
  ) {
    super('The AI provider could not complete the request.', {
      ...(options.cause !== undefined ? { cause: options.cause } : {}),
    });
    this.name = 'AiProviderError';
    this.code = code;
    this.statusCode = options.statusCode;
  }
}
