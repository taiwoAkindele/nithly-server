import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf, roomForEmail } from './database.mjs';

const appOrigin = 'http://127.0.0.1:5173';
const clientId = 'nithly-test';
const clientSecret = 'test-only-client-secret';
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

const testProvider = async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const codes = new Map();
  const kid = 'integration';
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' };
  const server = createServer(async (request, response) => {
    const send = (status, value) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    };
    const issuer = `http://127.0.0.1:${server.address().port}`;
    switch (request.url) {
      case '/api/v1/send':
        for await (const chunk of request) {
          assert.ok(chunk.length > 0);
        }
        return send(200, { ok: true });
      case '/.well-known/openid-configuration':
        return send(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        });
      case '/keys':
        return send(200, { keys: [jwk] });
      case '/token': {
        const chunks = [];
        for await (const chunk of request) {
          chunks.push(chunk);
        }
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        const code = form.get('code');
        const attempt = codes.get(code);
        codes.delete(code);
        const challenge = createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url');
        if (
          !attempt ||
          attempt.challenge !== challenge ||
          form.get('redirect_uri') !== attempt.redirect ||
          form.get('client_id') !== clientId ||
          form.get('client_secret') !== clientSecret
        ) {
          return send(400, { error: 'invalid_grant' });
        }
        const iat = Math.floor(Date.now() / 1000);
        const payload = [
          encode({ alg: 'RS256', kid }),
          encode({
            iss: issuer,
            aud: clientId,
            exp: iat + 60,
            iat,
            sub: attempt.address,
            email: attempt.address,
            email_verified: true,
            nonce: attempt.nonce,
          }),
        ].join('.');
        const signature = sign('RSA-SHA256', Buffer.from(payload), privateKey).toString(
          'base64url',
        );
        return send(200, {
          access_token: randomUUID(),
          token_type: 'Bearer',
          id_token: `${payload}.${signature}`,
        });
      }
      default:
        return send(404, { error: 'not_found' });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    issuer: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
    authorize(authorizationUrl, address) {
      const query = new URL(authorizationUrl).searchParams;
      const code = randomUUID();
      const redirect = query.get('redirect_uri');
      assert.equal(redirect, `${appOrigin}/api/v1/auth/callback`);
      codes.set(code, {
        address,
        redirect,
        challenge: query.get('code_challenge'),
        nonce: query.get('nonce'),
      });
      const callback = new URL(redirect);
      callback.searchParams.set('state', query.get('state'));
      callback.searchParams.set('code', code);
      return callback.pathname + callback.search;
    },
  };
};

