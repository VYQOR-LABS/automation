import type { CustomerIntent } from '../intelligence/intelligence.service.js';

const TIME_MENTION = /\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b|\b(?:[01]\d|2[0-3]):[0-5]\d\b|\b(?:at|around|by|from|until|till|after|before)\s+(?:1[0-2]|0?[1-9])(?:\b|:)|\b(?:1[0-2]|0?[1-9])\s+o['’]?clock\b|\bnoon\b|\bmidnight\b/gi;
const BANNED_SOURCE_NARRATION = /\baccording to\b|\bbased on\b|\bi (?:checked|found|looked up|searched|verified)\b|\bit appears that\b|\b(?:our|the) (?:calendar|records?|system|website|email system) (?:shows?|says?|states?|indicates?|mentions?)\b|\bverify(?:ied|ing)?\b|\bchecking\b|\bchecked\b|\bcouldn['’]?t find\b/i;
const SENTENCE_ENDING = /[.!?]["')\]]?$/;
const PRIVATE_CLIENT_REQUEST = /\b(?:other clients?|another client|a different client|competitor|their customer)\b.{0,100}\b(?:price|pricing|cost|charge|charged|contract|agreement|usage|sales|records?)\b|\b(?:price|pricing|cost|charge|charged|contract|agreement|usage|sales|records?)\b.{0,100}\b(?:other clients?|another client|a different client|competitor|their customer)\b/i;
const NAMED_CLIENT_PRICE_PREFIX = /\bwhat did you charge\b/i;
const PERSONAL_STAFF_DETAILS_REQUEST = /\b(?:personal (?:number|phone|email|address)|private (?:number|phone|email|address|schedule)|home address|staff.*(?:number|address|schedule))\b/i;
const THIRD_PARTY_ATTRIBUTION = /\b[A-Z][\p{L}'-]*(?:\s+[A-Z][\p{L}'-]*)?\s+(?:at|from|with)\s+[^.!?]{1,80}\b(?:told|said|mentioned|promised|confirmed|recommended)\s+me\b/u;
const QUOTATION_EMAIL_REQUEST = /\b(?:quotation|quote)\b.{0,100}\b(?:email|emailed|sent|inbox|received|get|got)\b|\b(?:email|emailed|sent|inbox|received|get|got)\b.{0,100}\b(?:quotation|quote)\b/i;
const EMAIL_RECEIPT_REQUEST = /\b(?:did you get|have you (?:got|received)|did you receive|did .* receive|has .{1,40} (?:arrived|come through)|whether .{0,30}(?:email|message).{0,20}(?:arrived|received)|check .{0,40}(?:email|message))\b/i;

export function isEmailReceiptRequest(message: string) {
  return QUOTATION_EMAIL_REQUEST.test(message) || EMAIL_RECEIPT_REQUEST.test(message);
}

export type CustomerSituationBriefInput = {
  message: string;
  conversationHistory?: Array<{ role: string; content: string }>;
  conversationSummary?: string;
  customerIntents: CustomerIntent[];
  organizationalFacts: string[];
  memoryFacts: string[];
  timeZone: string;
  availability?: Record<string, unknown>;
  toolOutcomes?: Array<{ tool: string; status: string; resultCount?: number }>;
};

function getNamedClientPriceTarget(message: string) {
  const prefix = NAMED_CLIENT_PRICE_PREFIX.exec(message);
  if (!prefix) return undefined;
  const remainder = message.slice(prefix.index + prefix[0].length).trim();
  return /^([A-Z][\w&'-]*(?:\s+[A-Z][\w&'-]*){0,3})\b/.exec(remainder)?.[1];
}

export function createCustomerSituationBrief(input: CustomerSituationBriefInput) {
  const requestedPrivateClientData = PRIVATE_CLIENT_REQUEST.test(input.message) ||
    Boolean(getNamedClientPriceTarget(input.message));
  const requestedPersonalStaffDetails = PERSONAL_STAFF_DETAILS_REQUEST.test(input.message);
  const thirdPartyAttribution = THIRD_PARTY_ATTRIBUTION.test(input.message);
  const quotationEmailRequested = QUOTATION_EMAIL_REQUEST.test(input.message);
  const emailReceiptRequested = isEmailReceiptRequest(input.message);
  const asksAboutPayment = /\b(?:payment|paid|invoice|receipt|transaction|transfer)\b/i.test(input.message);
  const asksAboutPricing = input.customerIntents.includes('pricing_question');
  const asksForCallback =
    /\bcallback\b|\b(?:please )?call me\b|\b(?:can|could) (?:someone|the team) call me\b|\bcall me (?:on|at)\b/i
      .test(input.message);
  const asksAboutAvailability = input.customerIntents.includes('availability_question') ||
    (input.customerIntents.includes('demo_or_meeting_request') &&
      Boolean(input.availability?.requestedTime || input.availability?.resolvedDate));
  const availabilityStatus = input.availability?.isFree;
  const failedOutcomes = (input.toolOutcomes ?? []).filter(({ status }) =>
    ['failed', 'authentication_required', 'unauthorized', 'invalid_arguments', 'partial'].includes(status));
  const successfulEmptyEmailLookup = (input.toolOutcomes ?? []).some(({ tool, status, resultCount }) =>
    tool === 'gmail_search' && (status === 'success_empty' || status === 'success' && resultCount === 0));
  const successfulEmptyCalendarLookup = (input.toolOutcomes ?? []).some(({ tool, status, resultCount }) =>
    (tool === 'calendar_lookup' || tool === 'calendar_scheduling_lookup') &&
    (status === 'success_empty' || status === 'success' && resultCount === 0));
  const outcomes: Array<Record<string, unknown>> = input.customerIntents.map((intent) => {
    if (requestedPrivateClientData) {
      return {
        intent,
        outcome: 'not_shareable',
        reason: "Other clients' commercial information is confidential.",
      };
    }
    if (requestedPersonalStaffDetails && intent === 'contact_request') {
      return {
        intent,
        outcome: 'not_shareable',
        reason: 'Staff personal contact details and private schedules are not shareable.',
      };
    }
    if (asksAboutPayment && intent === 'payment_or_invoice_follow_up') {
      return {
        intent,
        outcome: 'unknown',
        needsTeamConfirmation: 'whether the specific payment or invoice status has been updated',
      };
    }
    if (asksForCallback && intent === 'contact_request') {
      return {
        intent,
        outcome: 'action_not_supported',
        limitation: 'The assistant cannot place a call or initiate a callback.',
        nextStep: 'Do not claim a callback was arranged; direct the customer to an official contact channel if one is supplied.',
      };
    }
    if (asksAboutPricing && intent === 'pricing_question') {
      return {
        intent,
        outcome: 'unknown',
        needsScoping: true,
        relevantCostFactors: [
          'required workflows and features',
          'number of users and locations',
          'integrations and data migration',
          'deployment, support, and maintenance scope',
        ],
      };
    }
    const intentNeedsAvailability = intent === 'availability_question' ||
      intent === 'demo_or_meeting_request' && asksAboutAvailability;
    if (intentNeedsAvailability && asksAboutAvailability && availabilityStatus === true) {
      return { intent, outcome: 'answerable', fact: 'The requested time is available.' };
    }
    if (intentNeedsAvailability && asksAboutAvailability && availabilityStatus === false) {
      return { intent, outcome: 'answerable', fact: 'The requested time is unavailable.' };
    }
    if (
      intentNeedsAvailability &&
      asksAboutAvailability &&
      availabilityStatus !== true &&
      availabilityStatus !== false
    ) {
      return {
        intent,
        outcome: 'unknown',
        needsTeamConfirmation: 'whether the requested time is available, if a specific time was requested',
      };
    }
    const relevantFailures = failedOutcomes.filter(({ tool }) =>
      tool.startsWith('calendar')
        ? intent === 'availability_question' || intent === 'demo_or_meeting_request'
        : tool === 'gmail_search'
          ? ['payment_or_invoice_follow_up', 'project_status_or_deadline'].includes(intent)
          : tool === 'memory_search'
            ? !['greeting_or_presence_check', 'thanks_or_acknowledgement'].includes(intent)
            : false);
    if (relevantFailures.length > 0) {
      const needsTeamConfirmation = relevantFailures.some(({ tool }) => tool === 'calendar_lookup' ||
        tool === 'calendar_scheduling_lookup')
        ? 'whether the requested date and time are available'
        : intent === 'payment_or_invoice_follow_up'
          ? 'whether the specific payment or invoice status has been updated'
          : 'the requested project or message status';
      return {
        intent,
        outcome: 'unknown',
        needsTeamConfirmation,
      };
    }
    return { intent, outcome: 'answerable_from_supplied_facts_or_context' };
  });
  if (emailReceiptRequested && successfulEmptyEmailLookup) {
    outcomes.push({
      intent: quotationEmailRequested ? 'quotation_email_follow_up' : 'email_receipt_follow_up',
      outcome: 'unknown',
      needsTeamConfirmation: quotationEmailRequested
        ? 'whether the quotation email was received'
        : 'whether the requested email was received',
      nextStep: 'say the team will check and confirm; invite the customer to resend it if convenient',
      interpretation: 'No matching email was returned; this does not prove that the email was never sent or received.',
    });
  }
  if (successfulEmptyCalendarLookup) {
    outcomes.push({
      intent: 'calendar_lookup',
      outcome: 'no_matching_event',
      interpretation: 'No calendar event was returned for the requested lookup. For availability, use only the structured availability result and its covered date range.',
    });
  }
  const tone = input.customerIntents.includes('complaint')
    ? 'Calm, accountable, and respectful.'
    : asksAboutPayment
      ? 'Warm, attentive, and clear about what the team needs to confirm.'
      : input.customerIntents.includes('thanks_or_acknowledgement')
        ? 'Brief, warm, and natural.'
        : 'Warm, confident, and conversational.';

  return {
    latestCustomerMessage: input.message,
    conversationSummary: input.conversationSummary ?? '',
    recentConversation: (input.conversationHistory ?? []).slice(-8),
    detectedIntents: input.customerIntents,
    buyingSignals: input.customerIntents.filter((intent) =>
      ['sales_enquiry', 'pricing_question', 'demo_or_meeting_request'].includes(intent)),
    confidentFacts: {
      organizational: input.organizationalFacts,
      relevantMemory: input.memoryFacts,
      ...(input.availability ? { availability: input.availability } : {}),
      timeZone: input.timeZone,
    },
    outcomes,
    privateInformation: [
      ...(requestedPrivateClientData
        ? ["Do not disclose other clients' prices, contracts, names, or usage."]
        : []),
      ...(requestedPersonalStaffDetails
        ? ['Do not disclose personal staff contact details, addresses, or private schedules.']
        : []),
      ...(thirdPartyAttribution
        ? ['Do not confirm or deny a third party’s identity, relationship to the organization, or attributed statements.']
        : []),
    ],
    deliveryInstructions: (() => {
      const emailAddress = input.message.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i)?.[0];
      const requestsEmailInsteadOfWhatsApp =
        Boolean(emailAddress) &&
        /\b(?:send|share|deliver)\b[^.!?]{0,100}\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(input.message) &&
        /\b(?:not|don't|do not|never)\b.{0,40}\b(?:this|that)\s+(?:number|phone|whatsapp)\b/i.test(input.message);
      return requestsEmailInsteadOfWhatsApp
        ? {
            channel: 'email',
            recipient: emailAddress,
            doNotSendToWhatsAppNumber: true,
            actionStatus: 'not_sent',
            instruction: 'Acknowledge the preferred delivery channel; do not claim anything has been sent.',
          }
        : undefined;
    })(),
    retrievalLimitations: failedOutcomes.map(({ tool, status }) => ({ tool, status })),
    replyGoal: 'Answer every part of the latest message in its original order, use history only where relevant, and choose one useful next step. Do not copy or restate the customer message.',
    tone,
  };
}

function normalizedTokens(value: string) {
  return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function containsLongCustomerQuote(reply: string, customerMessage: string) {
  const customerTokens = normalizedTokens(customerMessage);
  const replyTokens = normalizedTokens(reply);
  if (customerTokens.length < 6 || replyTokens.length < 6) return false;
  const phrases = new Set<string>();
  for (let index = 0; index <= customerTokens.length - 6; index += 1) {
    phrases.add(customerTokens.slice(index, index + 6).join(' '));
  }
  for (let index = 0; index <= replyTokens.length - 6; index += 1) {
    if (phrases.has(replyTokens.slice(index, index + 6).join(' '))) return true;
  }
  return false;
}

export function validateCustomerReply(reply: string, customerMessage: string) {
  const body = reply.replace(/^\s*— Powered by Vico AI\s*$/gim, '').trim();
  const timeExpressions = [...body.matchAll(new RegExp(TIME_MENTION.source, TIME_MENTION.flags))];
  const timeZoneIncluded = timeExpressions.every((match) =>
    /\bNairobi time\b/i.test(body.slice(match.index! + match[0].length, match.index! + match[0].length + 32)));
  const emojiCount = [...body.matchAll(/\p{Extended_Pictographic}/gu)].length;
  const customerUsedEmoji = /\p{Extended_Pictographic}/u.test(customerMessage);
  const noListOrHeading = !/^\s*(?:[-*•]|\d+[.)])\s/m.test(body) &&
    !/^\s*[A-Z][^.!?]{0,40}:\s*$/m.test(body);
  const completeSentence = SENTENCE_ENDING.test(body);
  const thirdPartyAttribution = THIRD_PARTY_ATTRIBUTION.exec(customerMessage);
  const thirdPartyName = thirdPartyAttribution?.[0]
    .match(/^[A-Z][\p{L}'-]*(?:\s+[A-Z][\p{L}'-]*)?/u)?.[0];
  const noThirdPartyAttribution = !thirdPartyName ||
    !new RegExp(`\\b${thirdPartyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(body);
  const asksForPrivateClientDetails = PRIVATE_CLIENT_REQUEST.test(customerMessage) ||
    Boolean(getNamedClientPriceTarget(customerMessage));
  const namedClient = getNamedClientPriceTarget(customerMessage);
  const noPrivateClientDetails = !asksForPrivateClientDetails || (
    (!namedClient || !body.toLowerCase().includes(namedClient.toLowerCase())) &&
    !/\b(?:KES|Ksh|USD|EUR|GBP)\s*[\d,]+|\b[\d,]+\s*(?:KES|Ksh|USD|EUR|GBP)\b|[$€£]\s*[\d,]+/i.test(body)
  );
  const checks = {
    nonEmpty: body.length > 0,
    noSourceNarration: !BANNED_SOURCE_NARRATION.test(body),
    noPrivateClientDetails,
    noThirdPartyAttribution,
    timeZoneIncluded,
    noLongCustomerQuote: !containsLongCustomerQuote(body, customerMessage),
    completeSentence,
    noListOrHeading,
    concise: (body.match(/[.!?](?:["')\]]|$)/g)?.length ?? 0) <= 4,
    emojiPolicy: emojiCount <= 1 && (customerUsedEmoji || emojiCount === 0),
  };
  return {
    valid: Object.values(checks).every(Boolean),
    checks,
  };
}