type GroundingTopic = {
  id: string;
  question: RegExp;
  claim: RegExp;
  isSupported: (claim: string, facts: string[]) => boolean;
};

const UNKNOWN_STATEMENT =
  /^\s*(?:(?:we|our team|the team|i)\s+(?:(?:cannot|can['’]t|do not|don['’]t)\s+(?:confirm|share|comment)|will\s+confirm\s+(?:whether|if|the (?:specific|exact) (?:details?|terms?|answer|point)))|i['’]?ll have (?:our|the) team confirm\s+(?:whether|if|the (?:specific|exact) (?:details?|terms?|answer|point))|(?:we|our team|the team)\s+(?:do not|don['’]t)\s+have (?:an approved|a confirmed|specific)|(?:it is|that is)\s+(?:unknown|not confirmed|not specified)|wilfred\s+(?:can|could)\s+(?:discuss|go through|handle)|(?:commercial|partner)\s+(?:terms?|terms and conditions)\s+(?:are|is)\s+(?:for|with)\s+wilfred)\b/i;
const CLAIM_SENTENCE =
  /\b(?:is|are|has|have|does|do|can|cannot|can['’]t|will|won['’]t|doesn['’]t|do not|don['’]t|records?|logs?|tracks?|prevents?|allows?|includes?|provides?|supports?|keeps?|syncs?|guarantees?|certifies?|complies?|builds?|built|develops?|creates?|ships?|sells?|speciali[sz]es?|located|based|operates?|works?|worked|switch(?:es|ed)?|migrat(?:es|ed))\b/i;
const BUSINESS_CLAIM_ANCHOR =
  /\b(?:product|service|system|POS|point[\s-]+of[\s-]+sale|software|platform|feature|integration|contract|audit|security|data|price|client|customer|business|company|organization|address|location|hours|contact|support)\b/i;
const CLAIM_TOKEN_STOP_WORDS = new Set([
  'a', 'about', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but',
  'by', 'can', 'cannot', 'could', 'do', 'does', 'for', 'from', 'has', 'have',
  'how', 'i', 'in', 'into', 'is', 'it', 'its', 'may', 'might', 'must', 'of',
  'on', 'or', 'our', 'should', 'that', 'the', 'their', 'them', 'there', 'these',
  'this', 'those', 'to', 'us', 'was', 'we', 'were', 'will', 'with', 'would',
  'you', 'your', 'offer', 'offers', 'offered', 'provide', 'provides', 'provided',
  'include', 'includes', 'included', 'support', 'supports', 'supported', 'use',
  'uses', 'used', 'build', 'builds', 'built', 'make', 'makes', 'made',
  'system', 'systems', 'product', 'products', 'service', 'services', 'platform',
  'platforms', 'feature', 'features', 'integration', 'integrations',
]);

function shareableFacts(knowledge: string[]) {
  return knowledge.flatMap((entry) => {
    const match = /^\[SHAREABLE(?:\s*\|[^\]]*)?\]\s*(.+)$/is.exec(entry.trim());
    return match?.[1] ? [match[1]] : [];
  });
}

function containsAll(fact: string, patterns: RegExp[]) {
  return patterns.every((pattern) => pattern.test(fact));
}

