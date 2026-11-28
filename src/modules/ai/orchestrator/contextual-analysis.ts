import { IntelligenceService } from '../../intelligence/intelligence.service.js';
import type { AiProviderInput, AiProviderToolExecutionState } from '../provider.js';

type ToolResult = NonNullable<AiProviderInput['toolResults']>[number];

type ContextualFinding = {
  tool: string;
  sourceReference: { id?: string; threadId?: string };
  relevance: string;
  relevanceEvidence: string[];
  sender?: string;
  recipient?: string;
  subject?: string;
  topic?: string;
  organizer?: string;
  location?: string;
  receivedAt?: string;
  receivedAtIso?: string;
  peopleMentioned: Array<{ name: string; evidence: string }>;
  namedEntities: Array<{ name: string; evidence: string }>;
  decisions: string[];
  requests: string[];
  commitments: string[];
  datesMentioned: string[];
  deadlines: string[];
  financialInformation: string[];
  attachments: string[];
  actionRequired: boolean;
  actionEvidence: string[];
  urgency: 'explicitly_urgent' | 'not_marked_urgent';
  urgencyEvidence: string[];
  bodyTruncated: boolean;
  event?: {
    start?: string;
    end?: string;
    localStart?: string;
    localEnd?: string;
    status?: string;
    recurring: boolean;
    recurrenceRules: string[];
    responseStatus?: string;
  };
  contentSummary?: string;
};

