import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config.js';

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

const extractCode = async (inbox, email, subject) => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const text = await inbox.message(email, subject);
    const code = text?.match(/\b\d{10}\b/)?.[0];
    if (code) {
      return code;
    }
    await delay(100);
  }
  assert.fail('Account code did not arrive in the test inbox.');
};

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

  assert.equal((await api('/auth/password/registration', { email })).status, 202);
  const verification = await extractCode(inbox, email, 'Verify your Nithly email');
  assert.equal((await login(initial)).status, 401);
  const signup = { email, code: verification, password: initial };
  assert.equal((await api('/auth/password/registration/confirm', signup)).status, 200);
  assert.equal((await api('/auth/password/registration/confirm', signup)).status, 422);
  const signedIn = await login(initial);
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await api('/session', undefined, cookie)).status, 200);

  const missing = await api('/auth/password/reset', {
    email: `missing-${randomUUID()}@example.test`,
  });
  const reset = await api('/auth/password/reset', { email });
  assert.equal(reset.status, 202);
  assert.equal(reset.status, missing.status);
  assert.deepEqual(await reset.json(), await missing.json());
  const code = await extractCode(inbox, email, 'Reset your Nithly password');
  const wrongCode = `${(Number(code[0]) + 1) % 10}${code.slice(1)}`;
  assert.equal(
    (await api('/auth/password/reset/confirm', { email, code: wrongCode, password: updated }))
      .status,
    422,
  );
  const change = { email, code, password: updated };
  assert.equal((await api('/auth/password/reset/confirm', change)).status, 200);
  assert.equal((await api('/auth/password/reset/confirm', change)).status, 422);
  assert.equal((await api('/session', undefined, cookie)).status, 401);
  assert.equal((await login(initial)).status, 401);
  assert.equal((await login(updated)).status, 200);
});
