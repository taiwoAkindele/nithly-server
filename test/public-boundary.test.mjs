import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';

const appOrigin = 'http://127.0.0.1:5173';
const publicOrigin = 'http://forms.nithly.localhost:3001';

const settings = (overrides = {}) => ({
  LOG_LEVEL: 'silent',
  APP_ORIGIN: appOrigin,
  PUBLIC_ORIGIN: publicOrigin,
  MONGODB_URI: process.env.MONGODB_URI,
  MONGODB_DATABASE: 'nithly_marketing_test',
  AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
  FORMS_SECRET: randomBytes(32).toString('hex'),
  JOB_RUNNER: 'off',
  ...overrides,
});

/** `fetch` can't set Host, so requests go through node:http with the host given explicitly. */
const start = async (context, overrides) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(readConfig(settings(overrides)));
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const { port } = new URL(await app.getUrl());
  const send = (host, path, { method = 'GET', headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        { host: '127.0.0.1', port, path, method, headers: { Host: host, ...headers } },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString();
            resolve({
              status: response.statusCode,
              headers: response.headers,
              json: text.startsWith('{') ? JSON.parse(text) : undefined,
            });
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  return { send };
};

const dashboardHost = '127.0.0.1:5173';
const publicHost = 'forms.nithly.localhost:3001';

test('configuration refuses a public origin that would share cookies or lacks HTTPS', () => {
  assert.throws(
    () => readConfig(settings({ PUBLIC_ORIGIN: 'http://127.0.0.1:3001' })),
    /different host name/,
  );
  assert.throws(
    () => readConfig(settings({ PUBLIC_ORIGIN: 'http://forms.nithly.localhost:3001/path' })),
    /canonical/,
  );
  assert.throws(() => readConfig(settings({ PUBLIC_ORIGIN: 'http://forms.example.com' })), /HTTPS/);
  assert.throws(() => readConfig(settings({ FORMS_SECRET: undefined })), /FORMS_SECRET/);
  assert.throws(() => readConfig(settings({ TRUST_PROXY: 'everyone' })), /TRUST_PROXY/);
  const config = readConfig(settings());
  assert.equal(config.surfaces.public?.hostname, 'forms.nithly.localhost');
  assert.equal(config.http.trustProxy, false);
  assert.equal(readConfig(settings({ PUBLIC_ORIGIN: undefined })).surfaces.public, undefined);
});

test('each host name serves only its own routes, and unknown host names get nothing', async (context) => {
  const { send } = await start(context);

  const publicStatus = await send(publicHost, '/api/v1/public/status');
  assert.equal(publicStatus.status, 200);
  assert.deepEqual(publicStatus.json, { ok: true });
  // Framing is forbidden by default, with no X-Frame-Options to conflict with a form's policy.
  assert.match(publicStatus.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(publicStatus.headers['x-frame-options'], undefined);
  assert.equal(publicStatus.headers['set-cookie'], undefined);
  assert.equal(publicStatus.headers['referrer-policy'], 'same-origin');

  // Dashboard routes don't exist on the public host, even with a session cookie attached.
  const dashboardOnPublic = await send(publicHost, '/api/v1/session', {
    headers: { Cookie: 'nithly_session=synthetic-session-value' },
  });
  assert.equal(dashboardOnPublic.status, 404);
  assert.equal((await send(publicHost, '/api/v1/organizations')).status, 404);

  // Public routes don't exist on the dashboard host, which keeps its own headers.
  const publicOnDashboard = await send(dashboardHost, '/api/v1/public/status');
  assert.equal(publicOnDashboard.status, 404);
  assert.equal(publicOnDashboard.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal((await send(dashboardHost, '/f/anything')).status, 404);
  assert.equal((await send(dashboardHost, '/api/v1/session')).status, 401);

  // Unrecognised host names reach neither surface. Health checks answer on any host.
  for (const path of ['/api/v1/session', '/api/v1/public/status', '/f/anything']) {
    assert.equal((await send('nithly.attacker.example', path)).status, 404, path);
  }
  assert.equal((await send('10.0.0.7:3000', '/api/v1/health/live')).status, 200);
});

test('public writes need the public origin and respect their own body limit', async (context) => {
  const { send } = await start(context);
  const post = (origin, body) =>
    send(publicHost, '/api/v1/public/status', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(origin && { Origin: origin }),
      },
      body,
    });

  assert.equal((await post(undefined, '{}')).status, 403);
  assert.equal((await post(appOrigin, '{}')).status, 403);
  assert.equal((await post('https://customer.example', '{}')).status, 403);
  // The right origin passes the guard; there is no such POST route yet.
  assert.equal((await post(publicOrigin, '{}')).status, 404);

  const large = JSON.stringify({ text: 'x'.repeat(129 * 1024) });
  assert.equal((await post(publicOrigin, large)).status, 413);
  const allowed = JSON.stringify({ text: 'x'.repeat(100 * 1024) });
  assert.equal((await post(publicOrigin, allowed)).status, 404);

  // The dashboard keeps its smaller limit.
  const dashboard = await send(dashboardHost, '/api/v1/organizations', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(allowed),
      Origin: appOrigin,
    },
    body: allowed,
  });
  assert.equal(dashboard.status, 413);
});

test('forwarded host names are believed only from trusted proxies', async (context) => {
  const untrusted = await start(context);
  const forwarded = { 'X-Forwarded-Host': publicHost };
  assert.equal(
    (await untrusted.send(dashboardHost, '/api/v1/public/status', { headers: forwarded })).status,
    404,
  );

  const trusted = await start(context, { TRUST_PROXY: 'loopback' });
  assert.equal(
    (await trusted.send(dashboardHost, '/api/v1/public/status', { headers: forwarded })).status,
    200,
  );
});

test('without a public origin there are no public routes at all', async (context) => {
  const { send } = await start(context, { PUBLIC_ORIGIN: undefined });
  assert.equal((await send(publicHost, '/api/v1/public/status')).status, 404);
  assert.equal((await send(dashboardHost, '/api/v1/public/status')).status, 404);
  assert.equal((await send(dashboardHost, '/api/v1/session')).status, 401);
});
