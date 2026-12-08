export function extractDurationMinutes(message: string) {
  const numeric = /\b(\d{1,3})\s*(?:-\s*)?(?:minutes?|mins?)\b/i.exec(message);
  if (numeric) {
    const value = Number(numeric[1]);
    return value > 0 && value <= 480 ? value : undefined;
  }
  if (/\bquarter(?:[- ]of[- ]an?)?[- ]hour\b/i.test(message)) return 15;
  if (/\bhalf[- ]hour\b/i.test(message)) return 30;
  return undefined;
}

export function hasExplicitClockTime(message: string) {
  return /\b(?:(?:at|around|about|by|for)\s*)?(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b/i
    .test(message) ||
    /\b(?:(?:at|around|about|by|for)\s*)?(?:[01]\d|2[0-3]):[0-5]\d\b/i
      .test(message);
}

export function isMeetingTimeProposal(message: string) {
  return hasExplicitClockTime(message) &&
    /\b(?:we should|let['’]?s|let us|we can|can we|could we|how about|what about|do it|make it|works?|suits?|is fine|is good|instead)\b/i
      .test(message) &&
    !/\b(?:not|can't|cannot|won't|rather not)\b/i.test(message);
}

export function isPendingMeetingTimeProposal(
  message: string,
  bookingState: { date: string | null; time: string | null; status: string } | undefined,
  conversationHistory: Array<{ role: string; content: string }> = [],
) {
  if (
    !bookingState?.date ||
    !bookingState.time ||
    !isMeetingTimeProposal(message)
  ) {
    return false;
  }
  if (bookingState.status === 'proposed' || bookingState.status === 'consented') {
    return true;
  }
  if (bookingState.status !== 'none') return false;
  return conversationHistory.slice(-6).some(({ role, content }) =>
    role === 'assistant' &&
    /\b(?:confirm|schedule|meeting|consultation|session|appointment|available|availability)\b/i.test(content) &&
    /\b(?:20\d{2}-\d{2}-\d{2}|today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(content));
}
