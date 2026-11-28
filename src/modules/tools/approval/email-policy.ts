const SENSITIVE_EMAIL_RULES: Array<{ reason: string; pattern: RegExp }> = [
  {
    reason: 'credentials or access secrets',
    pattern: /\b(password|passphrase|api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|credential|private[\s_-]?key|client[\s_-]?secret)\b/i,
  },
  {
    reason: 'confidential or proprietary information',
    pattern: /\b(confidential|proprietary|trade secret|non[- ]public|internal[- ]only|classified)\b/i,
  },
  {
    reason: 'sensitive financial or banking information',
    pattern: /\b(bank account|routing number|account number|credit card|cvv|wire transfer|banking details|financial commitment|financial report|invoice|payment|budget|salary|compensation|tax return|investment|reimbursement)\b/i,
  },
  {
    reason: 'sensitive personal information',
    pattern: /\b(social security|ssn|passport number|medical record|health information|date of birth)\b/i,
  },
  {
    reason: 'legal agreement or business commitment',
    pattern: /\b(legal agreement|contract|binding agreement|hereby agree|commit to|accept the terms|sign on behalf|approve the proposal|authorize payment|accept the offer)\b/i,
  },
];

export function validateOutgoingEmail(input: {
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  body: string;
}) {
  const isValidRecipientList = (value: string) =>
    value.length <= 2048 &&
    value.split(',').every((recipient) =>
      recipient.trim().length <= 254 &&
      /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(recipient.trim()),
    );
  if (
    !isValidRecipientList(input.to) ||
    (input.cc !== undefined && !isValidRecipientList(input.cc)) ||
    (input.bcc !== undefined && !isValidRecipientList(input.bcc)) ||
    /[\r\n]/.test(input.to) ||
    /[\r\n]/.test(input.cc ?? '') ||
    /[\r\n]/.test(input.bcc ?? '')
  ) {
    throw new Error('Email recipients must be valid comma-separated email addresses.');
  }
  if (
    !input.subject.trim() ||
    input.subject.length > 998 ||
    /[\r\n]/.test(input.subject)
  ) {
    throw new Error('Email subject must be non-empty and contain no line breaks.');
  }
  if (!input.body.trim() || input.body.length > 1_000_000) {
    throw new Error('Email body must be non-empty and no larger than 1 MB.');
  }
}

export function classifyEmailSensitivity(
  input: { subject: string; body: string },
  additionalKeywords: readonly string[] = [],
) {
  const content = `${input.subject}\n${input.body}`;
  for (const rule of SENSITIVE_EMAIL_RULES) {
    if (rule.pattern.test(content)) {
      return { sensitive: true, reason: rule.reason };
    }
  }

  const configuredKeyword = additionalKeywords.find((keyword) =>
    keyword.trim() && content.toLowerCase().includes(keyword.trim().toLowerCase()),
  );
  if (configuredKeyword) {
    return {
      sensitive: true,
      reason: `configured sensitive term: ${configuredKeyword.trim()}`,
    };
  }

  return {
    sensitive: false,
    reason: 'No configured sensitive-content indicators were detected.',
  };
}
