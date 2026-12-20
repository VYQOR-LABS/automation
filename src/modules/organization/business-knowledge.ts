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

export const WHAT_WE_OFFER_SECTION = 'What we offer';

const ORGANIZATIONAL_ENQUIRY_PATTERN =
  /\b(?:who are you|what company|who do you represent|service|services|software|develop(?:ment)?|build|custom|pos|point of sale|retail|website|web[- ]?app|automation|price|pricing|cost|budget|quote|quotation|estimate|payment|paybill|till|bank|project|support|maintenance|phase|phased|timeline|delivery|consultation|consult|contact|reach|email|phone|whatsapp|team|human|person|speak|portfolio|examples? of (?:your|our) work|capabilities|business solutions|what do you do|onboarding|setup|hours|area|service area|location|address|office|based|located|client names?|faq|audit|security|data protection|privacy|contract|agreement|legal|penalt\w*|refund|guarantee|uptime|compliance|regulatory|certif\w*|discount|integration|switch(?:ed|ing)?|reseller|channel partner|partnership|distributor|commission|exclusiv\w*|affiliate|api)\b/i;

const PROJECT_ENQUIRY_PATTERN =
  /\b(?:service|services|software|develop(?:ment)?|build|custom|pos|point of sale|retail|website|web[- ]?app|automation|price|pricing|cost|budget|quote|quotation|estimate|payment|paybill|till|bank|project|support|maintenance|phase|phased|timeline|delivery|portfolio|examples? of (?:your|our) work|capabilities|business solutions|what do you do|audit|security|data protection|privacy|contract|agreement|legal|penalt\w*|refund|guarantee|uptime|compliance|regulatory|certif\w*|discount|integration|switch(?:ed|ing)?|reseller|channel partner|partnership|distributor|commission|exclusiv\w*|affiliate|api)\b/i;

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

const OFFER_FIELD_NAMES = [
  'Description',
  'For',
  'Helps with',
  'Getting started',
] as const;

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

function validateOfferFact(fact: BusinessKnowledgeFact) {
  const [name, ...lines] = fact.content.split(/\r?\n/);
  if (!/^Product or service:\s*\S/i.test(name ?? '')) {
    if (/^(?:Business summary|Services overview):\s*\S/i.test(fact.content)) return;
    throw new Error(`The "${WHAT_WE_OFFER_SECTION}" section only accepts a business summary, services overview, or product or service entry.`);
  }

  const fields = new Map<string, string>();
  for (const line of lines) {
    const match = /^([^:]+):\s*(.+)$/.exec(line.trim());
    if (match) fields.set(match[1]!.toLowerCase(), match[2]!.trim());
  }
  const missingFields = OFFER_FIELD_NAMES.filter((field) => !fields.has(field.toLowerCase()));
  if (missingFields.length > 0) {
    throw new Error(`A product or service entry needs: ${missingFields.join(', ')}.`);
  }

  const description = fields.get('description')!;
  const sentenceCount = description.match(/[.!?](?=\s|$)/g)?.length ?? 0;
  if (sentenceCount < 2 || sentenceCount > 3) {
    throw new Error('A product or service description must contain two or three sentences.');
  }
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
  let currentFact: BusinessKnowledgeFact | undefined;

  const finishFact = () => {
    if (!currentFact) return;
    if (currentFact.section.toLowerCase() === WHAT_WE_OFFER_SECTION.toLowerCase()) {
      validateOfferFact(currentFact);
    }
    facts.push(currentFact);
    currentFact = undefined;
  };

  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('# ')) continue;
    if (line.startsWith('## ')) {
      finishFact();
      section = line.slice(3).trim();
      if (!section) throw new Error(`Section heading is empty on line ${index + 1}.`);
      continue;
    }

    const match = /^\[(shareable|internal|needs team)\]\s+(.+)$/i.exec(line);
    if (!match) {
      if (
        section.toLowerCase() === WHAT_WE_OFFER_SECTION.toLowerCase() &&
        currentFact &&
        /^(?:Description|For|Helps with|Getting started):\s*\S/i.test(line)
      ) {
        currentFact.content += `\n${line}`;
        continue;
      }
      throw new Error(
        `Line ${index + 1} needs a [SHAREABLE], [INTERNAL], or [NEEDS TEAM] status.`,
      );
    }
    finishFact();
    const status = match[1].toLowerCase().replace(' ', '_') as BusinessKnowledgeStatus;
    const factContent = match[2].trim();
    if (!factContent) throw new Error(`Fact is empty on line ${index + 1}.`);
    currentFact = { section, status, content: factContent };
  }

  finishFact();
  return facts;
}

