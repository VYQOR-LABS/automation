import type { MemoryRecord } from '../memory/memory.service.js';
import { extractDurationMinutes, isMeetingTimeProposal } from '../ai/booking-fields.js';

export type IntentCategory =
  | 'calendar_lookup'
  | 'calendar_availability'
  | 'calendar_scheduling'
  | 'calendar_event_details'
  | 'birthday_lookup'
  | 'gmail_search'
  | 'memory_search'
  | 'direct_conversation'
  | 'follow_up';

export type CustomerIntentCategory =
  | 'availability_booking'
  | 'information_lookup'
  | 'general'
  | 'out_of_scope_sensitive';

export type CustomerIntent =
  | 'sales_enquiry'
  | 'pricing_question'
  | 'demo_or_meeting_request'
  | 'availability_question'
  | 'existing_client_support'
  | 'payment_or_invoice_follow_up'
  | 'project_status_or_deadline'
  | 'contact_request'
  | 'complaint'
  | 'greeting_or_presence_check'
  | 'thanks_or_acknowledgement'
  | 'resend_link_or_file'
  | 'general_services_question'
  | 'unclear';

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
  customerIntent: CustomerIntentCategory;
  customerIntents: CustomerIntent[];
  projectStatusRequest: boolean;
  projectName?: string;
  tools: string[];
  googleLookupSuppressed: boolean;
  entities: ExtractedEntity[];
  requestedPerson?: string;
  booking?: {
    attendee: 'authenticated_owner';
    dateExpression?: string;
    timePreference?: 'morning' | 'afternoon' | 'evening';
    preferredTime?: string;
    durationMinutes?: number;
  };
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

