import type { MemoryRecord } from '../memory/memory.service.js';

export type IntentCategory =
  | 'calendar_lookup'
  | 'calendar_scheduling'
  | 'calendar_event_details'
  | 'birthday_lookup'
  | 'gmail_search'
  | 'memory_search'
  | 'direct_conversation'
  | 'follow_up';

export type ExtractedEntity = {
  original: string;
  kind: 'person' | 'organization' | 'event' | 'date' | 'location' | 'unknown';
  candidates: Array<{ value: string; confidence: number; evidence: string }>;
  resolved?: string;
  confidence: number;
  confirmationRequired: boolean;
};

export type IntelligenceDecision = {
  normalizedMessage: string;
  intent: IntentCategory;
  tools: string[];
  entities: ExtractedEntity[];
  requestedPerson?: string;
  timeExpressions: string[];
  searchTerms: string[];
  confidence: number;
  clarificationRequired: boolean;
  clarification?: string;
  reasoning: string;
};

export type RetrievalCandidate = {
  value: unknown;
  score: number;
  evidence: string[];
  relevance?:
    | 'direct_match'
    | 'strong_contextual_match'
    | 'related_mention'
    | 'weak_mention'
    | 'unrelated';
};

const ALIASES: Record<string, string[]> = {
  mary: ['maryam', 'mariam', 'marriam', 'meryam'],
  maryam: ['maryam', 'mariam', 'marriam', 'mary', 'meryam'],
  madam: ['maryam', 'mariam', 'marriam', 'mary'],
};

const SEARCH_STOP_WORDS = new Set([
  'about', 'after', 'anything', 'before', 'check', 'email', 'emails', 'find',
  'from', 'gmail', 'have', 'inbox', 'look', 'mail', 'me', 'message', 'messages',
  'recent', 'recently', 'search', 'send', 'sent', 'show', 'tell', 'that', 'the',
  'sender', 'someone', 'somebody', 'this', 'today', 'what', 'when', 'where',
  'which', 'who', 'with', 'review', 'analyze', 'analyse', 'identify', 'summarize',
  'summarise', 'explain', 'rank', 'highlight', 'connect', 'related', 'messages',
  'message', 'notifications', 'notification', 'last', 'days', 'day', 'month',
  'months', 'week', 'weeks', 'important', 'findings', 'email', 'emails',
  'i', 'if', 'is', 'it', 'are', 'be', 'can', 'do', 'for', 'in', 'of', 'on',
  'or', 'so', 'than', 'there', 'you',
]);
const GENERIC_PERSON_WORDS = new Set(['anyone', 'person', 'sender', 'somebody', 'someone', 'this', 'user']);

