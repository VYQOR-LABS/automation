export type CompanyContactRoute = {
  type: 'phone' | 'email' | 'whatsapp' | 'payment';
  label: string;
  value: string;
};

export type VerifiedCompanyFacts = {
  companyName: string;
  website: string;
  businessHours: string;
  timeZone: string;
  contactRoutes: CompanyContactRoute[];
};

const EMAIL_PATTERN = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
const PHONE_PATTERN = /^\+?[\d\s().-]{7,}$/;
const PAYMENT_PATTERN = /^[\d\s-]{4,32}$/;

export function validateCompanyFacts(facts: VerifiedCompanyFacts) {
  if (!facts.companyName.trim() || facts.companyName.length > 160) {
    throw new Error('Company name must contain 1 to 160 characters.');
  }
  if (facts.businessHours.length > 200) {
    throw new Error('Business hours must not exceed 200 characters.');
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: facts.timeZone }).format(new Date());
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new Error('Company timezone must be a valid IANA timezone.');
  }
  if (facts.website) {
    const url = new URL(facts.website.startsWith('http') ? facts.website : `https://${facts.website}`);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !url.hostname.includes('.')
    ) {
      throw new Error('Website must be a valid public web address.');
    }
  }
  if (facts.contactRoutes.length > 20) {
    throw new Error('No more than 20 contact routes may be saved.');
  }
  for (const route of facts.contactRoutes) {
    if (!route.label.trim() || route.label.length > 80 || !route.value.trim() || route.value.length > 160) {
      throw new Error('Contact route labels and values must contain 1 to 160 characters.');
    }
    const valid = route.type === 'email'
      ? EMAIL_PATTERN.test(route.value)
      : route.type === 'phone' || route.type === 'whatsapp'
        ? PHONE_PATTERN.test(route.value)
        : PAYMENT_PATTERN.test(route.value);
    if (!valid) throw new Error(`Contact route "${route.label}" has an invalid value.`);
  }
}

export function approvedCustomerDetails(facts: VerifiedCompanyFacts) {
  return [
    ...(facts.website ? [facts.website] : []),
    ...facts.contactRoutes.map(({ value }) => value),
  ];
}

function stripTrailingUrlPunctuation(value: string) {
  return value.replace(/[.,!?;:)\]}]+$/g, '');
}

function normalizeDetail(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '')
    .replace(/[^\da-z]/g, '');
}

export function findUnapprovedCustomerDetails(
  reply: string,
  facts: VerifiedCompanyFacts,
) {
  const found: Array<{ type: string; value: string }> = [];
  const addIfUnapproved = (type: string, value: string) => {
    const clean = stripTrailingUrlPunctuation(value);
    const normalized = normalizeDetail(clean);
    if (!normalized) return;
    const approved = approvedCustomerDetails(facts).some((detail) =>
      normalizeDetail(detail) === normalized);
    if (!approved) found.push({ type, value: clean });
  };

  for (const match of reply.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"']+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/gi)) {
    addIfUnapproved('url', match[0]);
  }
  for (const match of reply.matchAll(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi)) {
    addIfUnapproved('email', match[0]);
  }
  for (const match of reply.matchAll(/(?<![\w])\+?\d[\d\s().-]{5,}\d(?![\w])/g)) {
    const value = match[0].trim();
    const digits = value.replace(/\D/g, '');
    if (digits.length >= 7 && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      addIfUnapproved('phone', value);
    }
  }
  for (const match of reply.matchAll(/\b(?:till|paybill|payment number|merchant number)\s*(?:is|:|#)?\s*(\d[\d -]{3,30})\b/gi)) {
    addIfUnapproved('payment number', match[1]!.trim());
  }
  const alias = /\b(?:mr\.?\s*vyqor\s*lab|vyqor\s+labs?)\b/gi;
  for (const match of reply.matchAll(alias)) {
    if (match[0].toLowerCase().replace(/[.\s]/g, '') !== facts.companyName.toLowerCase().replace(/[.\s]/g, '')) {
      found.push({ type: 'company name', value: match[0] });
    }
  }
  return found;
}

export function containsCompanyWebsite(reply: string, facts: VerifiedCompanyFacts) {
  if (!facts.website) return false;
  const expected = normalizeDetail(facts.website);
  return [...reply.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"']+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/gi)]
    .some(([match]) => normalizeDetail(stripTrailingUrlPunctuation(match!)) === expected);
}

export function shouldIncludeCompanyWebsite(message: string, intents: string[]) {
  const urgent = /\b(?:urgent|asap|immediately|staff (?:are )?waiting|deadline|overdue)\b/i.test(message);
  const supportOrPaymentOrScheduling = intents.some((intent) =>
    ['existing_client_support', 'payment_or_invoice_follow_up', 'availability_question', 'demo_or_meeting_request'].includes(intent));
  if (urgent || supportOrPaymentOrScheduling) return false;
  return /\b(?:website|web address|link|products?|features?|services?|what do you do|what do you offer)\b/i.test(message) ||
    intents.some((intent) => ['sales_enquiry', 'general_services_question'].includes(intent));
}
