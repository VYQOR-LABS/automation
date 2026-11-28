import crypto from 'node:crypto';

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
) {
  if (!webhookSecret || !signatureHeader) {
    return false;
  }

  const expected = `sha256=${crypto
    .createHmac('sha256', webhookSecret)
    .update(rawBody)
    .digest('hex')}`;

  const expectedBuffer = Buffer.from(expected, 'utf8');
  const providedBuffer = Buffer.from(signatureHeader, 'utf8');
  if (expectedBuffer.length !== providedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

export function parseIncomingMessage(payload: unknown) {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const entry = (payload as { entry?: Array<unknown> }).entry?.[0] as
    | { changes?: Array<unknown> }
    | undefined;
  const change = entry?.changes?.[0] as { value?: unknown } | undefined;
  const value = change?.value as
    | { messages?: Array<unknown>; metadata?: unknown }
    | undefined;
  const message = value?.messages?.[0] as
    | {
        from?: unknown;
        type?: unknown;
        id?: unknown;
        timestamp?: unknown;
        text?: { body?: unknown };
      }
    | undefined;

  if (
    typeof message?.from !== 'string' ||
    typeof message.id !== 'string' ||
    typeof message.type !== 'string'
  ) {
    return null;
  }

  return {
    from: message.from,
    type: message.type,
    text: typeof message.text?.body === 'string' ? message.text.body : '',
    id: message.id,
    timestamp: typeof message.timestamp === 'string' ? message.timestamp : null,
    metadata: value?.metadata ?? null,
  };
}

export function isConfiguredWebhookTarget(
  payload: unknown,
  phoneNumberId: string,
  businessAccountId: string,
) {
  if (
    !phoneNumberId ||
    !businessAccountId ||
    !payload ||
    typeof payload !== 'object'
  ) {
    return false;
  }
  const entries = (payload as {
    entry?: Array<{ id?: unknown; changes?: Array<{ value?: { metadata?: unknown } }> }>;
  }).entry;
  return Array.isArray(entries) &&
    entries.length > 0 &&
    entries.every((entry) =>
      entry.id === businessAccountId &&
      Array.isArray(entry.changes) &&
      entry.changes.length > 0 &&
      entry.changes.every((change) => {
        const metadata = change.value?.metadata;
        return typeof metadata === 'object' &&
          metadata !== null &&
          'phone_number_id' in metadata &&
          metadata.phone_number_id === phoneNumberId;
      }),
    );
}