function normalize(value: string) {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(bday|birth day)\b/g, 'birthday')
    .replace(/\b(paymant|peyment)\b/g, 'payment')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractRequestedPerson(message: string) {
  const genericEntityWords = new Set([
    'appointment', 'calendar', 'email', 'event', 'gmail', 'inbox', 'meeting',
    'message', 'newsletter', 'notification', 'recent', 'upcoming',
  ]);
  const patterns: Array<{ pattern: RegExp; oneWordPerson: boolean }> = [
    { pattern: /\b(?:related to|connected to|involving|mentioning|discussing|about|regarding)\s+(.+?)(?=\s+(?:and\s+(?:tell|let|show|explain)|tell\s+me|what\s+it|when\s+was|whether|if)\b|[?.!,]|$)/, oneWordPerson: false },
    { pattern: /\b(?:from|by)\s+(.+?)(?=\s+(?:and|about|with|regarding|recently|today|yesterday|last|this|tell|find|search|check|look|show)\b|[?.!,]|$)/, oneWordPerson: true },
    { pattern: /\b(?:did|has|have)\s+(.+?)\s+(?:send|email|share|invite|write)\b/, oneWordPerson: true },
  ];
  for (const { pattern, oneWordPerson } of patterns) {
    const match = pattern.exec(message.toLowerCase());
    const candidate = match?.[1]
      ?.replace(/\b(?:me|my|an?|the)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const words = candidate?.split(' ') ?? [];
    if (
      candidate &&
      candidate.length <= 80 &&
      words.length <= 4 &&
      (words.length > 1 || oneWordPerson) &&
      !words.some((word) =>
        GENERIC_PERSON_WORDS.has(word) || genericEntityWords.has(word.toLowerCase()))
    ) {
      return candidate;
    }
  }
  return undefined;
}

function levenshtein(a: string, b: string) {
  const rows = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = rows[0];
    rows[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const current = rows[j];
      rows[j] = Math.min(rows[j] + 1, rows[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return rows[b.length];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function strings(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function containsPhrase(text: string, phrase: string) {
  const words = normalize(text).split(' ').filter(Boolean);
  const phraseWords = normalize(phrase).split(' ').filter(Boolean);
  if (phraseWords.length === 0 || phraseWords.some((word) => SEARCH_STOP_WORDS.has(word))) return false;
  return words.some((_, index) =>
    phraseWords.every((word, offset) => words[index + offset] === word));
}

export function fuzzySimilarity(a: string, b: string) {
  const left = normalize(a);
  const right = normalize(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const knownVariantPairs = [
    ['marriam', 'maryam'], ['mariam', 'maryam'], ['meryam', 'maryam'],
    ['mary', 'maryam'], ['madam', 'maryam'],
  ];
  if (knownVariantPairs.some(([a, b]) => (left === a && right === b) || (left === b && right === a))) {
    return 0.91;
  }
  const distance = levenshtein(left, right);
  return 1 - distance / Math.max(left.length, right.length);
}

export class IntelligenceService {
  understand(message: string, memory: MemoryRecord[] = []): IntelligenceDecision {
    const normalizedMessage = normalize(message);
    const lower = normalizedMessage;
    const timeExpressions = ['today', 'tomorrow', 'next week', 'this week', 'tonight', 'yesterday']
      .filter((expression) => lower.includes(expression));

    const tools: string[] = [];
    let intent: IntentCategory = 'direct_conversation';
    const emailSource = /\b(in my|from my|on my)?\s*(emails?|gmail|inbox|messages?)\b/.test(lower) ||
      /\bemail invitation(s)?\b|\binvitations?\b|\bdid anyone (send|email)\b/.test(lower) ||
      /\b(?:did|has|have)\b.{0,80}\b(?:send|email|share|invite|write)\b/.test(lower);
    const calendarSource = /\b(on my|in my)?\s*calendar\b/.test(lower);
    const calendarScheduling = /\b(?:schedule|arrange|set up|book|plan)\b.{0,100}\b(?:meeting|session|appointment|event)\b|\b(?:meeting|session)\b.{0,80}\b(?:next week|tomorrow|this week|schedule|arrange|book)\b/i
      .test(message);
    const asksPersonalSchedule = /\b(what|which|do i have|am i)\b.*\b(meetings?|appointments?|events?|schedule)\b/.test(lower);
    const explicitBirthday = /\bbirthday\b|\bbday\b/.test(lower);

    if (emailSource) {
      intent = 'gmail_search';
      tools.push('gmail_search');
      if (calendarSource) tools.push('calendar_lookup');
    } else if (calendarScheduling && calendarSource) {
      intent = 'calendar_scheduling';
      tools.push('calendar_scheduling_lookup');
    } else if (explicitBirthday) {
      intent = 'birthday_lookup';
      tools.push('calendar_lookup');
    } else if (calendarSource || asksPersonalSchedule) {
      intent = 'calendar_lookup';
      tools.push('calendar_lookup');
    } else if (/\bremember\b|\bmemory\b|what do you know about/.test(lower)) {
      intent = 'memory_search';
      tools.push('memory_search');
    }

    const entities = this.extractEntities(lower, memory, message);
    const searchTerms = this.buildSearchTerms(lower, entities);
    const requestedPerson = extractRequestedPerson(lower);
    if (requestedPerson) {
      if (!entities.some((entity) =>
        entity.kind === 'person' && normalize(entity.original) === normalize(requestedPerson))) {
        entities.push({
          original: requestedPerson,
          kind: 'person',
          candidates: [{
            value: requestedPerson,
            confidence: 0.85,
            evidence: 'named person in the user request',
          }],
          resolved: requestedPerson,
          confidence: 0.85,
          confirmationRequired: false,
        });
      }
      for (const term of requestedPerson.split(' ')) {
        if (term.length >= 3 && !searchTerms.includes(term)) searchTerms.unshift(term);
      }
      searchTerms.splice(12);
    }

    let confidence = intent === 'direct_conversation' ? 0.99 : intent === 'calendar_lookup' || intent === 'calendar_scheduling' || intent === 'gmail_search' || intent === 'birthday_lookup' || intent === 'memory_search' ? 0.92 : 0.72;
    if (entities.length > 0) {
      confidence = Math.max(confidence, 0.74 + entities.reduce((sum, entity) => sum + entity.confidence, 0) / 20);
    }
    confidence = Math.min(confidence, 0.99);

    const ambiguous = entities.filter((entity) => entity.confirmationRequired);
    const clarificationRequired = ambiguous.length > 0 && ambiguous.some((entity) => entity.candidates.length > 1);
    const clarification = clarificationRequired
      ? `Did you mean ${ambiguous[0].candidates.slice(0, 3).map((candidate) => candidate.value).join(' or ')}?`
      : undefined;

    return {
      normalizedMessage,
      intent,
      tools,
      entities,
      ...(requestedPerson ? { requestedPerson } : {}),
      timeExpressions,
      searchTerms,
      confidence,
      clarificationRequired,
      clarification,
      reasoning: intent === 'direct_conversation'
        ? 'No external integration appears necessary.'
        : `Detected ${intent} with bounded backend retrieval.`,
    };
  }

  private extractEntities(message: string, memory: MemoryRecord[], originalMessage = message) {
    const entities: ExtractedEntity[] = [];
    const knownNames = new Set<string>();
    for (const record of memory) {
      for (const match of record.factText.matchAll(/\b([A-Z][a-z]+(?:[- ][A-Z][a-z]+)*)\b/g)) {
        knownNames.add(match[1]);
      }
    }

    const words = message.split(' ').filter((word) => word.length >= 3);
    const stop = new Set(['about', 'have', 'that', 'email', 'gmail', 'what', 'when', 'with', 'from', 'sent', 'birthday', 'calendar', 'please', 'find']);
    for (const word of words) {
      const normalizedWord = normalize(word);
      if (stop.has(normalizedWord) || /^\d/.test(word)) continue;

      const candidates: Array<{ value: string; confidence: number; evidence: string }> = [];
      for (const [alias, names] of Object.entries(ALIASES)) {
        if (normalizedWord === alias || fuzzySimilarity(normalizedWord, alias) >= 0.72) {
          for (const name of names) candidates.push({ value: name, confidence: fuzzySimilarity(normalizedWord, name), evidence: `name or alias match for ${word}` });
        }
      }
      for (const known of knownNames) {
        const score = fuzzySimilarity(normalizedWord, known.toLowerCase());
        if (score >= 0.72) candidates.push({ value: known, confidence: score, evidence: 'matches established memory context' });
      }

      candidates.sort((a, b) => b.confidence - a.confidence);
      const unique = candidates.filter((candidate, index) => candidates.findIndex((item) => item.value === candidate.value) === index);
      if (unique.length > 0) {
        const strong = unique[0];
        entities.push({
          original: word,
          kind: 'person',
          candidates: unique.slice(0, 5),
          resolved: unique.length === 1 || strong.confidence >= 0.9 ? strong.value : undefined,
          confidence: strong.confidence,
          confirmationRequired: unique.length > 1 && strong.confidence < 0.92,
        });
      }
    }

    const requestStopWords = new Set([
      'analyze', 'analyse', 'check', 'connect', 'did', 'explain', 'find',
      'have', 'hello', 'hey', 'highlight', 'how', 'identify', 'look', 'please',
      'rank', 'recent', 'review', 'search', 'show', 'summarize', 'summarise',
      'tell', 'what', 'when', 'where', 'which', 'who', 'would',
      'a', 'an', 'and', 'are', 'as', 'be', 'can', 'do', 'for', 'i', 'if',
      'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'so', 'than',
      'the', 'there', 'this', 'to', 'we', 'you',
    ]);
    const capitalized = originalMessage.matchAll(/\b[A-Z][\p{L}\d&.-]*(?:\s+[A-Z][\p{L}\d&.-]*){0,2}\b/gu);
    for (const match of capitalized) {
      const original = match[0].trim();
      const normalized = normalize(original);
      if (
        !normalized ||
        normalized.split(' ').some((word) => requestStopWords.has(word)) ||
        entities.some((entity) =>
          normalize(entity.original) === normalized ||
          normalized.split(' ').every((word) => normalize(entity.original).split(' ').includes(word)))
      ) {
        continue;
      }
      entities.push({
        original,
        kind: 'unknown',
        candidates: [{ value: original, confidence: 0.6, evidence: 'capitalized entity named in the user request' }],
        confidence: 0.6,
        confirmationRequired: false,
      });
    }

    return entities;
  }

  private buildSearchTerms(message: string, entities: ExtractedEntity[]) {
    const terms = new Set<string>();
    if (/birthday/.test(message)) {
      terms.add('birthday');
      for (const entity of entities) {
        terms.add(entity.original);
        for (const candidate of entity.candidates) terms.add(candidate.value);
      }
    }

    const words = message.split(' ').filter((word) => word.length >= 4);
    for (const word of words) {
      if (!SEARCH_STOP_WORDS.has(word) && !/^(please|calendar|birthday)$/.test(word)) {
        terms.add(word);
      }
    }
    return [...terms].slice(0, 12);
  }

  rankCalendarEvents(events: unknown[], decision: IntelligenceDecision): RetrievalCandidate[] {
    return this.rankResults(events, [
      ...decision.searchTerms,
      ...decision.entities.flatMap((entity) => entity.candidates.map((candidate) => candidate.value)),
    ]);
  }

  rankGmailResults(
    messages: unknown[],
    decision: IntelligenceDecision,
    requestedTopics: string[] = [],
    requestedEntities: string[] = [],
  ): RetrievalCandidate[] {
    const requestedPerson = normalize(decision.requestedPerson ?? '');
    const personTokens = requestedPerson.split(' ').filter(Boolean);
    const topics = [...new Set(requestedTopics.map(normalize).filter(Boolean))];
    const entities = [...new Set([
      ...decision.entities.flatMap((entity) => [
        normalize(entity.original),
        ...(entity.resolved ? [normalize(entity.resolved)] : []),
        ...entity.candidates
          .filter((candidate) => candidate.confidence >= 0.88)
          .map((candidate) => normalize(candidate.value)),
      ]),
      ...requestedEntities.map(normalize),
    ].filter((entity) => entity.length >= 3 && !SEARCH_STOP_WORDS.has(entity)))];
    const terms = [...new Set(decision.searchTerms.map(normalize).filter((term) =>
      term.length >= 3 && !SEARCH_STOP_WORDS.has(term)))];

    return messages.map((value) => {
        const message = value && typeof value === 'object'
          ? value as Record<string, unknown>
          : {};
        const subject = normalize(typeof message.subject === 'string' ? message.subject : '');
        const sender = normalize(typeof message.from === 'string' ? message.from : '');
        const recipient = normalize(typeof message.to === 'string' ? message.to : '');
        const body = normalize([
          typeof message.snippet === 'string' ? message.snippet : '',
          typeof message.body === 'string' ? message.body : '',
        ].join(' '));
        const messageText = `${subject} ${sender} ${recipient} ${body}`;
        const messageInterpretation = message.interpretation &&
          typeof message.interpretation === 'object'
          ? message.interpretation as Record<string, unknown>
          : {};
        const initiator = messageInterpretation.humanInitiator &&
          typeof messageInterpretation.humanInitiator === 'object'
          ? messageInterpretation.humanInitiator as Record<string, unknown>
          : undefined;
        const initiatorText = normalize([
          typeof initiator?.name === 'string' ? initiator.name : '',
          typeof initiator?.email === 'string' ? initiator.email : '',
        ].join(' '));
        const allPersonTokensPresent = (value: string) =>
            personTokens.length > 0 && personTokens.every((personToken) =>
              value.split(' ').some((token) =>
                token === personToken ||
                (personToken.length >= 5 && token.length >= 5 &&
                  fuzzySimilarity(personToken, token) >= 0.88)));
        const directMatch = Boolean(requestedPerson && allPersonTokensPresent(sender));
        const strongContextualMatch = Boolean(
            requestedPerson &&
            (allPersonTokensPresent(initiatorText) || allPersonTokensPresent(recipient)),
        );
        const entitySubjectMatches = entities.filter((entity) =>
          containsPhrase(subject, entity) || containsPhrase(sender, entity));
        const entityBodyMatches = entities.filter((entity) => containsPhrase(body, entity));
        const topicSubjectMatches = topics.filter((topic) => containsPhrase(subject, topic));
        const topicBodyMatches = topics.filter((topic) => containsPhrase(body, topic));
        const matchedTerms = terms.filter((term) =>
          messageText.split(' ').includes(term));
        const personMentioned = Boolean(
          requestedPerson &&
          (allPersonTokensPresent(`${subject} ${body}`) ||
            containsPhrase(subject, requestedPerson) ||
            containsPhrase(body, requestedPerson)),
        );
        const interpretation = isRecord(message.interpretation) ? message.interpretation : {};
        const eventEvidence = strings(interpretation.eventEvidence);
        const responseEvidence = strings(interpretation.responseEvidence);
        const commitmentSignal = /\b(?:deadline|due\s+(?:on|by)|task\s+(?:is|to)|please\s+(?:prepare|complete|submit|review|bring|send|confirm)|you\s+(?:must|need to|are expected to)|(?:i|we)\s+(?:will|shall)|we agreed|committed to)\b/i
          .test(`${subject} ${body}`);
        const crossSourceRequest = decision.tools.includes('gmail_search') &&
          decision.tools.includes('calendar_lookup');
        const hasCrossSourceEvidence =
          interpretation.eventOrInvitation === true ||
          eventEvidence.length > 0 ||
          responseEvidence.length > 0 ||
          commitmentSignal;
        const relevance: NonNullable<RetrievalCandidate['relevance']> = crossSourceRequest &&
            !hasCrossSourceEvidence
          ? 'unrelated'
          : directMatch ||
            entitySubjectMatches.length > 0 ||
            topicSubjectMatches.length > 0
          ? 'direct_match'
          : strongContextualMatch || entityBodyMatches.length > 0 || topicBodyMatches.length > 0
            ? 'strong_contextual_match'
            : crossSourceRequest && hasCrossSourceEvidence
              ? 'related_mention'
              : personMentioned || matchedTerms.length >= 2
              ? 'related_mention'
              : matchedTerms.length === 1
                ? 'weak_mention'
                : 'unrelated';
        const relevanceEvidence = [
          ...(crossSourceRequest && !hasCrossSourceEvidence
            ? ['message contains no meeting, response, deadline, task, or commitment evidence for the cross-source request']
            : []),
          ...(directMatch ? ['requested person matches the message sender'] : []),
          ...(strongContextualMatch
            ? [allPersonTokensPresent(initiatorText)
              ? 'message metadata identifies the requested person as the human initiator'
              : 'message recipient metadata matches the requested person']
            : []),
          ...entitySubjectMatches.map((entity) => `message subject or sender contains requested entity: ${entity}`),
          ...entityBodyMatches.map((entity) => `message content contains requested entity: ${entity}`),
          ...topicSubjectMatches.map((topic) => `subject contains requested topic: ${topic}`),
          ...topicBodyMatches.map((topic) => `message content contains requested topic: ${topic}`),
          ...(personMentioned && !directMatch && !strongContextualMatch
            ? ['requested person is mentioned in the subject or message content']
            : []),
          ...matchedTerms.map((term) => `message text matches requested search term: ${term}`),
        ];
        const explicitlyUrgent =
          messageInterpretation.urgency === 'explicitly_urgent';
        const relevanceScore = crossSourceRequest && !hasCrossSourceEvidence
          ? 0
          : directMatch
          ? 100
          : entitySubjectMatches.length > 0
            ? 90 + entitySubjectMatches.length
            : topicSubjectMatches.length > 0
              ? 80 + topicSubjectMatches.length
              : strongContextualMatch
                ? 70
                : entityBodyMatches.length > 0
                  ? 65 + entityBodyMatches.length
                : topicBodyMatches.length > 0
                  ? 60 + topicBodyMatches.length
                  : personMentioned
                    ? 45
                    : matchedTerms.length >= 2
                      ? 30 + matchedTerms.length
                      : crossSourceRequest && hasCrossSourceEvidence
                        ? 25
                        : matchedTerms.length === 1
                        ? 10
                        : 0;
        const evidence = [
          ...relevanceEvidence,
          ...(explicitlyUrgent ? ['explicitly urgent'] : []),
        ];
        return {
          value,
          score: relevanceScore + (explicitlyUrgent ? 1 : 0),
          evidence,
          relevance,
        };
      })
      .sort((left, right) => {
        const scoreDifference = right.score - left.score;
        if (scoreDifference !== 0) return scoreDifference;
        const leftMessage = left.value && typeof left.value === 'object'
          ? left.value as Record<string, unknown>
          : {};
        const rightMessage = right.value && typeof right.value === 'object'
          ? right.value as Record<string, unknown>
          : {};
        const leftDate = Number(leftMessage.internalDate) || 0;
        const rightDate = Number(rightMessage.internalDate) || 0;
        return rightDate - leftDate;
      });
  }

  private rankResults(values: unknown[], terms: string[]): RetrievalCandidate[] {
    const candidates = values.map((value) => {
      const text = JSON.stringify(value).toLowerCase();
      let score = 0;
      const evidence: string[] = [];
      for (const term of new Set(terms.map(normalize).filter(Boolean))) {
        if (text.includes(term)) {
          score += 1;
          evidence.push(`contains ${term}`);
        }
        const fragments = term.split(' ');
        for (const fragment of fragments) {
          if (fragment.length >= 4 && text.includes(fragment)) {
            score += 0.25;
          }
        }
      }
      return { value, score, evidence };
    });
    return candidates.sort((a, b) => b.score - a.score);
  }
}