export function validateBusinessKnowledge(content: string) {
  const facts = parseBusinessKnowledge(content);
  const sectionHeadings = [...content.matchAll(/^##\s+(.+)$/gm)]
    .map((match) => match[1]!.trim().toLowerCase());
  if (content.trim() && !sectionHeadings.includes(WHAT_WE_OFFER_SECTION.toLowerCase())) {
    throw new Error(`The knowledge base must include a "## ${WHAT_WE_OFFER_SECTION}" section.`);
  }

  const offerFacts = facts.filter((fact) =>
    fact.section.toLowerCase() === WHAT_WE_OFFER_SECTION.toLowerCase());
  if (offerFacts.length > 0) {
    const summaryIndex = offerFacts.findIndex(({ content: fact }) =>
      /^Business summary:\s*\S/i.test(fact));
    const overviewIndex = offerFacts.findIndex(({ content: fact }) =>
      /^Services overview:\s*\S/i.test(fact));
    if (summaryIndex !== 0 || overviewIndex !== 1) {
      throw new Error(`Put the business summary and services overview first in the "${WHAT_WE_OFFER_SECTION}" section.`);
    }
    if (offerFacts[0]!.content.includes('\n') || offerFacts[1]!.content.includes('\n')) {
      throw new Error('The business summary and services overview must each be one line.');
    }
  }

  return {
    facts,
    hasApprovedOffer: offerFacts.some(({ content: fact, status }) =>
      status === 'shareable' && /^Product or service:/i.test(fact)),
  };
}

export function hasApprovedOffer(content: string) {
  return parseBusinessKnowledge(content).some(({ section, status, content: fact }) =>
    section.toLowerCase() === WHAT_WE_OFFER_SECTION.toLowerCase() &&
    status === 'shareable' &&
    /^Product or service:/i.test(fact));
}

function isNearWord(token: string, word: string) {
  if (Math.abs(token.length - word.length) > 1) return false;
  let previous = Array.from({ length: word.length + 1 }, (_, index) => index);
  for (let tokenIndex = 1; tokenIndex <= token.length; tokenIndex++) {
    const current = [tokenIndex];
    for (let wordIndex = 1; wordIndex <= word.length; wordIndex++) {
      current[wordIndex] = Math.min(
        current[wordIndex - 1]! + 1,
        previous[wordIndex]! + 1,
        previous[wordIndex - 1]! + (token[tokenIndex - 1] === word[wordIndex - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[word.length] !== undefined && previous[word.length]! <= 1;
}

function isLeadEnquiry(message: string, conversationHistory: Array<{ role: string; content: string }>) {
  const tokens = message.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const has = (word: string) => tokens.some((token) =>
    token === word || word.length >= 4 && isNearWord(token, word));
  const asksWhat = has('what') || has('which');
  const asksAboutBusiness = has('company') || has('business');
  const asksAboutOffers = has('service') || has('services') ||
    has('product') || has('products') || has('offer') || has('offers') || has('sell');
  const asksAboutPosNumber = has('pos') && has('number');
  const asksAboutCompany = /\btell\b/i.test(message) && has('about') && asksAboutBusiness;
  const asksAboutPartnership = /\b(?:reseller|reselling|channel partner|partnership|partner programme|partner program|distributor|commission|exclusiv\w*|affiliate)\b/i
    .test(message);
  const greetingFromNewNumber = !conversationHistory.some(({ role }) =>
    role === 'user' || role === 'customer') &&
    /^\s*(?:hi|hello|hey|greetings|good\s+(?:morning|afternoon|evening)|habari|mambo)\b/i.test(message);

  return greetingFromNewNumber ||
    (asksWhat && (asksAboutOffers || asksAboutBusiness || has('do'))) ||
    (has('sell') && has('pos')) ||
    asksAboutPosNumber ||
    (asksAboutBusiness && has('about')) ||
    asksAboutCompany ||
    asksAboutPartnership;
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
  const leadEnquiry = isLeadEnquiry(message, conversationHistory);
  const isOrganizationalEnquiry = leadEnquiry || ORGANIZATIONAL_ENQUIRY_PATTERN.test(retrievalMessage);
  const isProjectEnquiry = leadEnquiry || PROJECT_ENQUIRY_PATTERN.test(retrievalMessage);
  const hasOfferSection = /^##\s+What we offer\s*$/im.test(content);
  const asksBroadServicesQuestion = leadEnquiry &&
    (!/\bpos\b/i.test(message) || /\b(?:service|product|offer|sell|company|business)\b/i.test(message)) ||
    /\b(?:what do you do|what do you offer|what services?)\b/i.test(message);
  const queryTokens = tokenize(retrievalMessage);
  const parsedFacts = parseBusinessKnowledge(content);
  const offerFacts = leadEnquiry
    ? parsedFacts.filter((fact) =>
        fact.section.toLowerCase() === WHAT_WE_OFFER_SECTION.toLowerCase())
    : [];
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
  const selectedShareable = [...new Map([
    ...relevant.filter(({ fact }) => fact.status === 'shareable').map(({ fact }) => [fact.content, fact] as const),
    ...offerFacts.filter(({ status }) => status === 'shareable').map((fact) => [fact.content, fact] as const),
  ]).values()];
  const selectedNeedsTeam = relevant.filter(({ fact }) => fact.status === 'needs_team');
  const hasInternalMatch = relevant.some(({ fact }) => fact.status === 'internal');
  const hasApprovedOffer = offerFacts.some(({ content: fact, status }) =>
    status === 'shareable' && /^Product or service:/i.test(fact));
  const coverageTokens = asksBroadServicesQuestion
    ? new Set(['services'])
    : queryTokens;
  const coverage = coverageTokens.size === 0
    ? 0
    : overlapCount(
        coverageTokens,
        new Set(selectedShareable.flatMap((fact) => [...tokenize(`${fact.section} ${fact.content}`)])),
    ) / coverageTokens.size;
  const knowledgeGapRequired = isOrganizationalEnquiry &&
    (selectedNeedsTeam.length > 0 || selectedShareable.length === 0 ||
      leadEnquiry && hasOfferSection && !hasApprovedOffer || coverage < 0.6);
  const facts = [
    ...selectedShareable.map((fact) => `[SHAREABLE | ${fact.section}] ${fact.content}`),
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