const CUSTOMER_INTENT_PATTERNS: Array<[CustomerIntent, RegExp]> = [
  ['payment_or_invoice_follow_up', /\b(?:payment|paid|invoice|receipt|bill|transaction|transfer|refund|double charge|charged twice|M-Pesa)\b/i],
  ['project_status_or_deadline', /\b(?:status|progress|project update|deadline|due date|delivery date|go[- ]live|handover)\b/i],
  ['complaint', /\b(?:third time|still waiting|not acceptable|unhappy|upset|disappointed|complain|complaint|passed around|not shown up|disappointed|double charge|charged twice|someone is using|unrecognized sales|lost (?:two|three|four|five|[2-9]) customers?|keeps? (?:logging|signing) me out)\b/i],
  ['pricing_question', /\b(?:how much|price|pricing|cost|quote|quotation|budget|per month|what did you charge)\b/i],
  ['availability_question', /\b(?:are|is|am)\s+(?:you|we|the team|wilfred)\s+(?:free|available|open)\b|\b(?:free|available|open)\b.{0,32}\b(?:today|tomorrow|tonight|on|at|this|next|morning|afternoon|evening)\b|\b(?:any|some|available)\s+(?:free\s+time|time\s+)?slots?\b|\b(?:any|some)\s+free\s+time\b|\b(?:available times?|availability|time slots?)\b|\bwhen is \w+ available\b|\b(?:attend|join|make it)\b.{0,60}\b(?:meeting|appointment|event)\b|\b(?:held|booked|reserved|confirmed)\b.{0,50}\b(?:slot|time|meeting|appointment)\b/i],
  ['demo_or_meeting_request', /\b(?:demo|demonstration|show me how|come and show|come show|meet(?:ing)?|session|consultation|appointment|slot|schedule|book(?:\s+a)?|set up a call|arrange a call|come (?:physically )?to (?:install|set up|set (?:it|the system) up)|(?:install|set up) (?:the )?(?:system|shop|outlet)|on[- ]site|in[- ]person visit|send someone to)\b/i],
  ['existing_client_support', /\b(?:support|not working|doesn't work|does not work|issue|problem|bug|error|fix this|help with my|password|reset|expiry alerts?|batch numbers?|sales data safe|security|data safe|someone is using|unrecognized sales|keeps? (?:logging|signing) me out|logs? me out|crash(?:es|ing)?|lost (?:two|three|four|five|[2-9]) customers?)\b/i],
  ['contact_request', /\b(?:contact|phone number|email address|speak to|talk to|call me|please call|callback|call someone|reach (?:the )?team|talk with (?:the )?team)\b/i],
  ['resend_link_or_file', /\b(?:resend|brochure|invoice from|send (?:me )?(?:the )?(?:link|file|document|attachment|invoice|quotation|brochure) again|send it again|link again|file again)\b/i],
  ['greeting_or_presence_check', /\b(?:hi|hello|hey|good morning|good afternoon|good evening)\b|\bare you there\b/i],
  ['thanks_or_acknowledgement', /\b(?:thanks|thank you|much appreciated|got it|understood|i will get back to you)\b/i],
  ['general_services_question', /\b(?:what do you (?:sell|do|offer)|what services|do you (?:develop|build|make|work with)|do you work with|can you build|can you develop)\b/i],
  ['sales_enquiry', /\b(?:interested in|looking for|switch(?:ing)? to|need a|want a|we need|our business needs|looking to|add(?:ing)? (?:a )?(?:second|another) (?:shop|store|outlet|branch)|expand(?:ing)?)\b|\b(?:POS|point of sale|website|web app|e-commerce|ERP)\b/i],
];

export function detectCustomerIntents(message: string): CustomerIntent[] {
  const detected = CUSTOMER_INTENT_PATTERNS.flatMap(([intent, pattern]) => {
    const match = pattern.exec(message);
    return match?.index === undefined ? [] : [{ intent, index: match.index }];
  });
  if (isMeetingTimeProposal(message)) {
    detected.push({ intent: 'demo_or_meeting_request', index: 0 });
  }
  detected.sort((left, right) => left.index - right.index);
  return detected.length ? detected.map(({ intent }) => intent) : ['unclear'];
}

export function hasNonSchedulingCustomerIntent(intents: CustomerIntent[]) {
  return intents.some((intent) => ![
    'demo_or_meeting_request',
    'availability_question',
    'unclear',
  ].includes(intent));
}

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

function extractProjectName(message: string) {
  const match = /\b(?:status|progress|updates?|update)\s+(?:of|for|on)\s+(?:the\s+)?([a-z0-9][a-z0-9_-]*(?:\s+[a-z0-9][a-z0-9_-]*){0,2})\s+project\b/i
    .exec(message);
  return match?.[1]?.trim();
}

function extractRequestedPerson(message: string) {
  const genericEntityWords = new Set([
    'appointment', 'calendar', 'email', 'event', 'gmail', 'inbox', 'meeting',
    'message', 'newsletter', 'notification', 'recent', 'upcoming',
  ]);
  const patterns: Array<{ pattern: RegExp; oneWordPerson: boolean }> = [
    { pattern: /\b(?:when\s+is|when\s+will)\s+(.+?)\s+(?:available|free|open)\b/, oneWordPerson: true },
    { pattern: /\b(?:is|are|was|will|would)\s+(.+?)\s+(?:available|free|open)\b/, oneWordPerson: true },
    { pattern: /\b(?:can|could)\s+(.+?)\s+(?:attend|join|make\s+it)\b/, oneWordPerson: true },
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
      !words.some((word) => ['any', 'i', 'me', 'my', 'our', 'there', 'time', 'we', 'you'].includes(word)) &&
      !words.some((word) =>
        GENERIC_PERSON_WORDS.has(word) || genericEntityWords.has(word.toLowerCase()))
    ) {
      return candidate;
    }
  }
  return undefined;
}

function extractTimeExpressions(message: string) {
  const patterns = [
    /\bbetween\s+(?:\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?|noon|midnight)\s+and\s+(?:\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?|noon|midnight)\b/gi,
    /\bin\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:minutes?|hours?|days?|weeks?)\b/gi,
    /\bnext\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week|month)\b/gi,
    /\bthis\s+(?:weekend|week|morning|afternoon|evening)\b/gi,
    /\b(?:today|tomorrow|yesterday|tonight|noon|midday|midnight|morning|afternoon|evening)\b/gi,
    /\b(?:at|around|about|by)\s+\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b/gi,
  ];
  const found = new Map<number, string>();
  for (const pattern of patterns) {
    for (const match of message.matchAll(pattern)) {
      if (match.index !== undefined) found.set(match.index, normalize(match[0]));
    }
  }
  return [...found.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, expression]) => expression);
}

function extractBookingDateExpression(message: string) {
  const expressions = [
    /\b20\d{2}-\d{2}-\d{2}\b/i,
    /\b(?:today|tomorrow|next\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|week|month)|this\s+weekend)\b/i,
    /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+20\d{2})?\b/i,
    /\b\d{1,2}\/\d{1,2}\/20\d{2}\b/i,
    /\b(?:(?:next|this)\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
  ];
  const matches = expressions
    .map((pattern) => pattern.exec(message))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .sort((left, right) => left.index - right.index);
  return matches[0]?.[0].toLowerCase();
}

