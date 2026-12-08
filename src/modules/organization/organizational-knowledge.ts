const ORGANIZATIONAL_IDENTITY =
  'We are MR VYQOR LAB, publicly branded as VYQOR LABS. VICO AI is our organizational assistant. Our official website is https://vyqor.co.ke.';

export const VERIFIED_ORGANIZATION_CONTACT_EMAIL = 'kimaniwilfred95@gmail.com';

const VERIFIED_COMPANY_PROFILE =
  'We are a software engineering organization focused on African markets. We build AI-augmented ERP platforms and modular digital tools. Our official website is https://vyqor.co.ke.';

const VERIFIED_LOCATION =
  'We are based in Kilifi, Kenya. No street address for customer visits is confirmed; do not invent one or imply that walk-in visits are available. Our official website is https://vyqor.co.ke.';

const VERIFIED_SERVICES =
  'Our services include POS terminals for retail, hospitality, and enterprise with inventory sync, receipts, and real-time reporting; website and web-app development; e-commerce engines, online stores, and marketplaces; payment gateway integration; mobile apps; SMS, email, push, and WhatsApp notifications; business-intelligence dashboards; cloud and DevOps engineering; ERP and business automation for HR, procurement, finance, and operations; cybersecurity; API design and integration; and CRM/customer messaging. Our general payment-gateway integrations include M-Pesa, card, bank transfer, and BNPL, but this does not confirm a specific POS payment integration.';

const VERIFIED_DELIVERY_APPROACH =
  'We offer a free discovery session/strategy call, scoped proposals within 48 hours, a dedicated engineer from day one, and an end-to-end team. The 48-hour commitment is for a scoped proposal, not project completion.';

const VERIFIED_PRICING_APPROACH =
  'We position our solutions as affordable and offer a free scoped discovery. Project-specific prices depend on scope and are not established by the available company information.';

const VERIFIED_SUPPORT_APPROACH =
  'We offer round-the-clock post-deployment support. Our cloud/DevOps service has a 99.9% uptime guarantee; do not generalize that guarantee to other services or projects.';

const VERIFIED_CONTACT_DETAILS =
  `Customers can reach our team by phone or WhatsApp at +254 791 614 036 or email ${VERIFIED_ORGANIZATION_CONTACT_EMAIL}. We are based in Kilifi, Kenya. You can request a free consultation/discovery session; we aim to respond to project briefs within 24 hours. Consultation availability and duration need confirmation. Our official website is https://vyqor.co.ke.`;

const UNVERIFIED_BUSINESS_DETAILS =
  'For a particular POS project, we have not confirmed project-specific pricing, completion timelines, phased delivery, maintenance terms or support response levels, offline sales processing or synchronization after connectivity returns, cash or M-Pesa POS payment setup, importing existing records, employee-level sales tracking or permissions, remote phone monitoring, or expense tracking beyond the general POS features. Do not confuse general payment-gateway integrations with a confirmed POS integration, the 48-hour proposal turnaround with a build timeline, or round-the-clock post-deployment support with a project-specific service-level agreement. Do not claim these capabilities or terms; say they need scoping and team confirmation.';

const ORGANIZATIONAL_ENQUIRY_PATTERN =
  /\b(?:who are you|what company|who do you represent|service|services|software|develop(?:ment)?|build|custom|pos|point of sale|retail|website|web[- ]?app|automation|price|pricing|cost|budget|quote|quotation|estimate|project|support|maintenance|phase|phased|timeline|delivery|consultation|consult|contact|reach|email|phone|whatsapp|team|human|person|speak|portfolio|examples? of (?:your|our) work|capabilities|business solutions|what do you do)\b/i;

const PROJECT_ENQUIRY_PATTERN =
  /\b(?:service|services|software|develop(?:ment)?|build|custom|pos|point of sale|retail|website|web[- ]?app|automation|price|pricing|cost|budget|quote|quotation|estimate|project|support|maintenance|phase|phased|timeline|delivery|portfolio|examples? of (?:your|our) work|capabilities|business solutions|what do you do)\b/i;

const LOCATION_ENQUIRY_PATTERN =
  /\b(?:where|location|address|office|based|located)\b/i;
const ORGANIZATIONAL_REFERENCE_PATTERN =
  /\b(?:you|your|company|organization|organisation|MR\s+VYQOR|VYQOR\s+LABS?)\b/i;

export type OrganizationalKnowledge = {
  facts: string[];
  isOrganizationalEnquiry: boolean;
  isProjectEnquiry: boolean;
};

export function retrieveOrganizationalKnowledge(message: string): OrganizationalKnowledge {
  const isOfflineSalesEnquiry =
    /\b(?:offline|without (?:an? )?internet|internet (?:connection|connectivity)|connectivity|connection)\b/i.test(message) &&
    /\b(?:sales?|checkout|transactions?|sync|synchroni[sz]e|process(?:ing)?)\b/i.test(message);
  const isLocationEnquiry = LOCATION_ENQUIRY_PATTERN.test(message) &&
    ORGANIZATIONAL_REFERENCE_PATTERN.test(message);
  const isOrganizationalEnquiry = ORGANIZATIONAL_ENQUIRY_PATTERN.test(message) ||
    isLocationEnquiry || isOfflineSalesEnquiry;
  const isProjectEnquiry = PROJECT_ENQUIRY_PATTERN.test(message) || isOfflineSalesEnquiry;
  if (!isOrganizationalEnquiry) {
    return { facts: [], isOrganizationalEnquiry, isProjectEnquiry };
  }

  const facts = [ORGANIZATIONAL_IDENTITY];
  if (isLocationEnquiry) {
    facts.push(VERIFIED_LOCATION);
  }
  if (isProjectEnquiry) {
    facts.push(
      VERIFIED_COMPANY_PROFILE,
      VERIFIED_SERVICES,
      VERIFIED_DELIVERY_APPROACH,
      VERIFIED_PRICING_APPROACH,
      VERIFIED_SUPPORT_APPROACH,
      UNVERIFIED_BUSINESS_DETAILS,
    );
  } else if (/\b(?:consultation|consult|discovery|strategy call)\b/i.test(message)) {
    facts.push(VERIFIED_DELIVERY_APPROACH);
  }
  if (/\b(?:contact|reach|email|phone|whatsapp|consultation|consult|team|human|person|speak)\b/i.test(message)) {
    facts.push(VERIFIED_CONTACT_DETAILS);
  }
  return { facts, isOrganizationalEnquiry, isProjectEnquiry };
}

export function isExplicitCalendarRequest(message: string) {
  return /\b(?:are you|is (?:wilfred|the team)|will you|can we|could we|when can we|what time can we)\b.{0,60}\b(?:free|available|meet|meeting|consultation|session|appointment)\b/i
      .test(message) ||
    /\b(?:speak|talk|chat|call)\b.{0,60}\b(?:someone|anyone|a person|a human|your team|the team|a team member)\b.{0,60}\b(?:today|tomorrow|tonight|this (?:morning|afternoon|evening|week|weekend)|next week|next month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i
      .test(message) ||
    /\b(?:available|free)\b.{0,40}\b(?:to meet|for (?:a|the) (?:meeting|consultation|session|appointment|call))\b/i
      .test(message) ||
    /\b(?:what times|any (?:open|available) slots|when can we meet)\b/i
      .test(message) ||
    /\b(?:book|schedule|arrange|set up|meet)\b.{0,80}\b(?:today|tomorrow|tonight|this (?:morning|afternoon|evening|week|weekend)|next week|next month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|at\s+\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?)\b/i
      .test(message);
}
