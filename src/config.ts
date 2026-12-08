import * as dotenv from 'dotenv';
import type { AiProviderSettings } from './modules/ai/provider.js';

dotenv.config({ quiet: true });

const appBaseUrl = process.env.APP_BASE_URL ??
  process.env.RENDER_EXTERNAL_URL ??
  'http://localhost:3000';
const configuredPublicBaseUrl = process.env.APP_BASE_URL ?? process.env.RENDER_EXTERNAL_URL;
const googleRedirectUri = process.env.GOOGLE_REDIRECT_URI ?? (
  configuredPublicBaseUrl
    ? new URL('/google/redirect', configuredPublicBaseUrl).toString()
    : 'http://localhost:3020/google/redirect'
);
const appTimeZone = process.env.APP_TIME_ZONE ?? 'Africa/Nairobi';

try {
  new Intl.DateTimeFormat('en', { timeZone: appTimeZone }).format(new Date());
} catch (error) {
  if (!(error instanceof RangeError)) throw error;
  throw new Error('APP_TIME_ZONE must be a valid IANA time zone identifier.');
}

function validClockTime(value: string | undefined, defaultValue: string, name: string) {
  const parsed = value ?? defaultValue;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(parsed)) {
    throw new Error(`${name} must use HH:MM format.`);
  }
  return parsed;
}

const bookingTimeWindows = {
  morning: {
    start: validClockTime(process.env.BOOKING_MORNING_START, '06:00', 'BOOKING_MORNING_START'),
    end: validClockTime(process.env.BOOKING_MORNING_END, '12:00', 'BOOKING_MORNING_END'),
  },
  afternoon: {
    start: validClockTime(process.env.BOOKING_AFTERNOON_START, '12:00', 'BOOKING_AFTERNOON_START'),
    end: validClockTime(process.env.BOOKING_AFTERNOON_END, '18:00', 'BOOKING_AFTERNOON_END'),
  },
  evening: {
    start: validClockTime(process.env.BOOKING_EVENING_START, '18:00', 'BOOKING_EVENING_START'),
    end: validClockTime(process.env.BOOKING_EVENING_END, '22:00', 'BOOKING_EVENING_END'),
  },
} as const;

const businessHours = {
  days: [1, 2, 3, 4, 5] as const,
  start: validClockTime(process.env.BUSINESS_HOURS_START, '09:00', 'BUSINESS_HOURS_START'),
  end: validClockTime(process.env.BUSINESS_HOURS_END, '17:00', 'BUSINESS_HOURS_END'),
  lunchStart: process.env.BUSINESS_LUNCH_START
    ? validClockTime(process.env.BUSINESS_LUNCH_START, '13:00', 'BUSINESS_LUNCH_START')
    : undefined,
  lunchEnd: process.env.BUSINESS_LUNCH_END
    ? validClockTime(process.env.BUSINESS_LUNCH_END, '14:00', 'BUSINESS_LUNCH_END')
    : undefined,
  bufferMinutes: positiveInteger(process.env.BUSINESS_BUFFER_MINUTES, 15, 'BUSINESS_BUFFER_MINUTES'),
  defaultMeetingMinutes: positiveInteger(process.env.DEFAULT_MEETING_MINUTES, 30, 'DEFAULT_MEETING_MINUTES'),
} as const;

if (businessHours.start >= businessHours.end) {
  throw new Error('BUSINESS_HOURS_END must be later than BUSINESS_HOURS_START.');
}
if (businessHours.lunchStart && businessHours.lunchEnd && businessHours.lunchStart >= businessHours.lunchEnd) {
  throw new Error('BUSINESS_LUNCH_END must be later than BUSINESS_LUNCH_START.');
}

for (const [period, window] of Object.entries(bookingTimeWindows)) {
  if (window.start >= window.end) {
    throw new Error(`The configured ${period} booking time window must end after it starts.`);
  }
}