const cookie = (response, name) => {
  const value = response.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`));
  assert.ok(value?.includes('HttpOnly'));
  assert.ok(value.includes('SameSite=Lax'));
  return value.split(';', 1)[0];
};

const body = async (response, status) => {
  const parsed = await response.json();
  assert.equal(response.status, status, JSON.stringify(parsed));
  return parsed;
};

test('the database name is configuration: any valid MongoDB name, whatever the runtime', () => {
  const settings = (overrides) => ({
    APP_ORIGIN: appOrigin,
    MONGODB_URI: 'mongodb://127.0.0.1:27027',
    MONGODB_DATABASE: 'acme_staging',
    ...overrides,
  });
  for (const name of ['acme_staging', 'nithly-qa-2', 'nithly_marketing_prod', 'Demo']) {
    for (const NODE_ENV of [undefined, 'production', 'staging', 'qa']) {
      assert.equal(readConfig(settings({ MONGODB_DATABASE: name, NODE_ENV })).database.name, name);
    }
  }
  for (const name of ['', 'has space', 'has.dot', 'has/slash', 'has$dollar', 'x'.repeat(64)]) {
    assert.throws(() => readConfig(settings({ MONGODB_DATABASE: name })), /MONGODB_DATABASE/);
  }
});

test('accepts a Resend sender with a display name', () => {
  const config = readConfig({
    LOG_LEVEL: 'silent',
    APP_ORIGIN: appOrigin,
    MONGODB_URI: 'mongodb://127.0.0.1:27027',
    MONGODB_DATABASE: 'nithly_marketing_test',
    AUTH_MAIL_TRANSPORT: 'resend',
    AUTH_EMAIL_FROM: 'Nithly Team <team@example.test>',
    AUTH_CODE_SECRET: '1'.repeat(64),
    RESEND_API_KEY: 'test-only-resend-key',
  });
  assert.deepEqual(config.mail.sender, { name: 'Nithly Team', email: 'team@example.test' });
});

test('verified identity, organization retries, invitation acceptance and revocation', async (context) => {
  assert.ok(process.env.MONGODB_URI, 'Set MONGODB_URI to an isolated test replica set.');
  const provider = await testProvider();
  context.after(provider.close);
  const config = readConfig({
    LOG_LEVEL: 'silent',
    JOB_RUNNER: 'off',
    APP_ORIGIN: appOrigin,
    OIDC_ISSUER: provider.issuer,
    OIDC_CLIENT_ID: clientId,
    OIDC_CLIENT_SECRET: clientSecret,
    MONGODB_URI: process.env.MONGODB_URI,
    MONGODB_DATABASE: 'nithly_marketing_test',
    DEFAULT_ORGANIZATION_SEATS: '2',
    AUTH_CODE_SECRET: '1'.repeat(64),
    AUTH_EMAIL_FROM: 'team@example.test',
    AUTH_MAIL_TRANSPORT: 'mailpit',
    AUTH_MAILPIT_URL: process.env.NITHLY_TEST_MAILPIT_URL ?? provider.issuer,
  });
  const app = await createApp(config);
  context.after(() => app.close());
  await roomForEmail(databaseOf(app));
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const request = (path, options = {}) =>
    fetch(new URL(path, url), { redirect: 'manual', ...options });
  const api = (path, { method = 'GET', session, json, origin = appOrigin } = {}) =>
    request(`/api/v1${path}`, {
      method,
      headers: {
        Origin: origin,
        ...(session ? { Cookie: session } : {}),
        ...(json ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(json ? { body: JSON.stringify(json) } : {}),
    });
  const signIn = async (address, invite) => {
    const started = await api('/auth/start', { method: 'POST', json: invite ? { invite } : {} });
    const { authorizationUrl } = await body(started, 200);
    const callback = provider.authorize(authorizationUrl, address);
    const headers = { Cookie: cookie(started, 'nithly_login') };
    const completed = await request(callback, { headers });
    assert.equal(completed.status, 303);
    // Absolute, on the dashboard's origin: the API may be on another one (API_ORIGIN).
    assert.equal(
      completed.headers.get('location'),
      `${appOrigin}${invite ? '/invitations/accept' : '/organizations'}`,
    );
    const session = cookie(completed, 'nithly_session');
    assert.equal(
      (await request(callback, { headers })).headers.get('location'),
      `${appOrigin}/sign-in?error=identity`,
    );
    return session;
  };

  await body(await api('/health/ready'), 200);
  assert.equal((await body(await api('/session'), 401)).code, 'unauthenticated');
  const owner = await signIn(`owner-${randomUUID()}@example.com`);
  const settings = {
    method: 'POST',
    session: owner,
    json: { name: 'Pilot Agency', operationId: randomUUID() },
  };
  assert.equal(
    (await body(await api('/organizations', { ...settings, origin: 'http://127.0.0.1:5174' }), 403))
      .code,
    'forbidden',
  );
  const org = await body(await api('/organizations', settings), 201);
  assert.equal(org.role, 'owner');
  assert.deepEqual(await body(await api('/organizations', settings), 201), org);
  const base = `/organizations/${org.id}`;
  const sendInvite = (email) =>
    api(`${base}/invitations`, {
      method: 'POST',
      session: owner,
      json: { email },
    });
  const attempts = await Promise.all([
    sendInvite(`member-${randomUUID()}@example.com`),
    sendInvite(`member-${randomUUID()}@example.com`),
  ]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
  const invitation = await body(
    attempts.find(({ status }) => status === 201),
    201,
  );
  const memberAddress = invitation.email;
  assert.equal(invitation.delivered, true);
  assert.equal(invitation.url, `${appOrigin}/invitations/${invitation.id}`);
  const invitationPath = `/invitations/${invitation.id}`;
  const seats = () => api(`${base}/seats`, { session: owner });
  assert.deepEqual(await body(await seats(), 200), {
    limit: 2,
    occupied: 1,
    reserved: 1,
    available: 0,
  });
  assert.equal((await body(await sendInvite(memberAddress), 201)).id, invitation.id);
  const unrelated = await signIn(`other-${randomUUID()}@example.com`);
  await body(await api(base, { session: unrelated }), 404);
  await body(await api(invitationPath, { session: unrelated }), 404);
  await body(await api(`${invitationPath}/accept`, { method: 'POST', session: unrelated }), 404);
  const member = await signIn(memberAddress);
  assert.equal(
    (await body(await api(invitationPath, { session: member }), 200)).organizationName,
    org.name,
  );
  assert.equal(
    (await body(await api(`${invitationPath}/accept`, { method: 'POST', session: member }), 200))
      .role,
    'member',
  );
  assert.deepEqual(await body(await seats(), 200), {
    limit: 2,
    occupied: 2,
    reserved: 0,
    available: 0,
  });
  await body(await api(`${invitationPath}/accept`, { method: 'POST', session: member }), 404);
  await body(await api(`${base}/invitations`, { session: member }), 403);
  const roster = await body(await api(`${base}/members`, { session: owner }), 200);
  const memberId = roster.find((row) => row.email === memberAddress)?.id;
  assert.ok(memberId);
  await body(await api(`${base}/members/${memberId}`, { method: 'DELETE', session: owner }), 200);
  assert.equal((await body(await seats(), 200)).available, 1);
  const canceled = await body(await sendInvite(`canceled-${randomUUID()}@example.com`), 201);
  await body(
    await api(`${base}/invitations/${canceled.id}`, { method: 'DELETE', session: owner }),
    200,
  );
  assert.equal((await body(await seats(), 200)).available, 1);
  const expired = await body(await sendInvite(`expired-${randomUUID()}@example.com`), 201);
  await databaseOf(app).invitations.updateOne(
    { _id: expired.id },
    { $set: { expiresAt: new Date(Date.now() - 1000) } },
  );
  assert.equal((await body(await seats(), 200)).available, 1);
  await body(await api(base, { session: member }), 404);
  await body(await api('/session/logout', { method: 'POST', session: owner }), 200);
  await body(await api('/session', { session: owner }), 401);
});
