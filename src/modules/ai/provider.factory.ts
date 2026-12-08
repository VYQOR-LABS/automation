import { config } from '../../config.js';
import { OllamaService } from './ollama.service.js';
import { OpenAIService } from './openai.service.js';
import { GroqService } from './groq.service.js';
import type { AiProvider, AiProviderSettings } from './provider.js';

export function createAiProvider(
  settings: AiProviderSettings = config,
): AiProvider {
  const primary = createProvider(settings);
  if (!settings.backupAiProvider || !settings.backupAiModel) return primary;

  const backupSettings: AiProviderSettings = {
    ...settings,
    aiProvider: settings.backupAiProvider,
    ...(settings.backupAiProvider === 'openai'
      ? {
          openAiApiKey: settings.backupAiApiKey ?? '',
          openAiModel: settings.backupAiModel,
        }
      : {}),
    ...(settings.backupAiProvider === 'groq'
      ? {
          groqApiKey: settings.backupAiApiKey ?? '',
          groqApiKeys: settings.backupAiApiKey ? [settings.backupAiApiKey] : [],
          groqAiModel: settings.backupAiModel,
        }
      : {}),
    ...(settings.backupAiProvider === 'ollama'
      ? {
          ollamaBaseUrl: settings.backupAiBaseUrl ?? settings.ollamaBaseUrl,
          ollamaModel: settings.backupAiModel,
        }
      : {}),
    backupAiProvider: undefined,
    backupAiApiKey: undefined,
    backupAiModel: undefined,
    backupAiBaseUrl: undefined,
  };
  primary.backupProvider = createProvider(backupSettings);
  primary.backupModel = settings.backupAiModel;
  primary.backupHost = settings.backupAiProvider === 'ollama'
    ? new URL(backupSettings.ollamaBaseUrl).host
    : settings.backupAiProvider === 'groq'
      ? 'api.groq.com'
      : 'api.openai.com';
  return primary;
}

function createProvider(settings: AiProviderSettings): AiProvider {
  if (settings.aiProvider === 'ollama') return new OllamaService(settings);
  if (settings.aiProvider === 'groq') {
    if (!(settings.groqApiKeys?.some((key) => key.trim()) || settings.groqApiKey.trim())) {
      throw new Error('GROQ_API_KEY is required when AI_PROVIDER=groq.');
    }
    return new GroqService(settings);
  }
  if (!settings.openAiApiKey.trim()) {
    throw new Error('OPENAI_API_KEY is required when AI_PROVIDER=openai.');
  }
  return new OpenAIService(settings);
}
