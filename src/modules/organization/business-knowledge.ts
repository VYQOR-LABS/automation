export type BusinessKnowledgeStatus = 'shareable' | 'internal' | 'needs_team';

export type BusinessKnowledgeFact = {
  section: string;
  status: BusinessKnowledgeStatus;
  content: string;
};

export type BusinessKnowledgeRetrieval = {
  facts: string[];
  isOrganizationalEnquiry: boolean;
  isProjectEnquiry: boolean;
  knowledgeGapRequired: boolean;
  hasInternalMatch: boolean;
};

const ORGANIZATIONAL_ENQUIRY_PATTERN =
  /\b(?:who are you|what company|who do you represent|service|services|software|develop(?:ment)?|build|custom|pos|point of sale|retail|website|web[- ]?app|automation|price|pricing|cost|budget|quote|quotation|estimate|payment|paybill|till|bank|project|support|maintenance|phase|phased|timeline|delivery|consultation|consult|contact|reach|email|phone|whatsapp|team|human|person|speak|portfolio|examples? of (?:your|our) work|capabilities|business solutions|what do you do|onboarding|setup|hours|area|service area|location|address|office|based|located|client names?|faq)\b/i;

const PROJECT_ENQUIRY_PATTERN =
  /\b(?:service|services|software|develop(?:ment)?|build|custom|pos|point of sale|retail|website|web[- ]?app|automation|price|pricing|cost|budget|quote|quotation|estimate|payment|paybill|till|bank|project|support|maintenance|phase|phased|timeline|delivery|portfolio|examples? of (?:your|our) work|capabilities|business solutions|what do you do)\b/i;

const STOP_WORDS = new Set([
  'about', 'and', 'are', 'can', 'could', 'does', 'for', 'from', 'have', 'how',
  'is', 'it', 'me', 'our', 'please', 'tell', 'that', 'the', 'their', 'them',
  'there', 'this', 'to', 'us', 'we', 'what', 'when', 'where', 'which', 'who',
  'why', 'with', 'would', 'you', 'your', 'do', 'a', 'an', 'i', 'of', 'on',
]);

const CLAIMED_CALENDAR_SLOT =
  /\b(?:held|booked|reserved|confirmed)\b.{0,80}\b(?:slot|time|meeting|appointment)\b/i;
const URGENT_CONSEQUENCE =
  /\b(?:staff|customers?)\s+(?:are\s+)?waiting\b|\b(?:urgent|asap|immediately|deadline|overdue)\b/i;
const BUSINESS_CONFIRMATION_DETAIL =
  /\b(?:price|pricing|cost|quote|quotation|estimate|budget|free setup|setup.{0,20}free|free.{0,20}(?:setup|installation|onboarding)|readiness)\b/i;
const PRODUCT_READINESS =
  /\b(?:module|feature|product|system)\b.{0,40}\b(?:ready|readiness|working|available|complete|released|launched)\b|\b(?:ready|readiness|working|available|complete|released|launched)\b.{0,40}\b(?:module|feature|product|system)\b/i;
const WEEKDAY_MENTION =
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow)\b/gi;
const CLOCK_TIME_MENTION =
  /\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b|\b(?:[01]\d|2[0-3]):[0-5]\d\b/gi;

function tokenize(value: string) {
  const tokens = new Set(value.toLowerCase().match(/[a-z0-9]+/g)?.filter((token) =>
    token.length > 1 && !STOP_WORDS.has(token),
  ) ?? []);
  if (/\b(?:where|location|located|address|office|based|service area|service areas)\b/i.test(value)) {
    for (const token of ['location', 'locations', 'area', 'areas', 'based', 'service']) {
      tokens.add(token);
    }
  }
  return tokens;
}

export function extractBusinessKnowledgeGapQuestion(message: string) {
  const clauses = message.split(/(?<=[.!?])\s+|[,;]\s*/).filter(Boolean);
  const unresolvedClauses = clauses.filter((clause) =>
    BUSINESS_CONFIRMATION_DETAIL.test(clause) || PRODUCT_READINESS.test(clause));
  const selectedClauses = unresolvedClauses.length > 0
    ? unresolvedClauses
    : clauses.filter((clause) => !CLAIMED_CALENDAR_SLOT.test(clause));

  return selectedClauses
    .map((clause) => {
      const includesCalendarClaim = CLAIMED_CALENDAR_SLOT.test(clause);
      const cleaned = includesCalendarClaim
        ? clause
          .replace(CLAIMED_CALENDAR_SLOT, '')
          .replace(WEEKDAY_MENTION, '')
          .replace(CLOCK_TIME_MENTION, '')
        : clause;
      return cleaned
        .replace(URGENT_CONSEQUENCE, '')
        .replace(/\s+/g, ' ')
        .trim();
    })
    .filter((clause) => clause.length > 0)
    .join(' ')
    .slice(0, 2000);
}

