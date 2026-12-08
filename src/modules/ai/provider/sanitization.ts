import type { AiProviderInput } from './types.js';

const SECRET_FIELD_PATTERN =
  /("(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passphrase|private[_-]?key|credential|authorization)"\s*:\s*")[^"]*(")/gi;
const SECRET_VALUE_PATTERN =
  /\b(access[_\s-]?token|refresh[_\s-]?token|api[_\s-]?key|client[_-]?secret|password|passphrase|private[_-]?key|credential|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;

export function redactProviderSecrets(value: string) {
  return value
    .replace(SECRET_FIELD_PATTERN, '$1[REDACTED]$2')
    .replace(SECRET_VALUE_PATTERN, '$1$2[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, '******');
}

export function sanitizeAiProviderInput(input: AiProviderInput): AiProviderInput {
  return {
    ...input,
    message: redactProviderSecrets(input.message),
    ...(input.conversationHistory
      ? {
          conversationHistory: input.conversationHistory.map(({ role, content }) => ({
            role,
            content: redactProviderSecrets(content),
          })),
        }
      : {}),
    ...(input.conversationSummary
      ? { conversationSummary: redactProviderSecrets(input.conversationSummary) }
      : {}),
    ...(input.context
      ? { context: input.context.map(redactProviderSecrets) }
      : {}),
    ...(input.organizationalKnowledge
      ? { organizationalKnowledge: input.organizationalKnowledge.map(redactProviderSecrets) }
      : {}),
    ...(input.contextualAnalysis
      ? { contextualAnalysis: redactProviderSecrets(input.contextualAnalysis) }
      : {}),
    ...(input.planningHints
      ? { planningHints: input.planningHints.map(redactProviderSecrets) }
      : {}),
    ...(input.toolResult
      ? { toolResult: sanitizeToolResult(input.toolResult) }
      : {}),
    ...(input.toolResults
      ? { toolResults: input.toolResults.map(sanitizeToolResult) }
      : {}),
    ...(input.toolExecutionStates
      ? { toolExecutionStates: input.toolExecutionStates.map((state) => ({ ...state })) }
      : {}),
  };
}

function sanitizeToolValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactProviderSecrets(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    return value.map((item) => sanitizeToolValue(item, seen));
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passphrase|private[_-]?key|credential|authorization/i.test(key)
        ? '[REDACTED]'
        : sanitizeToolValue(item, seen),
    ]),
  );
}

function sanitizeToolResult(
  result: NonNullable<AiProviderInput['toolResult']>,
): NonNullable<AiProviderInput['toolResult']> {
  return {
    tool: result.tool,
    success: result.success,
    ...(result.data !== undefined
      ? { data: sanitizeToolValue(result.data, new WeakSet()) }
      : {}),
    ...(typeof result.error === 'string'
      ? { error: redactProviderSecrets(result.error) }
      : result.error
        ? {
            error: {
              code: result.error.code,
              message: redactProviderSecrets(result.error.message),
            },
          }
        : {}),
  };
}
