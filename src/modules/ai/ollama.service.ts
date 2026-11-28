import { config } from '../../config.js';
import type { AiProvider, AiProviderInput, AiProviderResponse, AiPlanningResponse, AiProviderSettings } from './provider.js';
import { OllamaRequestClient } from './ollama/request-client.js';

export class OllamaService implements AiProvider {
  private readonly requestClient: OllamaRequestClient;

  constructor(settings: AiProviderSettings = config) {
    this.requestClient = new OllamaRequestClient(settings);
  }

  generateReply(input: AiProviderInput): Promise<AiProviderResponse> {
    return this.requestClient.generateReply(input);
  }

  planRequest(input: AiProviderInput): Promise<AiPlanningResponse> {
    return this.requestClient.planRequest(input);
  }
}
