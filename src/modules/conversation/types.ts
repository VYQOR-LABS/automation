export type ConversationMessage = {
  role: 'user' | 'assistant';
  content: string;
};

export type ConversationBookingState = {
  date: string | null;
  time: string | null;
  durationMinutes: number | null;
  meetingType: 'in_person' | 'online' | null;
  status: 'none' | 'proposed' | 'consented' | 'confirmed' | 'cancelled';
};

export type ConversationContext = {
  history: ConversationMessage[];
  summary: string;
  bookingState: ConversationBookingState;
};

export type CustomerConversationContext = {
  history: ConversationMessage[];
  summary: string;
};

export const EMPTY_CONVERSATION_BOOKING_STATE: ConversationBookingState = {
  date: null,
  time: null,
  durationMinutes: null,
  meetingType: null,
  status: 'none',
};
