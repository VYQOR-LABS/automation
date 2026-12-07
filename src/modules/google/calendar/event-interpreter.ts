export type InterpretedCalendarEvent = {
  id: string;
  recurringEventId?: string;
  originalStartTime?: string;
  recurrence?: string[];
  summary?: string;
  description?: string;
  start?: string;
  end?: string;
  location?: string;
  status?: string;
  transparency?: string;
  organizer?: string;
  attendeeCount?: number;
  myResponseStatus?: string;
  interpretation: {
    allDay: boolean;
    cancelled: boolean;
    responseRequired: boolean;
    responseStatus: string | null;
    recurring: boolean;
  };
};

export function interpretCalendarEvent(
  event: Omit<InterpretedCalendarEvent, 'interpretation'>,
): InterpretedCalendarEvent {
  const responseStatus = event.myResponseStatus ?? null;
  return {
    ...event,
    interpretation: {
      allDay: Boolean(event.start && /^\d{4}-\d{2}-\d{2}$/.test(event.start)),
      cancelled: event.status === 'cancelled',
      responseRequired: responseStatus === 'needsAction',
      responseStatus,
      recurring: Boolean(event.recurringEventId || event.recurrence?.length),
    },
  };
}
