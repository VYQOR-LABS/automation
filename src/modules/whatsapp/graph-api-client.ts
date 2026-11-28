import { config } from '../../config.js';
import { WhatsAppGraphApiError, type MetaGraphErrorPayload } from './graph-api-error.js';

type GraphApiOptions = {
  method?: 'GET' | 'POST' | 'DELETE';
  query?: Record<string, string>;
  body?: Record<string, unknown>;
};

export class WhatsAppGraphApiClient {
  constructor(
    private readonly apiToken: string,
    private readonly businessAccountId: string,
  ) {}

  getBusinessAccountId() {
    if (!this.businessAccountId) {
      throw new Error('WHATSAPP_BUSINESS_ACCOUNT_ID is not configured.');
    }

    return this.businessAccountId;
  }

  async request(path: string, options: GraphApiOptions = {}) {
    if (!this.apiToken) {
      throw new Error('WhatsApp Cloud API credentials are not configured.');
    }

    const url = new URL(
      `https://graph.facebook.com/${config.whatsappApiVersion}/${path}`,
    );
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }

    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });

    if (!response.ok) {
      const errorText = await response.text();
      let payload: MetaGraphErrorPayload | undefined;
      try {
        payload = JSON.parse(errorText) as MetaGraphErrorPayload;
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }
      }

      const metaError = payload?.error;
      throw new WhatsAppGraphApiError(
        metaError?.message ?? 'WhatsApp Graph API request failed.',
        response.status,
        metaError?.code,
        metaError?.fbtrace_id,
        metaError?.error_data?.details,
      );
    }

    return response.json();
  }
}
