const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\b(?:gsk_|sk-)[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
];

function safeErrorText(value: string) {
  const safe = value
    .replace(SECRET_PATTERNS[0]!, '[REDACTED]')
    .replace(SECRET_PATTERNS[1]!, '[REDACTED]')
    .replace(SECRET_PATTERNS[2]!, (_match, separator: string) => `${separator}[REDACTED]`);
  return safe.slice(0, 1000);
}

function getStringProperty(source: Record<string, unknown>, key: string) {
  const value = source[key];
  return typeof value === 'string' && value.length > 0
    ? safeErrorText(value)
    : undefined;
}

export function getSafeErrorDetails(error: unknown): Record<string, string | number> {
  if (typeof error !== 'object' || error === null) {
    return { errorMessage: safeErrorText(String(error)) };
  }

  const source = error as Record<string, unknown>;
  const details: Record<string, string | number> = {
    errorName: error instanceof Error ? error.name : 'UnknownError',
  };
  const message = getStringProperty(source, 'message');
  const code = getStringProperty(source, 'code');
  const type = getStringProperty(source, 'type');
  const status = source.status ?? source.statusCode;

  if (message) details.errorMessage = message;
  if (code) details.errorCode = code;
  if (type) details.errorType = type;
  if (typeof status === 'number' && Number.isFinite(status)) {
    details.statusCode = status;
  }
  if (!message && !code && !type && typeof status !== 'number') {
    details.errorMessage = safeErrorText(String(error));
  }
  return details;
}