export function parseBusinessKnowledge(content: string): BusinessKnowledgeFact[] {
  const facts: BusinessKnowledgeFact[] = [];
  let section = 'General';

  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('# ')) continue;
    if (line.startsWith('## ')) {
      section = line.slice(3).trim();
      if (!section) throw new Error(`Section heading is empty on line ${index + 1}.`);
      continue;
    }

    const match = /^\[(shareable|internal|needs team)\]\s+(.+)$/i.exec(line);
    if (!match) {
      throw new Error(
        `Line ${index + 1} needs a [SHAREABLE], [INTERNAL], or [NEEDS TEAM] status.`,
      );
    }
    const status = match[1].toLowerCase().replace(' ', '_') as BusinessKnowledgeStatus;
    const factContent = match[2].trim();
    if (!factContent) throw new Error(`Fact is empty on line ${index + 1}.`);
    facts.push({ section, status, content: factContent });
  }

  return facts;
}

function overlapCount(left: Set<string>, right: Set<string>) {
  let count = 0;
  for (const token of left) if (right.has(token)) count += 1;
  return count;
}

export function retrieveBusinessKnowledge(
  message: string,
  content: string,
  conversationHistory: Array<{ role: string; content: string }> = [],
): BusinessKnowledgeRetrieval {
  const recentProjectContext = conversationHistory
    .slice(-6)
    .map(({ content }) => content)
    .filter((text) => /\b(?:POS|point of sale|retail|outlet|shop|store|website|web app|project)\b/i.test(text))
    .join('\n');
  const followUpUsesProjectContext = Boolean(recentProjectContext) &&
    !ORGANIZATIONAL_ENQUIRY_PATTERN.test(message) &&
    /\b(?:internet|connectivity|offline|outage|processing sales|sale|sync|synchroni[sz]ation|data|payment|refund|receipt|invoice|setup|feature|support|bug|issue|problem)\b/i.test(message);
  const retrievalMessage = followUpUsesProjectContext
    ? `${message}\n${recentProjectContext}`
    : message;
  const isOrganizationalEnquiry = ORGANIZATIONAL_ENQUIRY_PATTERN.test(retrievalMessage);
  const isProjectEnquiry = PROJECT_ENQUIRY_PATTERN.test(retrievalMessage);
  const asksBroadServicesQuestion =
    /\b(?:what do you do|what do you offer|what services?)\b/i.test(message);
  const queryTokens = tokenize(retrievalMessage);
  const parsedFacts = parseBusinessKnowledge(content);
  const scored = parsedFacts.map((fact) => {
    const factTokens = tokenize(`${fact.section} ${fact.content}`);
    const overlap = overlapCount(queryTokens, factTokens);
    return { fact, overlap };
  });
  const relevant = scored
    .filter(({ fact, overlap }) =>
      isOrganizationalEnquiry && (
        overlap > 0 ||
        asksBroadServicesQuestion &&
          fact.status === 'shareable' &&
          /\b(?:services?|products?|capabilities)\b/i.test(fact.section)
      ))
    .sort((left, right) => right.overlap - left.overlap)
    .slice(0, 12);
  const selectedShareable = relevant.filter(({ fact }) => fact.status === 'shareable');
  const selectedNeedsTeam = relevant.filter(({ fact }) => fact.status === 'needs_team');
  const hasInternalMatch = relevant.some(({ fact }) => fact.status === 'internal');
  const coverageTokens = asksBroadServicesQuestion
    ? new Set(['services'])
    : queryTokens;
  const coverage = coverageTokens.size === 0
    ? 0
    : overlapCount(
        coverageTokens,
        new Set(selectedShareable.flatMap(({ fact }) => [...tokenize(`${fact.section} ${fact.content}`)])),
    ) / coverageTokens.size;
  const knowledgeGapRequired = isOrganizationalEnquiry &&
    (selectedNeedsTeam.length > 0 || selectedShareable.length === 0 || coverage < 0.6);
  const facts = [
    ...selectedShareable.map(({ fact }) => `[SHAREABLE | ${fact.section}] ${fact.content}`),
    ...selectedNeedsTeam.map(({ fact }) =>
      `[NEEDS TEAM | ${fact.section}] This topic requires team confirmation. Do not state a value; say the team will confirm this specific point.`,
    ),
  ];

  if (hasInternalMatch) {
    facts.push('[INTERNAL RESTRICTION] An internal-only fact matches this request. Do not disclose it; say the team will confirm the specific point.');
  }
  if (knowledgeGapRequired) {
    facts.push('[KNOWLEDGE GAP] No approved Shareable fact answers the specific question. Say the team will confirm that point, and do not guess.');
  }

  return {
    facts,
    isOrganizationalEnquiry,
    isProjectEnquiry,
    knowledgeGapRequired,
    hasInternalMatch,
  };
}