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