function hasStrengtheningLanguage(claim: string, fact: string) {
  if (/\b(?:every|each|all|always|never|guarantee[sd]?|cannot|can['’]t|impossible|zero)\b/i.test(claim) &&
      !/\b(?:every|each|all|always|never|guarantee[sd]?|cannot|can['’]t|impossible|zero)\b/i.test(fact)) {
    return true;
  }
  return false;
}

function auditLogSupported(claim: string, facts: string[]) {
  return facts.some((fact) => {
    if (!containsAll(fact, [/\b(?:audit|log|record)\w*\b/i, /\bprice\w*\b/i, /\b(?:change|edit|updat)\w*\b/i])) {
      return false;
    }
    if (/\b(?:timestamp|time stamp|date and time)\b/i.test(claim) &&
        !/\b(?:timestamp|time stamp|date and time|when)\b/i.test(fact)) return false;
    if (/\b(?:user id|user name|who changed|changed by|actor)\b/i.test(claim) &&
        !/\b(?:user|actor|who changed|changed by)\b/i.test(fact)) return false;
    return !hasStrengtheningLanguage(claim, fact);
  });
}

function printedSaleDeletionSupported(claim: string, facts: string[]) {
  const claimPreventsDeletion = /\b(?:cannot|can['’]t|not allowed|prevents?|disallows?|unable|never)\b/i.test(claim);
  return facts.some((fact) => {
    if (!containsAll(fact, [
      /\bprint(?:ed|ing)?\b/i,
      /\b(?:sales?|transactions?)\b/i,
      /\b(?:delet\w*|remov\w*|void\w*)\b/i,
    ])) return false;
    const factPreventsDeletion = /\b(?:cannot|can['’]t|not allowed|prevents?|disallows?|unable|never)\b/i.test(fact);
    return claimPreventsDeletion === factPreventsDeletion && !hasStrengtheningLanguage(claim, fact);
  });
}

function contractTermsSupported(claim: string, facts: string[]) {
  return facts.some((fact) => {
    if (!containsAll(fact, [/\b(?:contract|agreement|terms?)\b/i])) return false;
    const claimHasPenalty = /\bpenalt\w*\b/i.test(claim);
    const claimHasExitTerm = /\b(?:early|termination|terminate|exit|cancel\w*)\b/i.test(claim);
    if (claimHasPenalty && !/\bpenalt\w*\b/i.test(fact)) return false;
    if (claimHasExitTerm && !/\b(?:early|termination|terminate|exit|cancel\w*)\b/i.test(fact)) return false;
    const claimSaysNone = /\b(?:no|not|never|without|does not|doesn['’]t|do not|don['’]t)\b.{0,50}\b(?:penalt|fee|charge|cost)\w*\b/i.test(claim);
    const factSaysNone = /\b(?:no|not|never|without|does not|doesn['’]t|do not|don['’]t)\b.{0,50}\b(?:penalt|fee|charge|cost)\w*\b/i.test(fact);
    return claimSaysNone === factSaysNone && !hasStrengtheningLanguage(claim, fact);
  });
}

function clientSwitchingSupported(claim: string, facts: string[]) {
  if (/\b[A-Z][\p{L}'-]+(?:\s+[A-Z][\p{L}'-]+){1,2}\b/u.test(claim)) return false;
  return facts.some((fact) =>
    containsAll(fact, [
      /\b(?:clients?|customers?)\b/i,
      /\b(?:switch\w*|migrat\w*|mov\w*|left)\b/i,
      /\b(?:vendor|provider|system|platform)\b/i,
    ]) && !hasStrengtheningLanguage(claim, fact));
}

function genericHighStakesSupported(claim: string, facts: string[], terms: RegExp[]) {
  return facts.some((fact) =>
    containsAll(fact, terms) && !hasStrengtheningLanguage(claim, fact));
}

function canonicalClaimTerms(value: string) {
  const normalized = value.toLowerCase()
    .replace(/\bpoint[\s-]+of[\s-]+sale\b/g, ' pos ')
    .replace(/\bweb[\s-]?applications?\b/g, ' webapp ')
    .replace(/\bweb[\s-]?apps?\b/g, ' webapp ')
    .replace(/\bsynchroni[sz](?:ation|e|es|ed|ing)?\b/g, ' sync ')
    .replace(/\bsync(?:s|ed|ing)?\b/g, ' sync ');
  return new Set((normalized.match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((token) => token
      .replace(/ies$/, 'y')
      .replace(/(ing|ed|es|s)$/, ''))
    .filter((token) => token.length > 1 && !CLAIM_TOKEN_STOP_WORDS.has(token)));
}

function isGenericBusinessClaimSupported(claim: string, facts: string[]) {
  if (!BUSINESS_CLAIM_ANCHOR.test(claim)) return true;
  const claimTerms = canonicalClaimTerms(claim);
  if (claimTerms.size < 2) return true;
  return facts.some((fact) => {
    const factTerms = canonicalClaimTerms(fact);
    return [...claimTerms].every((term) => factTerms.has(term));
  });
}

const GROUNDING_TOPICS: GroundingTopic[] = [
  {
    id: 'price_change_audit_logging',
    question: /\b(?:audit|audit trail|log|logging)\b.{0,100}\b(?:price|change|edit|user|who|when)\b|\b(?:price changes?|changed a price)\b.{0,100}\b(?:audit|log|record|who|when)\b/i,
    claim: /\b(?:audit|log|record|price changes?)\b/i,
    isSupported: auditLogSupported,
  },
  {
    id: 'printed_sale_deletion_control',
    question: /\b(?:delet\w*|remov\w*|void\w*)\b.{0,100}\b(?:printed|print|sales?|transactions?)\b|\b(?:printed|print)\b.{0,100}\b(?:sales?|transactions?)\b.{0,100}\b(?:delet\w*|remov\w*|void\w*)\b/i,
    claim: /\b(?:delete|deletion|remove|removal|void|printed sales?)\b/i,
    isSupported: printedSaleDeletionSupported,
  },
  {
    id: 'contract_penalties_or_exit_terms',
    question: /\b(?:contract|agreement|early exit|early termination|penalt\w*|refund|cancellation terms?)\b/i,
    claim: /\b(?:contract|agreement|penalt\w*|early termination|early exit|refund|cancellation terms?)\b/i,
    isSupported: contractTermsSupported,
  },
  {
    id: 'third_party_vendor_legal_dispute',
    question: /\b(?:legal action|lawsuit|sue|legal dispute|threatening legal)\b/i,
    claim: /\b(?:legal action|lawsuit|sue|legal dispute|legal right|legal|vendor|enforce(?:able|s)?|threatening)\b/i,
    isSupported: () => false,
  },
  {
    id: 'client_switching_history',
    question: /\b(?:clients?|customers?)\b.{0,100}\b(?:switch\w*|migrat\w*|mov\w*|left|vendor|provider)\b|\b(?:switch\w*|migrat\w*|mov\w*)\b.{0,100}\b(?:clients?|customers?|vendor|provider)\b/i,
    claim: /\b(?:clients?|customers?)\b.{0,100}\b(?:switch\w*|migrat\w*|mov\w*|left)\b|\b(?:switch\w*|migrat\w*|mov\w*)\b.{0,100}\b(?:clients?|customers?)\b/i,
    isSupported: clientSwitchingSupported,
  },
  {
    id: 'security_and_data_protection',
    question: /\b(?:security|secure|data protection|privacy|encryption|unauthorized access|access control)\b/i,
    claim: /\b(?:secure|security|protect\w*|encrypt\w*|access control|data protection|private|privacy)\b/i,
    isSupported: (claim, facts) => genericHighStakesSupported(
      claim,
      facts,
      [/\b(?:secure|security|protect\w*|encrypt\w*|access control|data protection|private|privacy)\b/i],
    ),
  },
  {
    id: 'compliance_and_regulatory_approval',
    question: /\b(?:compliance|compliant|regulatory|regulator|certif\w*|approved by|audit)\b/i,
    claim: /\b(?:compli\w*|regulatory|certif\w*|approved by|accredit\w*)\b/i,
    isSupported: (claim, facts) => genericHighStakesSupported(
      claim,
      facts,
      [/\b(?:compli\w*|regulatory|certif\w*|approved by|accredit\w*)\b/i],
    ),
  },
  {
    id: 'refunds_pricing_and_discounts',
    question: /\b(?:price(?!\s+changes?\b)|pricing|cost|discount|refund|fee|charge)\w*\b/i,
    claim: /\b(?:price|pricing|cost|discount|refund|fee|charge)\w*\b/i,
    isSupported: (claim, facts) => genericHighStakesSupported(
      claim,
      facts,
      [/\b(?:price|pricing|cost|discount|refund|fee|charge)\w*\b/i],
    ),
  },
  {
    id: 'guarantees_and_uptime',
    question: /\b(?:guarantee|guaranteed|uptime|service level|SLA|availability commitment)\b/i,
    claim: /\b(?:guarantee\w*|uptime|service level|SLA|always available|never goes down)\b/i,
    isSupported: (claim, facts) => genericHighStakesSupported(
      claim,
      facts,
      [/\b(?:guarantee\w*|uptime|service level|SLA|always available|never goes down)\b/i],
    ),
  },
];

export type RejectedBusinessClaim = {
  topic: string;
  claim: string;
};

export function findUnsupportedBusinessClaims(
  reply: string,
  customerMessage: string,
  organizationalKnowledge: string[],
): RejectedBusinessClaim[] {
  const facts = shareableFacts(organizationalKnowledge);
  const clauses = reply
    .replace(/— Powered by Vico AI/gi, '')
    .split(/(?<=[.!?])\s+|[;]\s*|\s+\bbut\b\s+/i)
    .map((clause) => clause.trim())
    .filter(Boolean);
  const rejected: RejectedBusinessClaim[] = [];
  const requestedTopics = GROUNDING_TOPICS.filter(({ question }) =>
    question.test(customerMessage));

  for (const topic of requestedTopics) {
    for (const clause of clauses) {
      if (!topic.claim.test(clause) || UNKNOWN_STATEMENT.test(clause)) continue;
      if (!CLAIM_SENTENCE.test(clause)) continue;
      if (!topic.isSupported(clause, facts)) {
        rejected.push({ topic: topic.id, claim: clause.slice(0, 400) });
      }
    }
  }
  for (const clause of clauses) {
    if (UNKNOWN_STATEMENT.test(clause) || !CLAIM_SENTENCE.test(clause)) continue;
    const isCoveredBySpecificTopic = requestedTopics.some(({ claim }) => claim.test(clause));
    if (isCoveredBySpecificTopic || isGenericBusinessClaimSupported(clause, facts)) continue;
    rejected.push({ topic: 'unmatched_business_claim', claim: clause.slice(0, 400) });
  }
  return rejected;
}
