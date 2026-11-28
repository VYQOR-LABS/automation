import { config } from '../../config.js';
import { logger } from '../../lib/logger.js';
import { WhatsAppGraphApiClient } from './graph-api-client.js';
import { isConfiguredWebhookTarget, parseIncomingMessage, verifyWebhookSignature } from './webhook.js';
export { WhatsAppGraphApiError } from './graph-api-error.js';

export class WhatsAppService {
  private readonly phoneNumberId = config.whatsappPhoneNumberId;
  private readonly apiToken = process.env.WHATSAPP_API_TOKEN ?? '';
  private readonly graphApi = new WhatsAppGraphApiClient(
    this.apiToken,
    config.whatsappBusinessAccountId,
  );

  constructor(private readonly webhookSecret = config.whatsappWebhookSecret) {}

  private getBusinessAccountId() {
    return this.graphApi.getBusinessAccountId();
  }

  private async requestGraphApi(
    path: string,
    options: {
      method?: 'GET' | 'POST' | 'DELETE';
      query?: Record<string, string>;
      body?: Record<string, unknown>;
    } = {},
  ) {
    return this.graphApi.request(path, options);
  }

  async getMessageTemplates(
    options: {
      fields?: string;
      limit?: number;
      status?: string;
      after?: string;
      before?: string;
    } = {},
  ) {
    const query: Record<string, string> = {};
    if (options.fields) query.fields = options.fields;
    if (options.limit !== undefined) query.limit = String(options.limit);
    if (options.status) query.status = options.status.toLowerCase();
    if (options.after) query.after = options.after;
    if (options.before) query.before = options.before;

    return this.requestGraphApi(
      `${encodeURIComponent(this.getBusinessAccountId())}/message_templates`,
      { query },
    );
  }

  async createMessageTemplate(
    template: Record<string, unknown>,
  ) {
    return this.requestGraphApi(
      `${encodeURIComponent(this.getBusinessAccountId())}/message_templates`,
      { method: 'POST', body: template },
    );
  }

  async editMessageTemplate(
    templateId: string,
    update: Record<string, unknown>,
  ) {
    return this.requestGraphApi(encodeURIComponent(templateId), {
      method: 'POST',
      body: update,
    });
  }

  async deleteMessageTemplates(
    options: { name?: string; hsmId?: string; hsmIds?: string[] },
  ) {
    const query: Record<string, string> = {};
    if (options.name) query.name = options.name;
    if (options.hsmId) query.hsm_id = options.hsmId;
    if (options.hsmIds) query.hsm_ids = JSON.stringify(options.hsmIds);

    return this.requestGraphApi(
      `${encodeURIComponent(this.getBusinessAccountId())}/message_templates`,
      { method: 'DELETE', query },
    );
  }

  async getPhoneNumbers(
    options: { fields?: string; accountMode?: 'SANDBOX' | 'LIVE' } = {},
  ) {
    const query: Record<string, string> = {
      fields:
        options.fields ??
        'id,verified_name,code_verification_status,display_phone_number,quality_rating,platform_type,throughput,webhook_configuration',
    };

    if (options.accountMode) {
      query.filtering = JSON.stringify([
        {
          field: 'account_mode',
          operator: 'EQUAL',
          value: options.accountMode,
        },
      ]);
    }

    return this.requestGraphApi(
      `${encodeURIComponent(this.getBusinessAccountId())}/phone_numbers`,
      { query },
    );
  }

  async getPhoneNumber(phoneNumberId: string, fields?: string) {
    return this.requestGraphApi(encodeURIComponent(phoneNumberId), {
      query: {
        fields:
          fields ??
          'display_phone_number,name_status,new_name_status,last_onboarded_time,code_verification_status',
      },
    });
  }

  async registerPhoneNumber(phoneNumberId: string, pin: string) {
    return this.requestGraphApi(
      `${encodeURIComponent(phoneNumberId)}/register`,
      {
        method: 'POST',
        body: {
          messaging_product: 'whatsapp',
          pin,
        },
      },
    );
  }

  verifyWebhookSignature(rawBody: Buffer, signatureHeader?: string) {
    return verifyWebhookSignature(rawBody, signatureHeader, this.webhookSecret);
  }

  async sendTextMessage(to: string, text: string) {
    if (!this.phoneNumberId || !this.apiToken) {
      throw new Error('WhatsApp Cloud API credentials are not configured.');
    }

    this.logMessageRequest({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body: text },
    });

    const response = await fetch(
      `https://graph.facebook.com/${config.whatsappApiVersion}/${this.phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: text },
        }),
      },
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`WhatsApp send failed: ${errorText}`);
    }

    return response.json();
  }

  async sendTemplateMessage(
    to: string,
    template: {
      name: string;
      language: { code: string };
      components?: Array<Record<string, unknown>>;
    },
  ) {
    if (!this.phoneNumberId || !this.apiToken) {
      throw new Error('WhatsApp Cloud API credentials are not configured.');
    }

    this.logMessageRequest({
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template,
    });

    return this.requestGraphApi(`${encodeURIComponent(this.phoneNumberId)}/messages`, {
      method: 'POST',
      body: {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template,
      },
    });
  }

  async sendDirectMessage(
    message: {
      to: string;
      category: 'utility' | 'authentication';
      type: 'text' | 'interactive';
      recipient_type?: 'individual';
      text?: { body: string };
      interactive?: Record<string, unknown>;
      template_name?: string;
    },
  ) {
    if (!this.phoneNumberId || !this.apiToken) {
      throw new Error('WhatsApp Cloud API credentials are not configured.');
    }

    this.logMessageRequest({
      messaging_product: 'whatsapp',
      ...message,
    });

    return this.requestGraphApi(`${encodeURIComponent(this.phoneNumberId)}/messages`, {
      method: 'POST',
      body: {
        messaging_product: 'whatsapp',
        ...message,
      },
    });
  }

  private logMessageRequest(body: Record<string, unknown>) {
    const text = typeof body.text === 'object' && body.text !== null
      ? (body.text as { body?: unknown }).body
      : undefined;
    logger.info(
      {
        method: 'POST',
        url: `https://graph.facebook.com/${config.whatsappApiVersion}/${this.phoneNumberId}/messages`,
        messageType: body.type,
        ...(typeof text === 'string' ? { textLength: text.length } : {}),
      },
      'WhatsApp Graph API request',
    );
  }

  parseIncomingMessage(payload: unknown) {
    return parseIncomingMessage(payload);
  }

  isConfiguredWebhookTarget(
    payload: unknown,
    phoneNumberId = config.whatsappPhoneNumberId,
    businessAccountId = config.whatsappBusinessAccountId,
  ) {
    return isConfiguredWebhookTarget(payload, phoneNumberId, businessAccountId);
  }

}
