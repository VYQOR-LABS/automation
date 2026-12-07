import { IntelligenceService } from '../../intelligence/intelligence.service.js';
import { config } from '../../../config.js';
import type { AiProviderInput, AiProviderToolExecutionState } from '../provider.js';

type ToolResult = NonNullable<AiProviderInput['toolResults']>[number];

type ContextualFinding = {
  tool: string;
  sourceReference: { id?: string; threadId?: string };
  relevance: string;
  relevanceScore: number;
  relevanceClassification: string;
  relevanceEvidence: string[];
  sender?: string;
  recipient?: string;
  subject?: string;
  communicationType?: string;
  meetingRequest?: boolean;
  meetingRequestEvidence?: string[];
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
  eventEvidence: string[];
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
  conversation?: {
    messageCount?: number;
    ownerRepliedAfterLatestIncoming?: boolean;
  };
};

export type ContextualRelationship = {
  emailReference: { id?: string; threadId?: string };
  emailSubject: string;
  emailDate?: string;
  calendarEventReference: { id?: string };
  calendarEventSubject: string;
  eventDate?: string;
  classification: 'direct' | 'possible';
  evidence: string[];
};

export type ContextualAnalysis = {
  originalQuestion: string;
  analyzedAt: string;
  timeZone: string;
  intent: string;
  projectStatusRequest: boolean;
  projectName?: string;
  relevantEntities: Array<{ name: string; kind: string }>;
  retrievalScope: Array<{
    tool: string;
    status: string;
    retrievedCount: number;
    candidateCount?: number;
    rejectedCount?: number;
    failedMessageCount?: number;
    failedQueryCount?: number;
    queryCount?: number;
    fullBodyCount?: number;
    errorCode?: string;
    query?: unknown;
  }>;
  findings: ContextualFinding[];
  relationships: ContextualRelationship[];
  scheduling?: Record<string, unknown>;
  completeness: {
    partial: boolean;
    failedMessageCount: number;
    failedQueryCount: number;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getErrorCode(result: ToolResult) {
  return isRecord(result.error) && typeof result.error.code === 'string'
    ? result.error.code
    : undefined;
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

function normalizeMatchText(value: string) {
  return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

const RELATION_STOP_WORDS = new Set([
  'about', 'and', 'are', 'but', 'for', 'from', 'have', 'into', 'meeting',
  'meetings', 'our', 'please', 'scheduled', 'task', 'tasks', 'that', 'the',
  'their', 'this', 'with', 'you', 'your',
]);

function meaningfulWords(value: string) {
  return normalizeMatchText(value)
    .split(' ')
    .filter((word) => word.length >= 4 && !RELATION_STOP_WORDS.has(word));
}

function eventDateKey(value: string | undefined, timeZone: string) {
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  const parts = new Intl.DateTimeFormat('en', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value;
  const year = get('year');
  const month = get('month');
  const day = get('day');
  return year && month && day ? `${year}-${month}-${day}` : undefined;
}

function mentionedDateParts(value: string) {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
  const months = new Map([
    ['jan', 1], ['january', 1], ['feb', 2], ['february', 2], ['mar', 3],
    ['march', 3], ['apr', 4], ['april', 4], ['may', 5], ['jun', 6],
    ['june', 6], ['jul', 7], ['july', 7], ['aug', 8], ['august', 8],
    ['sep', 9], ['sept', 9], ['september', 9], ['oct', 10], ['october', 10],
    ['nov', 11], ['november', 11], ['dec', 12], ['december', 12],
  ]);
  const monthFirst = /\b([A-Za-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?\b/.exec(value);
  const dayFirst = /\b(\d{1,2})\s+([A-Za-z]+)(?:\s+(\d{4}))?\b/.exec(value);
  const match = monthFirst
    ? { month: months.get(monthFirst[1]!.toLowerCase()), day: Number(monthFirst[2]), year: monthFirst[3] }
    : dayFirst
      ? { month: months.get(dayFirst[2]!.toLowerCase()), day: Number(dayFirst[1]), year: dayFirst[3] }
      : undefined;
  return match?.month
    ? { month: match.month, day: match.day, ...(match.year ? { year: Number(match.year) } : {}) }
    : undefined;
}

function findCrossSourceRelationships(
  findings: ContextualFinding[],
  timeZone: string,
): ContextualRelationship[] {
  const emails = findings.filter(({ tool, relevanceClassification, eventEvidence, requests, commitments, deadlines }) =>
    tool === 'gmail_search' &&
    relevanceClassification !== 'unrelated' &&
    (eventEvidence.length > 0 || requests.length > 0 || commitments.length > 0 || deadlines.length > 0));
  const events = findings.filter(({ tool, event }) =>
    tool === 'calendar_lookup' && event?.status !== 'cancelled');
  const relationships: ContextualRelationship[] = [];

  for (const email of emails) {
    for (const event of events) {
      const eventTitle = event.subject ?? '';
      const emailText = normalizeMatchText([
        email.subject,
        email.contentSummary,
        ...email.eventEvidence,
        ...email.requests,
        ...email.commitments,
        ...email.deadlines,
        ...email.datesMentioned,
        ...email.namedEntities.map(({ name }) => name),
      ].filter(Boolean).join(' '));
      const titleWords = meaningfulWords(eventTitle);
      const emailWords = new Set(meaningfulWords(emailText));
      const sharedTitleWords = titleWords.filter((word) => emailWords.has(word));
      const specificTitleMatch = titleWords.length >= 2 &&
        sharedTitleWords.length >= Math.min(2, titleWords.length);
      const explicitTitleMatch = eventTitle.length >= 8 &&
        emailText.includes(normalizeMatchText(eventTitle));
      const eventKey = eventDateKey(event.event?.start, timeZone);
      const matchingDate = eventKey && email.datesMentioned
        .map(mentionedDateParts)
        .find((date) => date &&
          date.month === Number(eventKey.slice(5, 7)) &&
          date.day === Number(eventKey.slice(8, 10)) &&
          (date.year === undefined || date.year === Number(eventKey.slice(0, 4))));
      const sharedEntity = email.namedEntities.find(({ name }) =>
        name.length >= 5 &&
        event.namedEntities.some((entity) =>
          normalizeMatchText(entity.name) === normalizeMatchText(name)));
      const evidence = [
        ...(explicitTitleMatch || specificTitleMatch
          ? [`Email content shares the specific event title "${eventTitle}".`]
          : []),
        ...(matchingDate
          ? [`Email mentions ${matchingDate.year ? `${matchingDate.year}-` : ''}${String(matchingDate.month).padStart(2, '0')}-${String(matchingDate.day).padStart(2, '0')}, matching the event date.`]
          : []),
        ...(sharedEntity ? [`Both sources name ${sharedEntity.name}.`] : []),
      ];
      if (evidence.length === 0) continue;

      relationships.push({
        emailReference: email.sourceReference,
        emailSubject: email.subject ?? '(no subject)',
        ...(email.receivedAt ? { emailDate: email.receivedAt } : {}),
        calendarEventReference: event.sourceReference,
        calendarEventSubject: event.subject ?? '(untitled event)',
        ...(event.event?.localStart ?? event.event?.start
          ? { eventDate: event.event.localStart ?? event.event.start }
          : {}),
        classification: explicitTitleMatch || matchingDate ? 'direct' : 'possible',
        evidence: evidence.slice(0, 3),
      });
    }
  }
  return relationships.sort((left, right) => {
    const leftDate = Date.parse(left.eventDate ?? '');
    const rightDate = Date.parse(right.eventDate ?? '');
    if (Number.isFinite(leftDate) && Number.isFinite(rightDate)) return leftDate - rightDate;
    return 0;
  });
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
          score: typeof match.relevanceScore === 'number' ? match.relevanceScore : 0,
          classification: string(match.classification) ?? 'potentially_relevant',
          evidence: strings(match.evidence),
        },
      ]),
  );
}

function analyzeGmailMessage(
  message: Record<string, unknown>,
  ranking: Map<string, {
    relevance: string;
    score: number;
    classification: string;
    evidence: string[];
  }>,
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
  const conversation = isRecord(message.conversation) ? message.conversation : {};
  const subject = string(message.subject);
  const summary = string(message.snippet) ?? string(message.body);

  return {
    tool: 'gmail_search',
    sourceReference: {
      ...(string(message.id) ? { id: string(message.id) } : {}),
      ...(string(message.threadId) ? { threadId: string(message.threadId) } : {}),
    },
    relevance: ranked?.relevance ?? 'related_mention',
    relevanceScore: ranked?.score ?? 0,
    relevanceClassification: ranked?.classification ?? 'potentially_relevant',
    relevanceEvidence: ranked?.evidence ?? [],
    ...(string(message.from) ? { sender: string(message.from) } : {}),
    ...(string(message.to) ? { recipient: string(message.to) } : {}),
    ...(subject ? { subject, topic: subject } : {}),
    ...(string(interpretation.communicationType)
      ? { communicationType: string(interpretation.communicationType) }
      : {}),
    ...(typeof interpretation.meetingRequest === 'boolean'
      ? { meetingRequest: interpretation.meetingRequest }
      : {}),
    ...(strings(interpretation.meetingRequestEvidence).length
      ? { meetingRequestEvidence: strings(interpretation.meetingRequestEvidence) }
      : {}),
    ...(string(received.local) ?? string(message.date)
      ? { receivedAt: string(received.local) ?? string(message.date) }
      : {}),
    ...(string(received.iso) ? { receivedAtIso: string(received.iso) } : {}),
    peopleMentioned,
    namedEntities: extractNamedEntities(content),
    decisions: extractSentences(string(message.body), /\b(?:decided|agreed|approved|rejected|confirmed|postponed|cancelled|canceled|resolved)\b/i),
    requests: actionEvidence,
    commitments: extractSentences(string(message.body), /\b(?:I|we)\s+(?:will|shall|can|have agreed to|promise to)\b/i),
    eventEvidence: strings(interpretation.eventEvidence),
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
    ...(typeof conversation.ownerRepliedAfterLatestIncoming === 'boolean' ||
      typeof conversation.messageCount === 'number'
      ? {
          conversation: {
            ...(typeof conversation.messageCount === 'number'
              ? { messageCount: conversation.messageCount }
              : {}),
            ...(typeof conversation.ownerRepliedAfterLatestIncoming === 'boolean'
              ? { ownerRepliedAfterLatestIncoming: conversation.ownerRepliedAfterLatestIncoming }
              : {}),
          },
        }
      : {}),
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
    relevanceScore: 0,
    relevanceClassification: 'retrieved_event',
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
    eventEvidence: [],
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
  const intelligenceService = new IntelligenceService();
  const intelligence = intelligenceService.understand(originalQuestion);
  const retrievalScope: ContextualAnalysis['retrievalScope'] = [];
  const findings: ContextualFinding[] = [];
  let timeZone = config.appTimeZone;
  let scheduling: Record<string, unknown> | undefined;
  let failedMessageCount = 0;
  let failedQueryCount = 0;

  for (const result of results) {
    const data = isRecord(result.data) ? result.data : {};
    if (result.tool === 'gmail_search') {
      const retrieval = isRecord(data.retrieval) ? data.retrieval : {};
      failedMessageCount += typeof retrieval.failedMessageCount === 'number' ? retrieval.failedMessageCount : 0;
      failedQueryCount += typeof retrieval.failedQueryCount === 'number' ? retrieval.failedQueryCount : 0;
      const messages = Array.isArray(data.messages) ? data.messages.filter(isRecord) : [];
      const sourceRanking = getRanking(data);
      const computedRanking: ReturnType<typeof getRanking> = intelligence.tools.some((tool) =>
        tool === 'calendar_lookup' || tool === 'calendar_scheduling_lookup')
        ? getRanking({
        rankedMatches: intelligenceService.rankGmailResults(
          messages,
          intelligence,
          strings(retrieval.requestedTopics),
          strings(retrieval.requestedEntities),
        ).map((candidate) => {
          const message = isRecord(candidate.value) ? candidate.value : {};
          const relevanceClassification = candidate.relevance === 'direct_match'
            ? 'directly_relevant'
            : candidate.relevance === 'strong_contextual_match'
              ? 'indirectly_relevant'
              : candidate.relevance === 'unrelated'
                ? 'unrelated'
                : 'potentially_relevant';
          return {
            id: String(message.id ?? ''),
            relevance: candidate.relevance ?? 'unrelated',
            relevanceScore: candidate.score,
            classification: relevanceClassification,
            evidence: candidate.evidence,
          };
        }),
          })
        : new Map();
      const ranking = new Map([...sourceRanking, ...computedRanking]);
      findings.push(...messages
        .filter((message) => ranking.get(String(message.id ?? ''))?.classification !== 'unrelated')
        .map((message) => analyzeGmailMessage(message, ranking)));
      retrievalScope.push({
        tool: result.tool,
        status: executionStates.find(({ tool }) => tool === result.tool)?.status ?? 'unknown',
        retrievedCount: messages.length,
        ...(getErrorCode(result) ? { errorCode: getErrorCode(result) } : {}),
        ...(typeof retrieval.candidateCount === 'number' ? { candidateCount: retrieval.candidateCount } : {}),
        ...(typeof retrieval.rejectedCount === 'number' ? { rejectedCount: retrieval.rejectedCount } : {}),
        ...(typeof retrieval.failedMessageCount === 'number' ? { failedMessageCount: retrieval.failedMessageCount } : {}),
        ...(typeof retrieval.failedQueryCount === 'number' ? { failedQueryCount: retrieval.failedQueryCount } : {}),
        ...(typeof retrieval.queryCount === 'number' ? { queryCount: retrieval.queryCount } : {}),
        ...(typeof retrieval.fullBodyCount === 'number' ? { fullBodyCount: retrieval.fullBodyCount } : {}),
        query: {
          ...(Array.isArray(retrieval.searchQueries) ? { searchQueries: retrieval.searchQueries } : {}),
          ...(Array.isArray(retrieval.searchTerms) ? { searchTerms: retrieval.searchTerms } : {}),
          ...(Array.isArray(retrieval.requestedTopics) ? { requestedTopics: retrieval.requestedTopics } : {}),
          ...(Array.isArray(retrieval.requestedEntities) ? { requestedEntities: retrieval.requestedEntities } : {}),
        },
      });
    } else if (result.tool === 'calendar_lookup') {
      const query = isRecord(data.query) ? data.query : {};
      if (typeof query.timeZone === 'string') timeZone = query.timeZone;
      const events = Array.isArray(data.events) ? data.events.filter(isRecord) : [];
      const projectName = normalizeMatchText(intelligence.projectName ?? '');
      findings.push(...events
        .map((event) => analyzeCalendarEvent(event, timeZone))
        .filter((finding) => {
          if (!intelligence.projectStatusRequest || !projectName) return true;
          const eventText = normalizeMatchText([
            finding.subject ?? '',
            finding.contentSummary ?? '',
            finding.organizer ?? '',
            finding.location ?? '',
          ].join(' '));
          return eventText.includes(projectName);
        }));
      retrievalScope.push({
        tool: result.tool,
        status: executionStates.find(({ tool }) => tool === result.tool)?.status ?? 'unknown',
        retrievedCount: events.length,
        ...(getErrorCode(result) ? { errorCode: getErrorCode(result) } : {}),
        query,
      });
    } else if (result.tool === 'calendar_scheduling_lookup') {
      const query = isRecord(data.query) ? data.query : {};
      if (typeof query.timeZone === 'string') timeZone = query.timeZone;
      const candidateSlots = Array.isArray(data.candidateSlots) ? data.candidateSlots : [];
      const historicalEventCount =
        typeof data.historicalEventCount === 'number' ? data.historicalEventCount : 0;
      const availabilityEventCount =
        typeof data.availabilityEventCount === 'number' ? data.availabilityEventCount : 0;
      scheduling = result.success
        ? data
        : {
            retrieval: {
              historicalStatus: 'failed',
              historicalError: result.error,
              availabilityStatus: 'failed',
              availabilityError: result.error,
            },
          };
      retrievalScope.push({
        tool: result.tool,
        status: executionStates.find(({ tool }) => tool === result.tool)?.status ?? 'unknown',
        retrievedCount: historicalEventCount + availabilityEventCount,
        candidateCount: candidateSlots.length,
        ...(getErrorCode(result) ? { errorCode: getErrorCode(result) } : {}),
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
  const relationships = findCrossSourceRelationships(findings, timeZone);

  return {
    originalQuestion,
    analyzedAt: analyzedAt.toISOString(),
    timeZone,
    intent: inferredIntent,
    projectStatusRequest: intelligence.projectStatusRequest,
    ...(intelligence.projectName ? { projectName: intelligence.projectName } : {}),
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
    relationships,
    ...(scheduling ? { scheduling } : {}),
    completeness: {
      partial: failedMessageCount > 0 || failedQueryCount > 0 ||
        executionStates.some(({ status }) => status === 'partial' || status === 'failed'),
      failedMessageCount,
      failedQueryCount,
    },
  };
}

export function createContextualFallback(analysis: ContextualAnalysis) {
  if (analysis.projectStatusRequest) {
    const gmailScope = analysis.retrievalScope.find(({ tool }) => tool === 'gmail_search');
    const calendarScope = analysis.retrievalScope.find(({ tool }) => tool === 'calendar_lookup');
    const completeStatuses = new Set(['success', 'success_empty']);
    const completeEmptyResults = gmailScope && calendarScope &&
      completeStatuses.has(gmailScope.status) &&
      completeStatuses.has(calendarScope.status) &&
      analysis.findings.length === 0 &&
      !analysis.completeness.partial;
    if (completeEmptyResults) {
      return "I can't help to answer that; no relevant emails and no calendar events came up. The team will reach out shortly with a clear response. Stay in touch.";
    }
    if (analysis.findings.length > 0) {
      const details = analysis.findings.slice(0, 4).map((finding) => {
        const source = finding.tool === 'gmail_search' ? 'Email' : 'Calendar';
        const label = finding.subject ?? 'An untitled record';
        const date = finding.receivedAt ?? finding.event?.localStart ?? finding.event?.start;
        const content = finding.contentSummary
          ? `: ${normalizeText(finding.contentSummary).slice(0, 280)}`
          : '';
        return `${source}: “${label}”${date ? ` (${date})` : ''}${content}`;
      });
      return `${details.join('\n\n')}\n\nFor more information, our team will reach out.`;
    }
    const emailFindings = analysis.findings.filter(({ tool }) => tool === 'gmail_search');
    const calendarFindings = analysis.findings.filter(({ tool }) => tool === 'calendar_lookup');
    return [
      ...(gmailScope ? [describeCrossSourceResult(gmailScope, emailFindings)] : []),
      ...(calendarScope ? [describeCrossSourceResult(calendarScope, calendarFindings)] : []),
      "One or more lookups could not be completed, so I can't provide a grounded project update. The team will reach out shortly with a clear response.",
    ].join(' ');
  }
  if (analysis.scheduling) {
    const schedulingResponse = createSchedulingFallback(analysis.scheduling, analysis.timeZone);
    const gmailScope = analysis.retrievalScope.find(({ tool }) => tool === 'gmail_search');
    if (!gmailScope) return schedulingResponse;

    const emailFindings = analysis.findings.filter(({ tool }) => tool === 'gmail_search');
    const failedStatuses = new Set([
      'failed', 'authentication_required', 'unauthorized', 'invalid_arguments',
    ]);
    let emailSummary: string;
    if (failedStatuses.has(gmailScope.status)) {
      emailSummary = `I couldn't complete the Gmail retrieval${gmailScope.errorCode ? ` (${gmailScope.errorCode})` : ''}, so I couldn't confirm whether the customer's original meeting request is present.`;
    } else if (emailFindings.length === 0) {
      emailSummary = "I couldn't find the customer's original meeting request in your Gmail. However, I can check your availability using the details provided in this message.";
    } else {
      const candidates = emailFindings.slice(0, 5);
      const senders = [...new Set(candidates.map(({ sender }) => sender).filter(Boolean))];
      if (senders.length > 1) {
        const descriptions = candidates.map(({ sender, subject }) =>
          `${subject ? `“${subject}”` : 'an email'}${sender ? ` from ${sender}` : ''}`);
        emailSummary = `I found multiple plausible customer meeting emails: ${descriptions.join('; ')}. Which customer or email did you mean?`;
      } else {
        const candidate = candidates[0]!;
        emailSummary = `I found a plausible customer meeting request${candidate.sender ? ` from ${candidate.sender}` : ''}${candidate.subject ? `, “${candidate.subject}”` : ''}${candidate.receivedAt ? `, received ${candidate.receivedAt}` : ''}.`;
      }
    }
    return `${emailSummary}\n\n${schedulingResponse}`;
  }
  const gmailScope = analysis.retrievalScope.find(({ tool }) => tool === 'gmail_search');
  const calendarScope = analysis.retrievalScope.find(({ tool }) => tool === 'calendar_lookup');
  if (gmailScope && calendarScope) {
    const relationship = analysis.relationships[0];
    if (relationship) {
      const preparation = analysis.findings.find(({ tool, sourceReference }) =>
        tool === 'gmail_search' &&
        sourceReference.id === relationship.emailReference.id);
      const evidence = relationship.evidence.join(' ');
      const preparationDetails = preparation?.actionEvidence.length
        ? ` Preparation noted in the email: ${preparation.actionEvidence[0]}`
        : preparation?.deadlines.length
          ? ` Preparation deadline noted in the email: ${preparation.deadlines[0]}`
          : ' No specific preparation requirement was stated in the matching email.';
      return `The closest upcoming matching event is “${relationship.calendarEventSubject}”${relationship.eventDate ? `, scheduled for ${relationship.eventDate}` : ''}. It is a ${relationship.classification} match to the email “${relationship.emailSubject}”${relationship.emailDate ? ` received ${relationship.emailDate}` : ''}. ${evidence}${preparationDetails}`;
    }

    const emailFindings = analysis.findings.filter(({ tool }) => tool === 'gmail_search');
    const calendarFindings = analysis.findings.filter(({ tool }) => tool === 'calendar_lookup');
    const failedStatuses = new Set([
      'failed', 'authentication_required', 'unauthorized', 'invalid_arguments',
    ]);
    const failedCount = [gmailScope, calendarScope]
      .filter(({ status }) => failedStatuses.has(status)).length;
    const partialCount = [gmailScope, calendarScope]
      .filter(({ status }) => status === 'partial').length;
    const noRelevantResults = emailFindings.length === 0 && calendarFindings.length === 0;
    const conclusion = failedCount === 2
      ? 'The investigation could not be completed because both requested sources failed.'
      : failedCount === 1
        ? 'No clear email-calendar connection or scheduling conclusion could be established because one requested source failed.'
        : partialCount > 0
          ? 'The retrieved information did not establish a reliable connection, and one or more lookups were incomplete.'
        : noRelevantResults
          ? 'Neither source contained relevant information, so no cross-source matches or scheduling conflicts could be established.'
          : 'No reliable email-calendar connection was identified from the available evidence.';
    return [
      describeCrossSourceResult(gmailScope, emailFindings),
      describeCrossSourceResult(calendarScope, calendarFindings),
      `${conclusion} No clear connection was established between the sources.`,
    ].join(' ');
  }

  if (analysis.findings.length === 0) {
    const failed = analysis.retrievalScope.find(({ status }) =>
      status === 'failed' || status === 'authentication_required' ||
      status === 'unauthorized' || status === 'invalid_arguments');
    return failed
      ? `I couldn't complete the ${failed.tool.replaceAll('_', ' ')} lookup.`
      : "I couldn't find matching information in the retrieved results.";
  }

  const emailFindings = analysis.findings.filter(({ tool }) => tool === 'gmail_search');
  const calendarFindings = analysis.findings.filter(({ tool }) => tool === 'calendar_lookup');
  const opening = emailFindings.length
    ? `I found ${emailFindings.length} email${emailFindings.length === 1 ? '' : 's'} relevant to your request.`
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

function describeCrossSourceResult(
  scope: ContextualAnalysis['retrievalScope'][number],
  findings: ContextualFinding[],
) {
  const isGmail = scope.tool === 'gmail_search';
  const source = isGmail ? 'Gmail' : 'Calendar';
  const failedStatuses = new Set([
    'failed', 'authentication_required', 'unauthorized', 'invalid_arguments',
  ]);
  if (failedStatuses.has(scope.status)) {
    const reason = scope.status === 'invalid_arguments'
      ? 'the lookup was not run because its arguments failed validation'
      : scope.status === 'authentication_required'
        ? 'the Google connection needs attention'
        : scope.status === 'unauthorized'
          ? 'the connected account does not have permission for this lookup'
          : 'the lookup could not be completed';
    return `${source}: ${reason}${scope.errorCode ? ` (${scope.errorCode})` : ''}.`;
  }

  const period = isGmail ? '' : describeCalendarPeriod(scope.query);
  if (findings.length === 0) {
    const incomplete = scope.status === 'partial'
      ? ' Some retrieved items were available, but the lookup was incomplete.'
      : '';
    const rawCountNote = isGmail && scope.retrievedCount > 0
      ? ` No relevant emails were found among ${scope.retrievedCount} retrieved message${scope.retrievedCount === 1 ? '' : 's'}.`
      : '';
    return isGmail
      ? `Gmail: no relevant emails were found.${rawCountNote}${incomplete}`
      : scope.retrievedCount > 0
        ? `Calendar: no relevant events were found among ${scope.retrievedCount} retrieved event${scope.retrievedCount === 1 ? '' : 's'} ${period || 'in the requested period'}.${incomplete}`
        : `Calendar: no events were found ${period || 'in the requested period'}.${incomplete}`;
  }

  const items = findings.slice(0, 3).map((finding) => {
    const label = finding.subject ?? (isGmail ? 'Email without a subject' : 'Untitled event');
    const date = isGmail
      ? finding.receivedAt
      : finding.event?.localStart ?? finding.event?.start;
    return `“${label}”${date ? ` (${date})` : ''}`;
  });
  const more = findings.length > items.length ? `, and ${findings.length - items.length} more` : '';
  const incomplete = scope.status === 'partial'
    ? ' The lookup was incomplete, so these results may not be exhaustive.'
    : '';
  return `${source}: ${findings.length} relevant ${isGmail ? 'email' : 'calendar event'}${findings.length === 1 ? '' : 's'} found${period ? ` ${period}` : ''}: ${items.join(', ')}${more}.${incomplete}`;
}

function describeCalendarPeriod(query: unknown) {
  if (!isRecord(query)) return '';
  if (typeof query.startDate === 'string') {
    const end = typeof query.endDate === 'string' && query.endDate !== query.startDate
      ? ` through ${query.endDate}`
      : '';
    return `in the requested period (${query.startDate}${end})`;
  }
  return typeof query.period === 'string'
    ? `in the requested ${query.period.replaceAll('_', ' ')} period`
    : '';
}

function formatSchedulingDate(value: string) {
  const [year, month, day] = value.split('-').map(Number);
  return new Intl.DateTimeFormat('en', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year!, month! - 1, day!, 12)));
}

function formatSchedulingTime(value: string) {
  const [hour, minute] = value.split(':').map(Number);
  const suffix = hour! < 12 ? 'AM' : 'PM';
  const hour12 = hour! % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

function createSchedulingFallback(data: Record<string, unknown>, timeZone: string) {
  const retrieval = isRecord(data.retrieval) ? data.retrieval : {};
  const period = isRecord(data.period) ? data.period : {};
  const query = isRecord(data.query) ? data.query : {};
  const historicalStatus = retrieval.historicalStatus;
  const availabilityStatus = retrieval.availabilityStatus;
  const start = typeof period.start === 'string' ? period.start : undefined;
  const end = typeof period.end === 'string' ? period.end : undefined;
  const periodText = start && end
    ? ` for ${formatSchedulingDate(start)} through ${formatSchedulingDate(end)}`
    : '';
  const availabilityFailed = availabilityStatus === 'failed';
  const lines = [
    `${availabilityFailed ? 'I attempted to check' : 'I checked'} your calendar${periodText} (${timeZone}).`,
  ];

  if (historicalStatus === 'failed') {
    const error = isRecord(retrieval.historicalError) &&
      typeof retrieval.historicalError.code === 'string'
      ? ` (${retrieval.historicalError.code})`
      : '';
    lines.push(`The historical meeting lookup failed${error}, so I couldn't establish a past meeting pattern.`);
  } else {
    const historyCount = typeof data.historicalEventCount === 'number'
      ? data.historicalEventCount
      : 0;
    const lastMeeting = isRecord(data.lastMeeting) ? data.lastMeeting : undefined;
    if (historyCount === 0) {
      lines.push('I found no matching past meetings, so I could not verify a usual meeting time or duration.');
    } else {
      const lastStart = typeof lastMeeting?.start === 'string' ? lastMeeting.start : undefined;
      const localLastStart = lastStart && !/^\d{4}-\d{2}-\d{2}$/.test(lastStart)
        ? new Intl.DateTimeFormat('en', {
            dateStyle: 'long',
            timeStyle: 'short',
            timeZone,
          }).format(new Date(lastStart))
        : lastStart
          ? formatSchedulingDate(lastStart)
          : undefined;
      const title = typeof lastMeeting?.summary === 'string' ? ` "${lastMeeting.summary}"` : '';
      lines.push(
        `I found ${historyCount} past matching calendar occurrence${historyCount === 1 ? '' : 's'}${localLastStart ? `; the most recent${title} was ${localLastStart}` : ''}.`,
      );
      const commonTimes = Array.isArray(data.mostFrequentStartTimes)
        ? data.mostFrequentStartTimes.filter((value): value is string => typeof value === 'string')
        : [];
      if (commonTimes.length) {
        lines.push(`The most frequent historical start time${commonTimes.length === 1 ? ' was' : 's were'} ${commonTimes.map(formatSchedulingTime).join(', ')} (${timeZone}).`);
      }
    }
  }

  if (availabilityStatus === 'failed') {
    const error = isRecord(retrieval.availabilityError) &&
      typeof retrieval.availabilityError.code === 'string'
      ? ` (${retrieval.availabilityError.code})`
      : '';
    lines.push(`The lookup for existing commitments during that period failed${error}, so I can't confirm conflict-free times.`);
    return lines.join('\n\n');
  }

  const observedDuration = typeof data.observedDurationMinutes === 'number'
    ? data.observedDurationMinutes
    : undefined;
  const requestedDuration = typeof data.requestedDurationMinutes === 'number'
    ? data.requestedDurationMinutes
    : undefined;
  const duration = requestedDuration ?? observedDuration;
  const durationEvidence = data.durationEvidence === 'repeated_pattern'
    ? 'a repeated historical pattern'
    : 'one historical meeting';
  const durationSampleCount = typeof data.durationSampleCount === 'number'
    ? data.durationSampleCount
    : 1;
  const slots = Array.isArray(data.candidateSlots)
    ? data.candidateSlots.filter(isRecord)
    : [];
  const conflicts = Array.isArray(data.conflicts)
    ? data.conflicts.filter(isRecord)
    : [];

  if (duration === undefined) {
    const limitation = typeof data.durationLimitation === 'string'
      ? data.durationLimitation
      : 'I need the meeting duration to verify that a proposed time does not overlap your commitments.';
    lines.push(`${limitation} How long should the session be?`);
    return lines.join('\n\n');
  }

  if (conflicts.length > 0) {
    const conflictLines = conflicts.slice(0, 4).map((conflict) => {
      const date = typeof conflict.date === 'string'
        ? formatSchedulingDate(conflict.date)
        : 'That day';
      const time = typeof conflict.preferredTime === 'string'
        ? formatSchedulingTime(conflict.preferredTime)
        : 'your preferred time';
      const event = typeof conflict.event === 'string' ? ` with "${conflict.event}"` : '';
      return `${date} at ${time}${event}`;
    });
    lines.push(`Your preferred time conflicts with existing commitments on ${conflictLines.join('; ')}.`);
  }

  const preferredTime = typeof query.preferredTime === 'string'
    ? query.preferredTime
    : typeof data.preferredTime === 'string'
      ? data.preferredTime
      : undefined;
  const preferredDate = typeof query.availabilityStartDate === 'string'
    ? query.availabilityStartDate
    : start;
  if (preferredTime && preferredDate) {
    const preferredConflict = conflicts.some((conflict) =>
      conflict.date === preferredDate && conflict.preferredTime === preferredTime);
    const preferredSlotAvailable = slots.some((slot) =>
      slot.date === preferredDate && slot.time === preferredTime);
    if (preferredConflict) {
      lines.push(`The proposed time, ${formatSchedulingDate(preferredDate)} at ${formatSchedulingTime(preferredTime)}, conflicts with a recorded calendar event.`);
    } else if (preferredSlotAvailable) {
      lines.push(`The proposed time, ${formatSchedulingDate(preferredDate)} at ${formatSchedulingTime(preferredTime)}, has no recorded calendar conflict. This does not confirm the customer's availability.`);
    }
  }

  if (slots.length === 0) {
    lines.push(`I couldn't find a conflict-free slot matching your preference for a ${duration}-minute session in that period.`);
    return lines.join('\n\n');
  }

  const durationSummary = requestedDuration !== undefined
    ? `I used the requested ${duration}-minute duration`
    : `I used a ${duration}-minute duration from ${durationEvidence} (${durationSampleCount} occurrence${durationSampleCount === 1 ? '' : 's'})`;
  lines.push(`${durationSummary}; candidate times below don't overlap recorded calendar events.`);
  lines.push('Available options:');
  for (const slot of slots.slice(0, 5)) {
    if (typeof slot.date !== 'string' || typeof slot.time !== 'string') continue;
    lines.push(`- ${formatSchedulingDate(slot.date)} at ${formatSchedulingTime(slot.time)}`);
  }
  lines.push('This checks your calendar only; it does not confirm the other attendees are available. Would you like me to schedule one of these times?');
  return lines.join('\n\n');
}
