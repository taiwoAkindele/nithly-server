import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config.js';
import { Database } from '../dist/database.js';

const origin = 'http://127.0.0.1:5173';

const openInbox = async (context) => {
  if (process.env.NITHLY_TEST_MAILPIT_URL) {
    const url = process.env.NITHLY_TEST_MAILPIT_URL;
    return {
      url,
      message: async (email, subject) => {
        const endpoint = new URL('/view/latest.txt', url);
        endpoint.searchParams.set('query', `to:${email} subject:"${subject}"`);
        const response = await fetch(endpoint);
        return response.ok ? response.text() : undefined;
      },
    };
  }

  const messages = [];
  const inbox = createServer(async (request, response) => {
    assert.equal(request.url, '/api/v1/send');
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    messages.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.writeHead(200).end('{}');
  });
  await new Promise((resolve) => inbox.listen(0, '127.0.0.1', resolve));
  context.after(
    () =>
      new Promise((resolve, reject) => inbox.close((error) => (error ? reject(error) : resolve()))),
  );
  return {
    url: `http://127.0.0.1:${inbox.address().port}`,
    message: async (email, subject) =>
      messages.findLast((entry) => entry.To[0].Email === email && entry.Subject === subject)?.Text,
  };
};

const readEmailValue = async (inbox, email, subject, pattern, previousValue) => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const text = await inbox.message(email, subject);
    const value = text?.match(pattern)?.[0];
    if (value && value !== previousValue) {
      return value;
    }
    await delay(100);
  }
  assert.fail('Account email did not arrive in the test inbox.');
};

const readSignupLink = async (inbox, email) =>
  new URL(await readEmailValue(inbox, email, 'Finish signing up for Nithly', /^https?:\/\/\S+$/m));
const readResetLink = async (inbox, email, previous) =>
  new URL(
    await readEmailValue(inbox, email, 'Reset your Nithly password', /^https?:\/\/\S+$/m, previous),
  );

test('password registration, verified sign-in, one-use reset, and session revocation', async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const inbox = await openInbox(context);
  const app = await createApp(
    readConfig({
      NODE_ENV: 'test',
      APP_ORIGIN: origin,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      AUTH_MAIL_TRANSPORT: 'mailpit',
      AUTH_MAILPIT_URL: inbox.url,
      AUTH_EMAIL_FROM: 'auth@example.test',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const api = (path, json, cookie) =>
    fetch(`${url}/api/v1${path}`, {
      method: json ? 'POST' : 'GET',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(json && { body: JSON.stringify(json) }),
    });
  const email = `password-${randomUUID()}@example.test`;
  const initial = 'synthetic-only passphrase';
  const updated = 'new synthetic-only passphrase';
  const login = (password) => api('/auth/password/sign-in', { email, password });

  const inviteId = randomUUID();
  assert.equal((await api('/auth/password/registration', { email, inviteId })).status, 202);
  const signupLink = await readSignupLink(inbox, email);
  assert.equal(signupLink.origin, origin);
  assert.equal(signupLink.pathname, '/sign-up/complete');
  assert.equal(signupLink.search, '');
  assert.equal(signupLink.href.includes(email), false);
  const verification = new URLSearchParams(signupLink.hash.slice(1)).get('token');
  assert.ok(verification?.length === 43);
  assert.equal((await api('/auth/password/registration/confirm')).status, 404);
  assert.equal((await login(initial)).status, 401);
  const signup = { token: verification, password: initial };
  const completed = await api('/auth/password/registration/confirm', signup);
  assert.equal(completed.status, 200);
  assert.deepEqual(await completed.json(), { ok: true, inviteId });
  assert.equal((await api('/auth/password/registration/confirm', signup)).status, 422);

  const expiredEmail = `expired-${randomUUID()}@example.test`;
  const originalFetch = globalThis.fetch;
  const rejected = context.mock.method(globalThis, 'fetch', (input, init) =>
    String(input) === new URL('/api/v1/send', inbox.url).href
      ? Promise.resolve(new Response(null, { status: 502 }))
      : originalFetch(input, init),
  );
  const failed = await api('/auth/password/registration', { email: expiredEmail });
  rejected.mock.restore();
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).code, 'unavailable');
  assert.equal(
    await app.get(Database).registrationLinks.countDocuments({ email: expiredEmail }),
    0,
  );
  assert.equal((await api('/auth/password/registration', { email: expiredEmail })).status, 202);
  const expired = await readSignupLink(inbox, expiredEmail);
  await app
    .get(Database)
    .registrationLinks.updateOne(
      { email: expiredEmail },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
  const expiredProof = new URLSearchParams(expired.hash.slice(1)).get('token');
  assert.equal(
    (await api('/auth/password/registration/confirm', { token: expiredProof, password: initial }))
      .status,
    422,
  );
  const signedIn = await login(initial);
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.getSetCookie()[0].split(';')[0];
  const session = await api('/session', undefined, cookie);
  assert.equal(session.status, 200);
  const { user } = await session.json();

  const missing = await api('/auth/password/reset', {
    email: `missing-${randomUUID()}@example.test`,
  });
  const reset = await api('/auth/password/reset', { email, inviteId });
  assert.equal(reset.status, 202);
  assert.equal(reset.status, missing.status);
  assert.deepEqual(await reset.json(), await missing.json());
  const expiredReset = await readResetLink(inbox, email);
  assert.equal(expiredReset.origin, origin);
  assert.equal(expiredReset.pathname, '/forgot-password/complete');
  assert.equal(expiredReset.search, '');
  assert.equal(expiredReset.href.includes(email), false);
  const expiredToken = new URLSearchParams(expiredReset.hash.slice(1)).get('token');
  assert.ok(expiredToken?.length === 43);
  const past = new Date(Date.now() - 1000);
  await app
    .get(Database)
    .passwordResets.updateOne(
      { userId: user.id },
      { $set: { expiresAt: past, refreshAfter: past } },
    );
  assert.equal(
    (await api('/auth/password/reset/confirm', { token: expiredToken, password: updated })).status,
    422,
  );
  assert.equal((await api('/auth/password/reset', { email, inviteId })).status, 202);
  const resetLink = await readResetLink(inbox, email, expiredReset.href);
  const token = new URLSearchParams(resetLink.hash.slice(1)).get('token');
  assert.ok(token?.length === 43);
  assert.equal((await api('/auth/password/reset/confirm')).status, 404);
  assert.equal((await api('/session', undefined, cookie)).status, 200);
  assert.equal(
    (await api('/auth/password/reset/confirm', { token: verification, password: updated })).status,
    422,
  );
  const change = { token, password: updated };
  const confirmed = await api('/auth/password/reset/confirm', change);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(await confirmed.json(), { ok: true, inviteId });
  assert.equal((await api('/auth/password/reset/confirm', change)).status, 422);
  assert.equal((await api('/session', undefined, cookie)).status, 401);
  assert.equal((await login(initial)).status, 401);
  assert.equal((await login(updated)).status, 200);

  const existing = await api('/auth/password/registration', { email, inviteId });
  assert.equal(existing.status, 202);
  assert.deepEqual(await existing.json(), { ok: true });
  const signInLink = await readEmailValue(
    inbox,
    email,
    'Continue to your Nithly account',
    /^https?:\/\/\S+$/m,
  );
  assert.equal(signInLink, `${origin}/sign-in?invite=${inviteId}`);
  assert.equal((await api('/auth/password/registration', { email, inviteId })).status, 429);
});
