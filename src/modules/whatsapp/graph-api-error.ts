export type MetaGraphErrorPayload = {
  error?: {
    message?: string;
    code?: number;
    fbtrace_id?: string;
    error_data?: { details?: string };
  };
};

export class WhatsAppGraphApiError extends Error {
  constructor(
    message: string,
    readonly upstreamStatus: number,
    readonly metaCode?: number,
    readonly fbtraceId?: string,
    readonly details?: string,
  ) {
    super(message);
    this.name = 'WhatsAppGraphApiError';
  }
}
