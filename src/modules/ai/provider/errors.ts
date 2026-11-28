export class AiProviderError extends Error {
  readonly code: 'AI_PROVIDER_ERROR' | 'AI_PROVIDER_TIMEOUT' | 'AI_PROVIDER_CONNECTION_ERROR' | 'AI_PROVIDER_INVALID_RESPONSE' | 'AI_PROVIDER_HTTP_ERROR';

  constructor(code: 'AI_PROVIDER_ERROR' | 'AI_PROVIDER_TIMEOUT' | 'AI_PROVIDER_CONNECTION_ERROR' | 'AI_PROVIDER_INVALID_RESPONSE' | 'AI_PROVIDER_HTTP_ERROR' = 'AI_PROVIDER_ERROR') {
    super('The AI provider could not complete the request.');
    this.name = 'AiProviderError';
    this.code = code;
  }
}
