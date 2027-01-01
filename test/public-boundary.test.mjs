import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { DatabaseStartup } from '../dist/database/database.module.js';
import { Continuity } from '../dist/platform/safety/continuity.js';
import { RateLimitsRepository } from '../dist/common/rate-limits.repository.js';
import { ApiKeyRecords } from '../dist/modules/api-keys/index.js';
import { SubmissionService } from '../dist/modules/submissions/index.js';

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
  assert.ok(overrides?.MONGODB_URI ?? process.env.MONGODB_URI);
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

test('API-key intake only accepts originless JSON on the public host', async (context) => {
  context.mock.method(DatabaseStartup.prototype, 'onModuleInit', async () => {});
  context.mock.method(Continuity.prototype, 'locked', async () => null);
  context.mock.getter(RateLimitsRepository.prototype, 'rateLimits', () => ({
    findOne: async () => null,
    findOneAndUpdate: async () => ({ count: 1 }),
  }));
  const principal = {
    kind: 'api_key',
    keyId: 'synthetic-key',
    orgId: 'synthetic-org',
    websiteId: 'synthetic-website',
    environment: 'production',
  };
  const key = `nk_live_${randomBytes(32).toString('base64url')}`;
  const authenticate = context.mock.method(
    ApiKeyRecords.prototype,
    'authenticate',
    async (value) => (value === key ? principal : null),
  );
  let submitted = false;
  const submit = context.mock.method(SubmissionService.prototype, 'submitApi', async () => {
    const replayed = submitted;
    submitted = true;
    return {
      replayed,
      submissionId: 'synthetic-receipt',
      status: 'accepted',
    };
  });
  const { send: call } = await start(context, { MONGODB_URI: 'mongodb://127.0.0.1:1' });
  const path = '/api/v1/public/integrations/forms/synthetic/submissions';
  const send = (headers, endpoint = path, host = publicHost) =>
    call(host, endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'synthetic-request',
        'Content-Length': Buffer.byteLength('{"answers":{}}'),
        ...headers,
      },
      body: '{"answers":{}}',
    });
  const Authorization = `Bearer ${key}`;
  for (const Origin of ['', publicOrigin, appOrigin, 'null']) {
    const denied = await send({ Authorization, Origin });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'browser_not_allowed');
    assert.equal(denied.headers['cache-control'], 'no-store');
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
  }
  const wrongHost = await send(
    { Origin: appOrigin, Authorization },
    path.toUpperCase(),
    dashboardHost,
  );
  assert.equal(wrongHost.status, 404);
  assert.equal(
    (await send({ Authorization }, '/api/v1/public/forms/synthetic/submissions')).status,
    403,
  );
  assert.equal((await send({ Authorization, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await send({ Cookie: 'nithly_session=synthetic' })).status, 401);
  assert.equal((await send({ Authorization: 'Bearer malformed' })).status, 401);
  assert.equal(authenticate.mock.callCount(), 0);
  const first = await send({ Authorization });
  assert.equal(first.status, 201);
  assert.deepEqual(first.json, { id: 'synthetic-receipt', received: true });
  const replay = await send({ Authorization });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['idempotent-replayed'], 'true');
  assert.equal(submit.mock.callCount(), 2);
});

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

test('analytics ingest is the one other origin exception, on the public host only, capped by batch', async (context) => {
  const { send } = await start(context, { VISIT_ANALYTICS: 'on' });
  const tracking = '00000000-0000-4000-8000-000000000000';
  const post = (host, path, { origin = 'https://customer.example', body = '{}' } = {}) =>
    send(host, path, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'Content-Length': Buffer.byteLength(body),
        Origin: origin,
      },
      body,
    });
  // Any site may send; the service checks its origin against the tracking ID, and says nothing.
  for (const kind of ['events', 'withdraw', 'forget']) {
    const sent = await post(publicHost, `/api/v1/public/analytics/${tracking}/${kind}`);
    assert.equal(sent.status, 204, kind);
    assert.equal(sent.headers['access-control-allow-origin'], undefined);
    assert.equal(sent.headers['set-cookie'], undefined);
  }
  // Only those paths: every other public write still needs the public origin.
  assert.equal((await post(publicHost, `/api/v1/public/analytics/${tracking}/other`)).status, 403);
  assert.equal((await post(publicHost, '/api/v1/public/status')).status, 403);
  // A batch bigger than ANALYTICS_BATCH_BYTES is refused before any work.
  const large = JSON.stringify({ text: 'x'.repeat(9 * 1024) });
  assert.equal(
    (await post(publicHost, `/api/v1/public/analytics/${tracking}/events`, { body: large })).status,
    413,
  );
  // Neither the script nor ingest exists on the dashboard host.
  assert.equal(
    (await post(dashboardHost, `/api/v1/public/analytics/${tracking}/events`)).status,
    404,
  );
  assert.equal((await send(dashboardHost, '/assets/analytics/v1.js')).status, 404);
  assert.equal((await send(publicHost, '/assets/analytics/v1.js')).status, 200);

  // Off unless a deployment says so, whatever the setting of earlier releases says. Without a
  // public host it can't run, and says so rather than failing startup.
  for (const former of [{}, { ANALYTICS: 'on' }, { VISIT_ANALYTICS: 'off' }]) {
    const { analytics } = readConfig(settings(former));
    assert.deepEqual([analytics.enabled, analytics.problem], [false, 'switched_off']);
  }
  const ready = readConfig(settings({ VISIT_ANALYTICS: 'on', ANALYTICS: 'off' }));
  assert.deepEqual([ready.analytics.enabled, ready.analytics.problem], [true, null]);
  const noHost = readConfig(settings({ VISIT_ANALYTICS: 'on', PUBLIC_ORIGIN: undefined }));
  assert.deepEqual([noHost.analytics.enabled, noHost.analytics.problem], [false, 'no_public_host']);
});