function extractPreferredTime(message: string) {
  if (/\b(?:at\s+)?(?:noon|midday)\b/i.test(message)) return '12:00';
  if (/\b(?:at\s+)?midnight\b/i.test(message)) return '00:00';
  const match = /\b(?:at|around|about|by)\s+(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/i.exec(message);
  if (!match) return undefined;
  let hour = Number(match[1]) % 12;
  if (match[3]!.toLowerCase().startsWith('p')) hour += 12;
  return `${String(hour).padStart(2, '0')}:${match[2] ?? '00'}`;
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
    const timeExpressions = extractTimeExpressions(message);
    const customerIntents = detectCustomerIntents(message);

    const tools: string[] = [];
    let intent: IntentCategory = 'direct_conversation';
    const explicitGoogleAccessProhibition =
      /\b(?:do not|don't|dont|never)\s+(?:access|use|check|search|read|look(?:\s+at)?|open|retrieve)\b.{0,40}\b(?:gmail|google mail|emails?|inbox|calendar)\b/i
        .test(message);
    const hypotheticalContentAnalysis =
      /\b(?:hypothetical|sample|example|pasted|provided)\b.{0,60}\b(?:customer\s+)?(?:email|message|complaint)\b|\b(?:customer\s+)?(?:email|message|complaint)\b.{0,60}\b(?:hypothetical|sample|example|pasted|provided)\b/i
        .test(message) &&
      /\b(?:analy[sz]e|review|rewrite|draft|compose|prepare|respond|reply|summari[sz]e|explain)\b/i
        .test(message);
    const googleLookupSuppressed = explicitGoogleAccessProhibition || hypotheticalContentAnalysis;
    const emailSource =
      /\b(?:my|the)\s+(?:emails?|gmail|inbox|messages?)\b/.test(lower) ||
      /\b(?:search|check|find|look(?:\s+through)?|read|review|summari[sz]e)\b.{0,80}\b(?:emails?|gmail|inbox|messages?)\b/.test(lower) ||
      /\b(?:emails?|messages?)\b.{0,80}\b(?:from|about|containing|related to|sent by|received from)\b/.test(lower) ||
      /\bemail invitation(s)?\b|\binvitations?\b|\bdid anyone (send|email)\b/.test(lower) ||
      /\b(?:did|has|have)\b.{0,80}\b(?:send|email|share|invite|write)\b/.test(lower);
    const calendarSource = /\b(on my|in my)?\s*calendar\b/.test(lower);
    const calendarScheduling = /\b(?:schedule|arrange|set up|book|plan)\b.{0,120}\b(?:meeting|consultation|session|appointment|event|call|demo)\b|\b(?:can|could|would)\s+we\s+(?:meet|talk|have\s+a\s+call)\b|\b(?:meeting|appointment|consultation|call)\b.{0,100}\bwhen\s+(?:both|everyone|all)\b/i
      .test(message);
    const asksPersonalSchedule = /\b(what|which|do i have|am i|show me)\b.*\b(meetings?|appointments?|events?|schedule|scheduled)\b/.test(lower);
    const calendarAvailability = customerIntents.includes('availability_question') ||
      /\b(?:attend|join|make it)\b.{0,80}\b(?:meeting|appointment|event)\b/.test(lower);
    const slotRequest = /\b(?:any slot|available times?|what(?:'s| is) open|when can we (?:meet|talk)|when are you (?:free|available)|what times? (?:work|are available))\b/i.test(lower);
    const calendarEventDetails = /\b(?:details?|location|organizer|attendees?|participants?)\b.{0,80}\b(?:meeting|appointment|event)\b|\b(?:meeting|appointment|event)\b.{0,80}\b(?:details?|location|organizer|attendees?|participants?)\b/.test(lower);
    const asksCalendarLookup = calendarSource ||
      asksPersonalSchedule ||
      /\b(?:meetings?|appointments?|events?|calendar events?|what is on my calendar|upcoming|coming up)\b/.test(lower) ||
      /\banything\s+scheduled\b/.test(lower);
    const explicitBirthday = /\bbirthday\b|\bbday\b/.test(lower);
    const sensitiveRequest =
      /\b(?:salary|bank details|account number|password|passcode|private key|secret|legal|lawyer|attorney|dispute|disputes)\b/i
        .test(message) ||
      /\b(?:price|pricing|cost)\b.{0,80}\b(?:contract|agreement)\b|\b(?:contract|agreement)\b.{0,80}\b(?:price|pricing|cost)\b/i
        .test(message) ||
      /\bwhat did you charge\s+[A-Z]/.test(message);
    const projectInformationRequest =
      /\b(?:project|deadline|due date|submission|submit|delivery|deliver|handover|launch|demo|go[\s-]?live|meeting|appointment|event|invoice|payment|proposal|timeline)\b/i
        .test(lower);
    const projectStatusRequest =
      /\b(?:status|progress|updates?|update)\b/i.test(lower) &&
      /\bproject\b/i.test(lower);
    const projectName = projectStatusRequest ? extractProjectName(message) : undefined;
    const customerIntent: CustomerIntentCategory = sensitiveRequest && !emailSource
      ? 'out_of_scope_sensitive'
      : slotRequest || calendarAvailability || calendarScheduling
        ? 'availability_booking'
        : projectInformationRequest || emailSource || calendarSource ||
            asksPersonalSchedule || asksCalendarLookup || explicitBirthday
          ? 'information_lookup'
          : 'general';
    const emailMeetingAvailability = emailSource &&
      calendarAvailability &&
      /\b(?:meeting|appointment|session|discussion|call)\b/.test(lower);

    if (googleLookupSuppressed) {
      intent = 'direct_conversation';
    } else if (customerIntent === 'out_of_scope_sensitive') {
      intent = 'direct_conversation';
    } else if (emailMeetingAvailability) {
      intent = 'calendar_scheduling';
      tools.push('gmail_search', 'calendar_scheduling_lookup');
    } else if (projectStatusRequest) {
      intent = 'gmail_search';
      tools.push('gmail_search', 'calendar_lookup');
    } else if (emailSource) {
      intent = 'gmail_search';
      tools.push('gmail_search');
      if (calendarSource) tools.push('calendar_lookup');
    } else if (explicitBirthday) {
      intent = 'birthday_lookup';
      tools.push('calendar_lookup');
    } else if (slotRequest) {
      intent = 'calendar_scheduling';
      tools.push('calendar_scheduling_lookup');
    } else if (calendarScheduling) {
      intent = 'calendar_scheduling';
      tools.push('calendar_scheduling_lookup');
    } else if (calendarEventDetails) {
      intent = 'calendar_event_details';
      tools.push('calendar_lookup');
    } else if (calendarAvailability) {
      intent = 'calendar_availability';
      tools.push('calendar_lookup');
    } else if (asksCalendarLookup) {
      intent = 'calendar_lookup';
      tools.push('calendar_lookup');
    } else if (/\bremember\b|\bmemory\b|what do you know about/.test(lower)) {
      intent = 'memory_search';
      tools.push('memory_search');
    }

    const entities = this.extractEntities(lower, memory, message);
    const searchTerms = this.buildSearchTerms(lower, entities);
    const requestedPerson = extractRequestedPerson(lower);
    const booking = intent === 'calendar_scheduling'
      ? {
          attendee: 'authenticated_owner' as const,
          ...(extractBookingDateExpression(message)
            ? { dateExpression: extractBookingDateExpression(message)! }
            : {}),
          ...(lower.match(/\b(morning|afternoon|evening)\b/)?.[1]
            ? { timePreference: lower.match(/\b(morning|afternoon|evening)\b/)![1] as 'morning' | 'afternoon' | 'evening' }
            : {}),
          ...(extractPreferredTime(message)
            ? { preferredTime: extractPreferredTime(message)! }
            : {}),
          ...(extractDurationMinutes(message) !== undefined
            ? { durationMinutes: extractDurationMinutes(message)! }
            : {}),
        }
      : undefined;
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
      customerIntent,
      customerIntents,
      projectStatusRequest,
      ...(projectName ? { projectName } : {}),
      tools,
      googleLookupSuppressed,
      entities,
      ...(requestedPerson ? { requestedPerson } : {}),
      ...(booking ? { booking } : {}),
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
    const stop = new Set(['about', 'have', 'that', 'email', 'gmail', 'what', 'when', 'with', 'from', 'sent', 'birthday', 'calendar', 'please', 'find', 'any', 'slot', 'slots', 'available', 'availability', 'free', 'open', 'next', 'week']);
    for (const word of words) {
      const normalizedWord = normalize(word);
      if (stop.has(normalizedWord) || /^\d/.test(word)) continue;

      const candidates: Array<{ value: string; confidence: number; evidence: string }> = [];
      const knownNameMatches = [...knownNames].filter((known) =>
        normalize(known).split(' ').includes(normalizedWord));
      for (const known of knownNameMatches) {
        const parts = normalize(known).split(' ');
        candidates.push({
          value: known,
          confidence: parts.length > 1 ? 0.88 : 1,
          evidence: 'matches a person name in established memory context',
        });
      }
      for (const [alias, names] of Object.entries(ALIASES)) {
        if (normalizedWord === alias && knownNameMatches.length > 0) continue;
        if (normalizedWord === alias && alias !== 'madam') {
          candidates.push({
            value: normalizedWord,
            confidence: 1,
            evidence: `exact name match for ${word}`,
          });
        } else if (
          normalizedWord === alias ||
          (normalizedWord.length >= 5 && fuzzySimilarity(normalizedWord, alias) >= 0.82)
        ) {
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
      'vico', 'schedule', 'arrange', 'book', 'plan', 'meeting', 'appointment',
      'session', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday',
      'saturday', 'sunday', 'am', 'pm',
      'a', 'an', 'and', 'any', 'are', 'as', 'be', 'can', 'do', 'for', 'i', 'if',
      'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'so', 'than',
      'the', 'there', 'this', 'to', 'we', 'you', 'available', 'availability', 'free', 'open', 'slot', 'slots', 'next', 'week',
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
    const meetingEmailIntent = decision.intent === 'calendar_scheduling' &&
      decision.tools.includes('gmail_search') &&
      /\b(?:meeting|appointment|session|discussion|call)\b/.test(decision.normalizedMessage) &&
      /\b(?:email|emails|gmail|inbox|message)\b/.test(decision.normalizedMessage);
    const genericMeetingTerms = new Set([
      'meeting', 'appointment', 'session', 'discussion', 'call', 'available',
      'availability', 'schedule', 'scheduling', 'confirm', 'reschedule', 'client',
      'customer', 'email', 'gmail', 'inbox', 'message', 'request', 'website',
      'web site', 'project', 'remaining work', 'next steps', 'pending tasks',
      'delivery', 'tomorrow', 'today', 'yesterday',
    ]);
    const projectContextTerms = [...new Set([
      ...entities,
      ...topics,
    ].filter((term) => !genericMeetingTerms.has(term)))];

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
        const conversation = isRecord(message.conversation) ? message.conversation : {};
        const threadMessages = Array.isArray(conversation.messages)
          ? conversation.messages.filter((entry): entry is Record<string, unknown> =>
              Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)))
          : [];
        const threadText = threadMessages.map((entry) => normalize([
          typeof entry.subject === 'string' ? entry.subject : '',
          typeof entry.from === 'string' ? entry.from : '',
          typeof entry.to === 'string' ? entry.to : '',
          typeof entry.snippet === 'string' ? entry.snippet : '',
          typeof entry.body === 'string' ? entry.body : '',
        ].join(' '))).join(' ');
        const completeThreadText = `${messageText} ${threadText}`;
        const threadInterpretations = threadMessages.map((entry) =>
          entry.interpretation && typeof entry.interpretation === 'object'
            ? entry.interpretation as Record<string, unknown>
            : {});
        const hasHumanMeetingRequest = [
          messageInterpretation,
          ...threadInterpretations,
        ].some((interpretation) =>
          interpretation.meetingRequest === true &&
          !['automated_notification', 'marketing', 'transactional']
            .includes(String(interpretation.communicationType ?? '')));
        const legacyMeetingRequestSignal = !isRecord(message.interpretation) &&
          /\b(?:meeting|appointment|conference|call|session|interview|event|invitation|invite)\b/i
            .test(completeThreadText) &&
          /\b(?:request|schedule|reschedule|meet|join|attend|available|availability|confirm|propose|could we|can we|would you|what time)\b/i
            .test(completeThreadText);
        const hasMeetingRequestEvidence = hasHumanMeetingRequest || legacyMeetingRequestSignal;
        const projectContextMatches = projectContextTerms.filter((term) =>
          containsPhrase(completeThreadText, term));
        const threadMeetingMessage = threadMessages.find((entry) => {
          const interpretation = entry.interpretation &&
            typeof entry.interpretation === 'object'
            ? entry.interpretation as Record<string, unknown>
            : {};
          return interpretation.meetingRequest === true &&
            !['automated_notification', 'marketing', 'transactional']
              .includes(String(interpretation.communicationType ?? ''));
        });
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
          requestedEntities.some((requestedEntity) =>
            requestedEntity.includes('@') && normalize(requestedEntity) === entity)
            ? subject.includes(entity) || sender.includes(entity)
            : containsPhrase(subject, entity) || containsPhrase(sender, entity));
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
        const subjectAndBody = `${subject} ${body}`;
        const commitmentSignal = /\b(?:deadline|due\s+(?:on|by)|task\s+(?:is|to)|please\s+(?:prepare|complete|submit|review|bring|send|confirm)|you\s+(?:must|need to|are expected to)|(?:i|we)\s+(?:will|shall)|we agreed|committed to)\b/i
          .test(subjectAndBody);
        const meetingRequestSignal =
          /\b(?:meeting|appointment|conference|call|session|interview|event|invitation|invite)\b/i
            .test(subjectAndBody) &&
          /\b(?:request|schedule|reschedule|meet|join|attend|available|availability|confirm|propose|could we|can we|would you|what time)\b/i
            .test(subjectAndBody);
        const unansweredActionSignal =
          conversation.ownerRepliedAfterLatestIncoming === false &&
          /\b(?:could you|can you|would you|please|let me know|what do you think|confirm|send|share|review|respond|reply|when can|are you able to)\b/i
            .test(subjectAndBody);
        const crossSourceRequest = decision.tools.includes('gmail_search') &&
          decision.tools.includes('calendar_lookup');
        const projectStatusRequest = decision.projectStatusRequest;
        const hasCrossSourceEvidence =
          interpretation.eventOrInvitation === true ||
          eventEvidence.length > 0 ||
          responseEvidence.length > 0 ||
          commitmentSignal ||
          meetingRequestSignal ||
          unansweredActionSignal;
        const relevance: NonNullable<RetrievalCandidate['relevance']> = meetingEmailIntent
          ? !hasMeetingRequestEvidence ||
            (projectContextTerms.length > 0 && projectContextMatches.length === 0)
            ? 'unrelated'
            : directMatch || projectContextMatches.length > 0
              ? 'direct_match'
              : 'strong_contextual_match'
          : crossSourceRequest && !projectStatusRequest && !hasCrossSourceEvidence
            ? 'unrelated'
            : directMatch ||
            entitySubjectMatches.length > 0 ||
            topicSubjectMatches.length > 0
          ? 'direct_match'
          : strongContextualMatch || entityBodyMatches.length > 0 || topicBodyMatches.length > 0
            ? 'strong_contextual_match'
            : crossSourceRequest && (projectStatusRequest || hasCrossSourceEvidence)
              ? 'related_mention'
              : personMentioned || matchedTerms.length >= 2
              ? 'related_mention'
              : matchedTerms.length === 1
                ? 'weak_mention'
                : 'unrelated';
        const relevanceEvidence = [
          ...(meetingEmailIntent && !hasMeetingRequestEvidence
            ? ['candidate lacks a human-initiated meeting request']
            : []),
          ...(meetingEmailIntent && hasHumanMeetingRequest
            ? ['thread contains a human-initiated meeting request']
            : []),
          ...(meetingEmailIntent && legacyMeetingRequestSignal
            ? ['message contains an explicit meeting request but sender type is unavailable']
            : []),
          ...(meetingEmailIntent && projectContextTerms.length > 0 && projectContextMatches.length === 0
            ? ['thread does not contain the requested project context']
            : []),
          ...projectContextMatches.map((term) => `thread contains requested project context: ${term}`),
          ...(crossSourceRequest && !projectStatusRequest && !hasCrossSourceEvidence
            ? ['message contains no meeting, response, deadline, task, or commitment evidence for the cross-source request']
            : []),
          ...(meetingRequestSignal ? ['message text contains an explicit meeting or event request'] : []),
          ...(unansweredActionSignal ? ['incoming conversation has an unanswered actionable request'] : []),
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
        const relevanceScore = meetingEmailIntent
          ? !hasMeetingRequestEvidence ||
            (projectContextTerms.length > 0 && projectContextMatches.length === 0)
            ? 0
            : 85 + Math.min(projectContextMatches.length, 5) * 3 +
              (directMatch ? 10 : 0)
          : crossSourceRequest && !projectStatusRequest && !hasCrossSourceEvidence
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
          value: threadMeetingMessage
            ? {
                ...message,
                ...threadMeetingMessage,
                conversation: message.conversation,
              }
            : value,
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
