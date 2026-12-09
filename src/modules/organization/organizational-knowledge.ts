export function isExplicitCalendarRequest(message: string) {
  return /\b(?:are you|is (?:the team)|will you|can we|could we|when can we|what time can we)\b.{0,60}\b(?:free|available|meet|meeting|consultation|session|appointment)\b/i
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