export type ContextualAnalysis = {
  originalQuestion: string;
  analyzedAt: string;
  timeZone: string;
  intent: string;
  relevantEntities: Array<{ name: string; kind: string }>;
  retrievalScope: Array<{
    tool: string;
    status: string;
    retrievedCount: number;
    candidateCount?: number;
    failedMessageCount?: number;
    failedQueryCount?: number;
    queryCount?: number;
    fullBodyCount?: number;
    errorCode?: string;
    query?: unknown;
  }>;
  findings: ContextualFinding[];
  completeness: {
    partial: boolean;
    failedMessageCount: number;
    failedQueryCount: number;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function string(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function strings(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function normalizeText(value: string) {
  return value.replace(/\s+/g, ' ').trim();
}

function extractSentences(value: string | undefined, pattern: RegExp) {
  if (!value) return [];
  return value
    .split(/(?<=[.!?])\s+|\n+/)
    .map(normalizeText)
    .filter((sentence) => pattern.test(sentence))
    .slice(0, 4)
    .map((sentence) => sentence.slice(0, 300));
}

function extractNamedEntities(value: string) {
  const found = new Map<string, string>();
  const pattern = /\b[A-Z][\p{L}\d&.-]*(?:\s+[A-Z][\p{L}\d&.-]*){0,3}\b/gu;
  for (const match of value.matchAll(pattern)) {
    const name = match[0].trim();
    if (name.length > 1) found.set(name.toLowerCase(), name);
  }
  return [...found.values()].slice(0, 8).map((name) => ({
    name,
    evidence: `exact text: "${name}"`,
  }));
}

function extractFinancialInformation(value: string) {
  const pattern = /(?:[$£€]\s?\d[\d,.]*(?:\s?(?:million|billion|k|m|bn))?|\b(?:USD|KES|EUR|GBP)\s?\d[\d,.]*(?:\s?(?:million|billion|k|m|bn))?|\b\d[\d,.]*\s?(?:USD|KES|EUR|GBP)\b)/gi;
  return [...new Set(value.match(pattern) ?? [])].slice(0, 8);
}

function formatLocal(value: string | undefined, timeZone: string) {
  if (!value) return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const parsed = new Date(dateOnly ? `${value}T00:00:00.000Z` : value);
  if (!Number.isFinite(parsed.getTime())) return undefined;
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    ...(!dateOnly ? { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' as const } : {}),
    timeZone: dateOnly ? 'UTC' : timeZone,
  }).format(parsed);
}

function getRanking(data: Record<string, unknown>) {
  return new Map(
    (Array.isArray(data.rankedMatches) ? data.rankedMatches : [])
      .filter(isRecord)
      .map((match) => [
        String(match.id ?? ''),
        {
          relevance: string(match.relevance) ?? 'related_mention',
          evidence: strings(match.evidence),
        },
      ]),
  );
}

function analyzeGmailMessage(
  message: Record<string, unknown>,
  ranking: Map<string, { relevance: string; evidence: string[] }>,
): ContextualFinding {
  const interpretation = isRecord(message.interpretation) ? message.interpretation : {};
  const initiator = isRecord(interpretation.humanInitiator) ? interpretation.humanInitiator : {};
  const content = normalizeText([
    string(message.subject),
    string(message.snippet),
    string(message.body),
  ].filter(Boolean).join('\n'));
  const ranked = ranking.get(String(message.id ?? ''));
  const initiatorName = string(initiator.name);
  const peopleMentioned = initiatorName
    ? [{ name: initiatorName, evidence: string(initiator.evidence) ?? 'human initiator identified in message content' }]
    : [];
  const actionEvidence = [
    ...strings(interpretation.actionEvidence),
    ...strings(interpretation.responseEvidence),
  ];
  const requestedAction = interpretation.requestedAction === true ||
    interpretation.expectsResponse === true;
  const received = isRecord(message.receivedAt) ? message.receivedAt : {};
  const subject = string(message.subject);
  const summary = string(message.snippet) ?? string(message.body);

  return {
    tool: 'gmail_search',
    sourceReference: {
      ...(string(message.id) ? { id: string(message.id) } : {}),
      ...(string(message.threadId) ? { threadId: string(message.threadId) } : {}),
    },
    relevance: ranked?.relevance ?? 'related_mention',
    relevanceEvidence: ranked?.evidence ?? [],
    ...(string(message.from) ? { sender: string(message.from) } : {}),
    ...(string(message.to) ? { recipient: string(message.to) } : {}),
    ...(subject ? { subject, topic: subject } : {}),
    ...(string(received.local) ?? string(message.date)
      ? { receivedAt: string(received.local) ?? string(message.date) }
      : {}),
    ...(string(received.iso) ? { receivedAtIso: string(received.iso) } : {}),
    peopleMentioned,
    namedEntities: extractNamedEntities(content),
    decisions: extractSentences(string(message.body), /\b(?:decided|agreed|approved|rejected|confirmed|postponed|cancelled|canceled|resolved)\b/i),
    requests: actionEvidence,
    commitments: extractSentences(string(message.body), /\b(?:I|we)\s+(?:will|shall|can|have agreed to|promise to)\b/i),
    datesMentioned: strings(interpretation.dateExpressions),
    deadlines: extractSentences(string(message.body), /\b(?:deadline|due (?:on|by)|by (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|tomorrow|today)|no later than)\b/i),
    financialInformation: extractFinancialInformation(content),
    attachments: Array.isArray(message.attachments)
      ? message.attachments.filter(isRecord).map((item) => string(item.name) ?? string(item.filename) ?? '').filter(Boolean).slice(0, 12)
      : [],
    actionRequired: requestedAction,
    actionEvidence,
    urgency: interpretation.urgency === 'explicitly_urgent'
      ? 'explicitly_urgent'
      : 'not_marked_urgent',
    urgencyEvidence: strings(interpretation.urgencyEvidence),
    bodyTruncated: message.bodyTruncated === true,
    ...(summary ? { contentSummary: summary.slice(0, 240) } : {}),
  };
}

function analyzeCalendarEvent(event: Record<string, unknown>, timeZone: string): ContextualFinding {
  const interpretation = isRecord(event.interpretation) ? event.interpretation : {};
  const recurrenceRules = strings(event.recurrence);
  const recurring = Boolean(string(event.recurringEventId) || recurrenceRules.length);
  const start = string(event.start);
  const end = string(event.end);
  return {
    tool: 'calendar_lookup',
    sourceReference: { ...(string(event.id) ? { id: string(event.id) } : {}) },
    relevance: 'retrieved_event',
    relevanceEvidence: [],
    ...(string(event.summary) ? { subject: string(event.summary), topic: string(event.summary) } : {}),
    ...(string(event.organizer) ? { organizer: string(event.organizer) } : {}),
    ...(string(event.location) ? { location: string(event.location) } : {}),
    peopleMentioned: [],
    namedEntities: extractNamedEntities([
      string(event.summary),
      string(event.description),
      string(event.organizer),
      string(event.location),
    ].filter(Boolean).join('\n')),
    decisions: [],
    requests: [],
    commitments: [],
    datesMentioned: [],
    deadlines: [],
    financialInformation: [],
    attachments: [],
    actionRequired: interpretation.responseRequired === true,
    actionEvidence: interpretation.responseRequired === true
      ? [`Calendar response status: ${string(event.myResponseStatus) ?? 'needsAction'}`]
      : [],
    urgency: 'not_marked_urgent',
    urgencyEvidence: [],
    bodyTruncated: false,
    event: {
      ...(start ? { start, localStart: formatLocal(start, timeZone) } : {}),
      ...(end ? { end, localEnd: formatLocal(end, timeZone) } : {}),
      ...(string(event.status) ? { status: string(event.status) } : {}),
      recurring,
      recurrenceRules,
      ...(string(event.myResponseStatus) ? { responseStatus: string(event.myResponseStatus) } : {}),
    },
    ...(string(event.description) ? { contentSummary: string(event.description)?.slice(0, 240) } : {}),
  };
}

export function createContextualAnalysis(
  originalQuestion: string,
  results: ToolResult[],
  executionStates: AiProviderToolExecutionState[],
  analyzedAt = new Date(),
): ContextualAnalysis {
  const intelligence = new IntelligenceService().understand(originalQuestion);
  const retrievalScope: ContextualAnalysis['retrievalScope'] = [];
  const findings: ContextualFinding[] = [];
  let timeZone = 'Africa/Nairobi';
  let failedMessageCount = 0;
  let failedQueryCount = 0;

  for (const result of results) {
    const data = isRecord(result.data) ? result.data : {};
    if (result.tool === 'gmail_search') {
      const retrieval = isRecord(data.retrieval) ? data.retrieval : {};
      failedMessageCount += typeof retrieval.failedMessageCount === 'number' ? retrieval.failedMessageCount : 0;
      failedQueryCount += typeof retrieval.failedQueryCount === 'number' ? retrieval.failedQueryCount : 0;
      const messages = Array.isArray(data.messages) ? data.messages.filter(isRecord) : [];
      const ranking = getRanking(data);
      findings.push(...messages.map((message) => analyzeGmailMessage(message, ranking)));
      retrievalScope.push({
        tool: result.tool,
        status: executionStates.find(({ tool }) => tool === result.tool)?.status ?? 'unknown',
        retrievedCount: messages.length,
        ...(typeof retrieval.candidateCount === 'number' ? { candidateCount: retrieval.candidateCount } : {}),
        ...(typeof retrieval.failedMessageCount === 'number' ? { failedMessageCount: retrieval.failedMessageCount } : {}),
        ...(typeof retrieval.failedQueryCount === 'number' ? { failedQueryCount: retrieval.failedQueryCount } : {}),
        ...(typeof retrieval.queryCount === 'number' ? { queryCount: retrieval.queryCount } : {}),
        ...(typeof retrieval.fullBodyCount === 'number' ? { fullBodyCount: retrieval.fullBodyCount } : {}),
        query: {
          ...(Array.isArray(retrieval.searchQueries) ? { searchQueries: retrieval.searchQueries } : {}),
          ...(Array.isArray(retrieval.searchTerms) ? { searchTerms: retrieval.searchTerms } : {}),
        },
      });
    } else if (result.tool === 'calendar_lookup') {
      const query = isRecord(data.query) ? data.query : {};
      if (typeof query.timeZone === 'string') timeZone = query.timeZone;
      const events = Array.isArray(data.events) ? data.events.filter(isRecord) : [];
      findings.push(...events.map((event) => analyzeCalendarEvent(event, timeZone)));
      retrievalScope.push({
        tool: result.tool,
        status: executionStates.find(({ tool }) => tool === result.tool)?.status ?? 'unknown',
        retrievedCount: events.length,
        query,
      });
    } else {
      const errorCode = typeof result.error === 'object' &&
        result.error !== null &&
        'code' in result.error &&
        typeof result.error.code === 'string'
        ? result.error.code
        : undefined;
      retrievalScope.push({
        tool: result.tool,
        status: executionStates.find(({ tool }) => tool === result.tool)?.status ?? 'unknown',
        retrievedCount: 0,
        ...(errorCode ? { errorCode } : {}),
      });
    }
  }

  const relevanceOrder = new Map([
    ['direct_match', 0],
    ['strong_contextual_match', 1],
    ['related_mention', 2],
    ['weak_mention', 3],
    ['retrieved_event', 4],
    ['unrelated', 5],
  ]);
  const inferredIntent = intelligence.intent === 'direct_conversation'
    ? results.find(({ tool }) => tool === 'gmail_search' || tool === 'calendar_lookup')?.tool ??
      intelligence.intent
    : intelligence.intent;
  findings.sort((left, right) => {
    const rank = (relevanceOrder.get(left.relevance) ?? 6) - (relevanceOrder.get(right.relevance) ?? 6);
    if (rank !== 0) return rank;
    const leftTime = Date.parse(left.receivedAtIso ?? left.receivedAt ?? left.event?.start ?? '');
    const rightTime = Date.parse(right.receivedAtIso ?? right.receivedAt ?? right.event?.start ?? '');
    return (Number.isFinite(rightTime) ? rightTime : 0) - (Number.isFinite(leftTime) ? leftTime : 0);
  });

  return {
    originalQuestion,
    analyzedAt: analyzedAt.toISOString(),
    timeZone,
    intent: inferredIntent,
    relevantEntities: [
      ...(intelligence.requestedPerson
        ? [{ name: intelligence.requestedPerson, kind: 'person' }]
        : []),
      ...intelligence.entities
        .map((entity) => ({
          name: entity.original,
          kind: entity.kind === 'unknown' ? 'named_entity' : entity.kind,
        })),
    ],
    retrievalScope,
    findings,
    completeness: {
      partial: failedMessageCount > 0 || failedQueryCount > 0 ||
        executionStates.some(({ status }) => status === 'partial' || status === 'failed'),
      failedMessageCount,
      failedQueryCount,
    },
  };
}

export function createContextualFallback(analysis: ContextualAnalysis) {
  if (analysis.findings.length === 0) {
    const failed = analysis.retrievalScope.find(({ status }) =>
      status === 'failed' || status === 'authentication_required' || status === 'unauthorized');
    return failed
      ? `I couldn't complete the ${failed.tool.replaceAll('_', ' ')} lookup.`
      : "I couldn't find matching information in the retrieved results.";
  }

  const emailFindings = analysis.findings.filter(({ tool }) => tool === 'gmail_search');
  const calendarFindings = analysis.findings.filter(({ tool }) => tool === 'calendar_lookup');
  const namedEntity = analysis.relevantEntities[0]?.name;
  const opening = emailFindings.length
    ? `I found ${emailFindings.length} email${emailFindings.length === 1 ? '' : 's'}${namedEntity ? ` connected to ${namedEntity}` : ''}.`
    : calendarFindings.length
      ? `I found ${calendarFindings.length} relevant calendar event${calendarFindings.length === 1 ? '' : 's'}.`
      : `I found ${analysis.findings.length} relevant result${analysis.findings.length === 1 ? '' : 's'}.`;
  const lines = analysis.findings.slice(0, 6).map((finding) => {
    if (finding.tool === 'calendar_lookup') {
      const date = finding.event?.localStart ?? finding.event?.start ?? 'date unavailable';
      if (finding.event?.status === 'cancelled') {
        return `${finding.subject ?? 'The event'} was cancelled${date === 'date unavailable' ? '' : ` (scheduled for ${date})`}.`;
      }
      const recurring = finding.event?.recurring ? ' This is part of a recurring series.' : '';
      const response = finding.actionRequired ? ' Your response is needed.' : '';
      const location = finding.location ? ` at ${finding.location}` : '';
      const organizer = finding.organizer ? ` Organized by ${finding.organizer}.` : '';
      return `${finding.subject ?? 'Untitled event'} is scheduled for ${date}${location}.${organizer}${recurring}${response}`;
    }
    const identity = finding.peopleMentioned[0]
      ? ` ${finding.peopleMentioned[0].name} is identified in the message as the human initiator.`
      : '';
    const sender = finding.sender ? ` Sent by ${finding.sender}.` : '';
    const detail = finding.contentSummary
      ? ` ${normalizeText(finding.contentSummary).slice(0, 360)}`
      : '';
    const date = finding.receivedAt ? `On ${finding.receivedAt}, ` : '';
    const subject = finding.subject ? `“${finding.subject}”` : 'an email';
    const action = finding.actionRequired && finding.actionEvidence.length
      ? ` The message includes an action or response request: ${finding.actionEvidence[0]}`
      : '';
    const mentionedDate = finding.datesMentioned.length
      ? ` The message also mentions ${finding.datesMentioned.slice(0, 3).join(', ')}.`
      : '';
    return `${date}${subject}.${sender}${identity}${detail}${mentionedDate}${action}${finding.bodyTruncated ? ' The body was truncated, so this is based on the available excerpt.' : ''}`;
  });
  const incompleteDetails = [
    ...(analysis.completeness.failedMessageCount
      ? [`${analysis.completeness.failedMessageCount} candidate message${analysis.completeness.failedMessageCount === 1 ? '' : 's'} couldn't be retrieved`]
      : []),
    ...(analysis.completeness.failedQueryCount
      ? [`${analysis.completeness.failedQueryCount} search quer${analysis.completeness.failedQueryCount === 1 ? 'y' : 'ies'} didn't complete`]
      : []),
  ];
  const incompleteness = analysis.completeness.partial
    ? `${incompleteDetails.length ? `${incompleteDetails.join(' and ')}. ` : 'Some retrieval steps did not complete. '}The results may be incomplete.`
    : '';
  return [opening, ...lines, incompleteness].filter(Boolean).join('\n\n');
}