function positiveInteger(value: string | undefined, defaultValue: number, name: string) {
  const parsed = value === undefined ? defaultValue : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

export function loadAiConfig(env: NodeJS.ProcessEnv = process.env): AiProviderSettings {
  const aiProvider = env.AI_PROVIDER ?? 'ollama';
  if (aiProvider !== 'ollama' && aiProvider !== 'openai' && aiProvider !== 'groq') {
    throw new Error('AI_PROVIDER must be either "ollama", "openai", or "groq".');
  }

  const openAiApiKey = env.OPENAI_API_KEY ?? '';
  const openAiModel = env.OPENAI_MODEL ?? 'gpt-4o-mini';
  const numberedGroqKeys = Object.entries(env)
    .flatMap(([name, value]) => {
      const match = /^GROQ_API_KEY(\d+)$/.exec(name);
      return match && value?.trim()
        ? [{ index: Number(match[1]), value: value.trim() }]
        : [];
    })
    .sort((left, right) => left.index - right.index)
    .map(({ value }) => value);
  const groqApiKeys = [...new Set([
    ...(env.GROQ_API_KEY?.trim() ? [env.GROQ_API_KEY.trim()] : []),
    ...numberedGroqKeys,
  ])];
  const groqApiKey = groqApiKeys[0] ?? '';
  const groqAiModel = env.GROQ_AI_MODEL ?? 'llama-3.3-70b-versatile';
  const ollamaBaseUrl = env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434';
  const ollamaModel = env.OLLAMA_MODEL ?? 'phi3';
  const backupProviderValue = env.BACKUP_AI_PROVIDER?.trim();
  if (
    backupProviderValue &&
    backupProviderValue !== 'ollama' &&
    backupProviderValue !== 'openai' &&
    backupProviderValue !== 'groq'
  ) {
    throw new Error('BACKUP_AI_PROVIDER must be "ollama", "openai", or "groq".');
  }
  const backupAiProvider = backupProviderValue as AiProviderSettings['backupAiProvider'];
  const backupAiApiKey = backupAiProvider
    ? env.BACKUP_AI_API_KEY?.trim() ||
      (backupAiProvider === 'openai'
        ? openAiApiKey
        : backupAiProvider === 'groq'
          ? groqApiKey
          : '')
    : undefined;
  const backupAiModel = backupAiProvider
    ? env.BACKUP_AI_MODEL ??
      (backupAiProvider === 'openai'
        ? openAiModel
        : backupAiProvider === 'groq'
          ? groqAiModel
          : ollamaModel)
    : undefined;
  const backupAiBaseUrl = backupAiProvider === 'ollama'
    ? env.BACKUP_AI_BASE_URL ?? ollamaBaseUrl
    : undefined;

  if (backupAiProvider && backupAiProvider !== 'ollama' && !backupAiApiKey) {
    throw new Error('BACKUP_AI_API_KEY or the matching provider API key is required when BACKUP_AI_PROVIDER uses a hosted provider.');
  }
  if (backupAiProvider && !backupAiModel?.trim()) {
    throw new Error('BACKUP_AI_MODEL must not be empty when BACKUP_AI_PROVIDER is configured.');
  }
  if (backupAiBaseUrl) {
    let parsedBackupUrl: URL;
    try {
      parsedBackupUrl = new URL(backupAiBaseUrl);
    } catch {
      throw new Error('BACKUP_AI_BASE_URL must be a valid HTTP(S) URL.');
    }
    if (
      (parsedBackupUrl.protocol !== 'http:' && parsedBackupUrl.protocol !== 'https:') ||
      parsedBackupUrl.username ||
      parsedBackupUrl.password
    ) {
      throw new Error('BACKUP_AI_BASE_URL must be a valid HTTP(S) URL without credentials.');
    }
  }
  const ollamaNumCtx = aiProvider === 'ollama'
    ? positiveInteger(env.OLLAMA_NUM_CTX, 2048, 'OLLAMA_NUM_CTX')
    : 2048;
  const ollamaNumPredict = aiProvider === 'ollama'
    ? positiveInteger(env.OLLAMA_NUM_PREDICT, 200, 'OLLAMA_NUM_PREDICT')
    : 200;
  const legacyOllamaTimeoutMs = aiProvider === 'ollama'
    ? positiveInteger(env.OLLAMA_TIMEOUT_MS, 120_000, 'OLLAMA_TIMEOUT_MS')
    : 120_000;
  const ollamaPlanningTimeoutMs = aiProvider === 'ollama'
    ? positiveInteger(env.OLLAMA_PLANNING_TIMEOUT_MS, legacyOllamaTimeoutMs, 'OLLAMA_PLANNING_TIMEOUT_MS')
    : legacyOllamaTimeoutMs;
  const ollamaResponseTimeoutMs = aiProvider === 'ollama'
    ? positiveInteger(env.OLLAMA_RESPONSE_TIMEOUT_MS, legacyOllamaTimeoutMs, 'OLLAMA_RESPONSE_TIMEOUT_MS')
    : legacyOllamaTimeoutMs;
  const ollamaMaxConcurrent = aiProvider === 'ollama'
    ? positiveInteger(env.OLLAMA_MAX_CONCURRENT, 1, 'OLLAMA_MAX_CONCURRENT')
    : 1;

  if (aiProvider === 'openai') {
    if (!openAiApiKey.trim()) {
      throw new Error('OPENAI_API_KEY is required when AI_PROVIDER=openai.');
    }
    if (!openAiModel.trim()) {
      throw new Error('OPENAI_MODEL must not be empty when AI_PROVIDER=openai.');
    }
  } else if (aiProvider === 'groq') {
    if (groqApiKeys.length === 0) {
      throw new Error('GROQ_API_KEY is required when AI_PROVIDER=groq.');
    }
    if (!groqAiModel.trim()) {
      throw new Error('GROQ_AI_MODEL must not be empty when AI_PROVIDER=groq.');
    }
  } else {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(ollamaBaseUrl);
    } catch {
      throw new Error('OLLAMA_BASE_URL must be a valid HTTP(S) URL.');
    }
    if (
      (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
      parsedUrl.username ||
      parsedUrl.password
    ) {
      throw new Error('OLLAMA_BASE_URL must be a valid HTTP(S) URL without credentials.');
    }
    if (!ollamaModel.trim()) {
      throw new Error('OLLAMA_MODEL must not be empty when AI_PROVIDER=ollama.');
    }
  }

  return {
    aiProvider,
    openAiApiKey,
    openAiModel,
    groqApiKey,
    ...(groqApiKeys.length ? { groqApiKeys } : {}),
    groqAiModel,
    ollamaBaseUrl,
    ollamaModel,
    ollamaNumCtx,
    ollamaNumPredict,
    ollamaTimeoutMs: legacyOllamaTimeoutMs,
    ollamaPlanningTimeoutMs,
    ollamaResponseTimeoutMs,
    ollamaMaxConcurrent,
    ...(backupAiProvider
      ? {
          backupAiProvider,
          backupAiModel,
          ...(backupAiApiKey ? { backupAiApiKey } : {}),
          ...(backupAiBaseUrl ? { backupAiBaseUrl } : {}),
        }
      : {}),
  };
}

export function loadFlowComplete(env: NodeJS.ProcessEnv = process.env) {
  return env.FLOW_COMPLETE?.trim().toLowerCase() === 'true';
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: Number(process.env.PORT ?? 3000),
  logLevel: process.env.LOG_LEVEL ?? 'info',
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/vico_ai',
  redisHost: process.env.REDIS_HOST ?? '127.0.0.1',
  redisPort: Number(process.env.REDIS_PORT ?? 6379),
  appName: process.env.APP_NAME ?? 'vicoAI',
  flowComplete: loadFlowComplete(),
  appBaseUrl,
  appTimeZone,
  bookingTimeWindows,
  businessHours,
  ...loadAiConfig(),
  embeddingModel: process.env.EMBEDDING_MODEL ?? 'text-embedding-3-small',
  whatsappApiVersion: process.env.WHATSAPP_API_VERSION ?? 'v25.0',
  whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID ?? '',
  humanReviewWhatsAppNumber: process.env.HUMAN_REVIEW_WHATSAPP_NUMBER ?? '',
  whatsappBusinessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID ?? '',
  whatsappWebhookSecret: process.env.WHATSAPP_WEBHOOK_SECRET ?? '',
  whatsappVerifyToken: process.env.WHATSAPP_VERIFY_TOKEN ?? '',
  googleClientId: process.env.GOOGLE_CLIENT_ID ?? '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
  googleRefreshToken: process.env.GOOGLE_REFRESH_TOKEN ?? '',
  googleRedirectUri,
  googleTokenEncryptionKey: process.env.GOOGLE_TOKEN_ENCRYPTION_KEY ?? '',
  jwtSecret: process.env.JWT_SECRET ?? 'development-secret',
  dashboardToken: process.env.VICO_DASHBOARD_TOKEN ?? '',
  features: {
    memoryEnabled: (process.env.FEATURE_MEMORY_ENABLED ?? 'true') === 'true',
    approvalsEnabled: (process.env.FEATURE_APPROVALS_ENABLED ?? 'true') === 'true',
  },
  approvalTtlMs: positiveInteger(
    process.env.APPROVAL_TTL_MS,
    10 * 60 * 1000,
    'APPROVAL_TTL_MS',
  ),
  sensitiveEmailKeywords: (process.env.SENSITIVE_EMAIL_KEYWORDS ?? '')
    .split(',')
    .map((keyword) => keyword.trim())
    .filter(Boolean),
} as const;
