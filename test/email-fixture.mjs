import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { EmailControl } from '../dist/modules/messaging/index.js';
import { publicOrigin } from './api-fixture.mjs';
import { startAutomation } from './automation-fixture.mjs';

const providerUrl = 'https://api.resend.com/emails';
const webhookKey = randomBytes(24);

/**
 * A stand-in for the email provider that keeps its promises: one email per idempotency key, and
 * a refusal when a key comes back with other content. `answer` decides what it says next.
 */
const provider = (context) => {
  const accepted = [];
  const byKey = new Map();
  const state = { answer: null, calls: 0 };
  const real = globalThis.fetch;
  const reply = (status, body) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  globalThis.fetch = async (input, init) => {
    if (String(input) !== providerUrl) {
      return real(input, init);
    }
    state.calls += 1;
    const key = init.headers['Idempotency-Key'];
    const accept = () => {
      const before = byKey.get(key);
      if (before) {
        return before.body === init.body
          ? reply(200, { id: before.id })
          : reply(409, { name: 'invalid_idempotent_request' });
      }
      const id = randomUUID();
      byKey.set(key, { id, body: init.body });
      accepted.push({ id, key, ...JSON.parse(init.body) });
      return reply(200, { id });
    };
    return state.answer ? state.answer({ accept, reply, init }) : accept();
  };
  context.after(() => {
    globalThis.fetch = real;
  });
  return { accepted, state, reply };
};

/** A workspace allowed to send, with a form that asks for an address. */
export const startEmail = async (context, environment = {}, { allowed = true } = {}) => {
  const mail = provider(context);
  const kit = await startAutomation(context, {
    CUSTOMER_EMAIL_TRANSPORT: 'resend',
    CUSTOMER_EMAIL_FROM: 'confirmations@mail.example.test',
    CUSTOMER_RESEND_API_KEY: 'synthetic',
    CUSTOMER_RESEND_WEBHOOK_SECRET: `whsec_${webhookKey.toString('base64')}`,
    CUSTOMER_EMAIL_SECRET: 'ab'.repeat(32),
    CUSTOMER_EMAIL_PER_SECOND: '1000',
    CUSTOMER_EMAIL_DAILY_LIMIT: '1000000',
    CUSTOMER_EMAIL_MONTHLY_LIMIT: '10000000',
    ...environment,
  });
  const { app, db, orgId, send, site } = kit;
  // What applies to everyone is one record, so each test starts it afresh. Only this fixture's
  // tests send customer email, and they run one after the other.
  await db.emailSettings.deleteMany({});
  await db.emailDays.deleteMany({});
  const control = app.get(EmailControl);
  const by = { by: 'synthetic-operator', reference: 'TEST-1' };
  if (allowed) {
    await control.changeWorkspace(orgId, { action: 'allow' }, by);
  }
  const confirm = (input = {}) => ({
    id: randomUUID(),
    type: 'email.confirmation',
    subject: 'We have your message',
    message: 'Thank you. We’ll answer within a day.',
    link: null,
    replyToId: null,
    ...input,
  });
  /** Something the provider reports, signed as it signs it. */
  const report = async (type, email, { id = randomUUID(), at = new Date(), data = {} } = {}) => {
    const body = JSON.stringify({
      type,
      created_at: at.toISOString(),
      data: {
        ...(email && {
          email_id: email.id,
          to: email.to,
          subject: email.subject,
          tags: Object.fromEntries((email.tags ?? []).map(({ name, value }) => [name, value])),
        }),
        ...data,
      },
    });
    return postReport(body, { id });
  };
  const postReport = (
    body,
    { id = randomUUID(), timestamp = Math.floor(Date.now() / 1000), signature } = {},
  ) =>
    send('/api/v1/public/email-events/resend', {
      body,
      headers: {
        'svix-id': id,
        'svix-timestamp': String(timestamp),
        'svix-signature':
          signature ??
          `v1,${createHmac('sha256', webhookKey).update(`${id}.${timestamp}.${body}`).digest('base64')}`,
      },
    });
  const address = () => `person-${randomUUID()}@example.test`;
  const messageOf = (responseId) => db.emailMessages.findOne({ orgId, responseId });
  const actionOf = async (responseId) => (await kit.storedRun(responseId))?.actions[0];
  /** Responses, each from someone else, all the way through. */
  const respondAll = async (count) => {
    const ids = [];
    for (let index = 0; index < count; index += 1) {
      ids.push(await kit.respond(address()));
    }
    await kit.work();
    return ids;
  };
  assert.ok(publicOrigin && site);
  return {
    ...kit,
    mail,
    control,
    by,
    confirm,
    report,
    postReport,
    address,
    messageOf,
    actionOf,
    respondAll,
  };
};
