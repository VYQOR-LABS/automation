export type InterpretedGmailMessage = {
  id?: string | null;
  threadId?: string | null;
  from?: string | null;
  to?: string | null;
  subject?: string | null;
  date?: string | null;
  internalDate?: string | null;
  snippet?: string | null;
  body?: string | null;
  bodyTruncated?: boolean;
  receivedAt?: {
    iso: string;
    local: string;
    timeZone: string;
  };
  interpretation: {
    eventOrInvitation: boolean;
    eventEvidence: string[];
    dateExpressions: string[];
    requestedAction: boolean;
    actionEvidence: string[];
    expectsResponse: boolean;
    responseEvidence: string[];
    urgency: 'explicitly_urgent' | 'not_marked_urgent';
    urgencyEvidence: string[];
    humanInitiator?: {
      name: string;
      email?: string;
      evidence: string;
      confidence: 'high';
    };
  };
};

const MAX_BODY_CHARS = 3_500;
const GMAIL_TIME_ZONE = 'Africa/Nairobi';

function decodeHtmlEntities(value: string) {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (entity, decimal: string) => {
      const codePoint = Number(decimal);
      return Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    });
}

function cleanBody(value: string) {
  const withoutHtml = value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(?:div|p|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(withoutHtml)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function limitBody(value: string) {
  if (value.length <= MAX_BODY_CHARS) return { body: value, truncated: false };
  const clipped = value.slice(0, MAX_BODY_CHARS);
  const boundary = Math.max(clipped.lastIndexOf('. '), clipped.lastIndexOf('\n'));
  return {
    body: clipped.slice(0, boundary >= MAX_BODY_CHARS * 0.8 ? boundary + 1 : MAX_BODY_CHARS).trimEnd(),
    truncated: true,
  };
}

function formatReceivedAt(internalDate: string | null | undefined) {
  if (!internalDate || !/^\d+$/.test(internalDate)) return undefined;
  const timestamp = Number(internalDate);
  if (!Number.isSafeInteger(timestamp)) return undefined;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return {
    iso: date.toISOString(),
    local: new Intl.DateTimeFormat('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: GMAIL_TIME_ZONE,
      timeZoneName: 'short',
    }).format(date),
    timeZone: GMAIL_TIME_ZONE,
  };
}

function identifyHumanInitiator(text: string) {
  const patterns = [
    /([\p{Lu}][\p{L}'-]*(?:\s+[\p{L}][\p{L}'-]*){1,3})\s+(?:shared|published|posted)\s+(?:a\s+)?post\b[^.!?\n]*/u,
    /([\p{L}][\p{L}'-]*(?:\s+[\p{L}][\p{L}'-]*){1,3})\s*\(([^()\s]+@[^()\s]+)\)\s+(?:has\s+)?(?:shared|invited|sent|given|triggered|started|created)\b[^.!?\n]*/iu,
    /([\p{Lu}][\p{L}'-]*(?:\s+[\p{Lu}][\p{L}'-]*){1,3})\s+(?:has\s+)?(?:shared|invited)\s+(?:a\s+|an\s+|the\s+)?(?:file|spreadsheet|document|folder|calendar)?\s*(?:with you|to you)\b[^.!?\n]*/u,
    /\b(?:requested|triggered|initiated)\s+by\s+([\p{Lu}][\p{L}'-]*(?:\s+[\p{Lu}][\p{L}'-]*){1,3})\b[^.!?\n]*/iu,
  ];
  for (const [index, pattern] of patterns.entries()) {
    const match = pattern.exec(text);
    const name = match?.[1];
    if (name) {
      return {
        name: name.trim(),
        ...(index === 1 && match[2] ? { email: match[2].trim() } : {}),
        evidence: match[0].trim().slice(0, 300),
        confidence: 'high' as const,
      };
    }
  }
  return undefined;
}

function matchingSentences(text: string, pattern: RegExp) {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence && pattern.test(sentence))
    .slice(0, 2)
    .map((sentence) => sentence.slice(0, 160));
}

export function interpretGmailMessage(
  message: Omit<InterpretedGmailMessage, 'interpretation'>,
): InterpretedGmailMessage {
  const originalBody = typeof message.body === 'string' ? cleanBody(message.body) : undefined;
  const limitedBody = originalBody === undefined ? undefined : limitBody(originalBody);
  const bodyForInterpretation = originalBody?.slice(0, 12_000);
  const content = [message.subject, message.snippet, bodyForInterpretation]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
  const eventPattern = /\b(meeting|appointment|event|invitation|invite|conference|webinar)\b/i;
  const actionPattern = /\b(please|kindly|action required|you need to|you should|could you|would you|confirm|respond|reply|register|submit|complete|review|approve|send|sign)\b/i;
  const responsePattern = /\b(please reply|please respond|let me know|confirm (?:your )?(?:attendance|availability|receipt)|RSVP|reply by|respond by)\b/i;
  const urgencyPattern = /\b(urgent|asap|immediately|action required|time[- ]sensitive|overdue|final notice)\b/i;
  const datePattern = /\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:,\s*\d{4})?|\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:,\s*\d{4})?|\b\d{4}-\d{2}-\d{2}\b|\b(?:today|tomorrow|tonight|next week)\b/gi;

  const eventEvidence = matchingSentences(content, eventPattern);
  const actionEvidence = matchingSentences(content, actionPattern);
  const responseEvidence = matchingSentences(content, responsePattern);
  const urgencyEvidence = matchingSentences(content, urgencyPattern);
  const dateExpressions = [...new Set(content.match(datePattern) ?? [])].slice(0, 10);
  const humanInitiator = bodyForInterpretation
    ? identifyHumanInitiator(bodyForInterpretation)
    : undefined;
  const receivedAt = formatReceivedAt(message.internalDate);

  return {
    ...message,
    ...(limitedBody ? { body: limitedBody.body, bodyTruncated: limitedBody.truncated } : {}),
    ...(receivedAt ? { receivedAt } : {}),
    interpretation: {
      eventOrInvitation: eventEvidence.length > 0,
      eventEvidence,
      dateExpressions,
      requestedAction: actionEvidence.length > 0,
      actionEvidence,
      expectsResponse: responseEvidence.length > 0,
      responseEvidence,
      urgency: urgencyEvidence.length > 0 ? 'explicitly_urgent' : 'not_marked_urgent',
      urgencyEvidence,
      ...(humanInitiator ? { humanInitiator } : {}),
    },
  };
}
