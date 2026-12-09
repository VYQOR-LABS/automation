import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AiProviderInput } from '../src/modules/ai/provider.js';
import {
  findUnapprovedCustomerDetails,
  shouldIncludeCompanyWebsite,
  type VerifiedCompanyFacts,
} from '../src/modules/organization/company-facts.js';
import { composeReply } from '../src/modules/whatsapp/compose-reply.js';

const website = ['https:', '', 'vyqor.co.ke'].join('/');
const companyFacts: VerifiedCompanyFacts = {
  companyName: 'VYQOR LABS',
  website,
  businessHours: '',
  timeZone: 'Africa/Nairobi',
  contactRoutes: [],
};

function replyProvider(replies: string[], requests: AiProviderInput[] = []) {
  let index = 0;
  return {
    requests,
    provider: {
      async generateReply(input: AiProviderInput) {
        requests.push(input);
        const content = replies[Math.min(index, replies.length - 1)]!;
        index += 1;
        return { provider: 'test', model: 'test-model', content };
      },
    },
  };
}

test('twenty distinct customer replies use only the verified company website', async () => {
  for (let index = 0; index < 20; index += 1) {
    const { provider } = replyProvider([
      `For option ${index + 1}, find the details on our website at ${website}.`,
    ]);
    const reply = await composeReply({
      provider,
      userId: 'owner-1',
      ownerName: 'Wilfred',
      customerMessage: `What do you do? Please tell me about option ${index + 1}.`,
      summary: {
        intent: 'general_response',
        requestedTime: null,
        isFree: null,
        alternatives: [],
        bookingStatus: 'not_booked',
      },
      companyFacts,
    });
    assert.deepEqual(findUnapprovedCustomerDetails(reply, companyFacts), []);
    const urls = (reply.match(/\b(?:https?:\/\/|www\.)[^\s<>"']+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/gi) ?? [])
      .map((url) => url.replace(/[.,!?;:)\]}]+$/g, ''));
    assert.deepEqual(urls, [website]);
  }
});

test('rejects a wrong URL and rewrites without any unapproved address', async () => {
  const { provider, requests } = replyProvider([
    'You can find more information at mrvyqorlab.com.',
    'Thanks for asking. The team can help with the details you need.',
  ]);
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'What do you do?',
    summary: {
      intent: 'general_response',
      requestedTime: null,
      isFree: null,
      alternatives: [],
      bookingStatus: 'not_booked',
    },
    companyFacts,
  });

  assert.equal(requests.length, 2);
  assert.match(requests[1]!.systemPrompt ?? '', /mrvyqorlab\.com/);
  assert.match(requests[1]!.systemPrompt ?? '', /remove these unapproved details/i);
  assert.doesNotMatch(reply, /mrvyqorlab\.com/i);
  assert.deepEqual(findUnapprovedCustomerDetails(reply, companyFacts), []);
});

test('rejects invented email, phone, and payment numbers before returning the clean rewrite', async () => {
  const { provider, requests } = replyProvider([
    'Email us at invented@example.test, call +1 202 555 0198, or use paybill 765432.',
    'Thanks for contacting us. The team can help with your request.',
  ]);
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'How can I contact you?',
    summary: {
      intent: 'general_response',
      requestedTime: null,
      isFree: null,
      alternatives: [],
      bookingStatus: 'not_booked',
    },
    companyFacts,
  });

  assert.equal(requests.length, 2);
  for (const value of ['invented@example.test', '+1 202 555 0198', '765432']) {
    assert.ok(
      `${requests[1]!.systemPrompt ?? ''}\n${requests[1]!.message}`.includes(value),
      `rewrite request should name ${value}`,
    );
  }
  assert.deepEqual(findUnapprovedCustomerDetails(reply, companyFacts), []);
});

test('rejects an unverified company-name variant', () => {
  assert.deepEqual(
    findUnapprovedCustomerDetails('MR VYQOR LAB can help with that.', companyFacts),
    [{ type: 'company name', value: 'MR VYQOR LAB' }],
  );
});

test('does not append the website to support, payment, scheduling, or urgent replies', () => {
  assert.equal(shouldIncludeCompanyWebsite('The POS is not working; staff are waiting.', ['existing_client_support']), false);
  assert.equal(shouldIncludeCompanyWebsite('I sent the payment; please confirm.', ['payment_or_invoice_follow_up']), false);
  assert.equal(shouldIncludeCompanyWebsite('Is Thursday at 2pm available?', ['availability_question']), false);
  assert.equal(shouldIncludeCompanyWebsite('What do you do?', ['general_services_question']), true);
});

test('rejects the verified website when it is not relevant to the customer request', async () => {
  const { provider, requests } = replyProvider([
    `The team is helping with the support issue. Find us at ${website}.`,
    'I understand this is disrupting your work. The team is being told this needs urgent attention.',
  ]);
  const reply = await composeReply({
    provider,
    userId: 'owner-1',
    ownerName: 'Wilfred',
    customerMessage: 'The POS is down and my staff are waiting.',
    summary: {
      intent: 'existing_client_support',
      requestedTime: null,
      isFree: null,
      alternatives: [],
      bookingStatus: 'not_booked',
    },
    companyFacts,
  });

  assert.equal(requests.length, 2);
  assert.match(requests[1]!.systemPrompt ?? '', /website when it is not useful/i);
  assert.doesNotMatch(reply, /vyqor\.co\.ke/i);
});
