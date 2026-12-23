import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';

/**
 * The dashboard calling the API on its own origin (API_ORIGIN). Only the dashboard's exact origin
 * may read responses; writes still need that Origin; the session cookie stays host-only on the
 * API's host; the forms host never answers with CORS; and the dashboard's own host is no longer
 * an API host. Synthetic hosts on reserved domains.
 */
const app = 'https://app.acme.example';
const api = 'api.acme.example';
const forms = 'forms.acme.example';

const start = async (context, overrides = {}) => {
  assert.ok(process.env.MONGODB_URI);
  const server = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: app,
      API_ORIGIN: `https://${api}`,
      PUBLIC_ORIGIN: `https://${forms}`,
      FORMS_SECRET: randomBytes(32).toString('hex'),
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      JOB_RUNNER: 'off',
      ...overrides,
    }),
  );
  context.after(() => server.close());
  await server.listen(0, '127.0.0.1');
  const { port } = new URL(await server.getUrl());
  return (host, path, { method = 'GET', headers = {} } = {}) =>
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
              body:
                text && response.headers['content-type']?.includes('json')
                  ? JSON.parse(text)
                  : text,
            });
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end();
    });
};

const corsHeaders = (headers) =>
  Object.keys(headers).filter((name) => name.startsWith('access-control-'));

const varies = (headers, name) =>
  String(headers.vary ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .includes(name.toLowerCase());

test('only the dashboard’s exact origin may read the API, with credentials', async (context) => {
  const send = await start(context);

  // Errors carry the headers, so the dashboard can read why a request failed.
  const allowed = await send(api, '/api/v1/session', { headers: { Origin: app } });
  assert.equal(allowed.status, 401);
  assert.equal(allowed.body.code, 'unauthenticated');
  assert.equal(allowed.headers['access-control-allow-origin'], app);
  assert.equal(allowed.headers['access-control-allow-credentials'], 'true');
  assert.match(allowed.headers['access-control-expose-headers'], /Content-Disposition/);
  assert.ok(varies(allowed.headers, 'Origin'));

  const unknownRoute = await send(api, '/api/v1/no-such-route', { headers: { Origin: app } });
  assert.equal(unknownRoute.status, 404);
  assert.equal(unknownRoute.headers['access-control-allow-origin'], app);

  for (const origin of [
    'https://evil.example',
    'https://app.acme.example.evil.example',
    'https://evil-app.acme.example',
    'http://app.acme.example',
    'https://app.acme.example:8443',
    `https://${forms}`,
    `https://${api}`,
    'null',
    `${app}/`,
  ]) {
    const refused = await send(api, '/api/v1/session', { headers: { Origin: origin } });
    assert.equal(refused.status, 401, origin);
    assert.deepEqual(corsHeaders(refused.headers), [], origin);
    // Caches keep the answers for different origins apart.
    assert.ok(varies(refused.headers, 'Origin'), origin);
  }
  const noOrigin = await send(api, '/api/v1/session');
  assert.deepEqual(corsHeaders(noOrigin.headers), []);
});

test('preflight: allowed for the dashboard’s methods, refused for anyone else', async (context) => {
  const send = await start(context);
  const preflight = (origin, method = 'PATCH', headers = 'content-type') =>
    send(api, '/api/v1/organizations', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': headers,
      },
    });

  const allowed = await preflight(app);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], app);
  assert.equal(allowed.headers['access-control-allow-credentials'], 'true');
  const methods = allowed.headers['access-control-allow-methods'].split(', ');
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.ok(methods.includes(method), method);
  }
  assert.equal(allowed.headers['access-control-allow-headers'], 'Content-Type');
  assert.equal(allowed.headers['access-control-max-age'], '7200');
  assert.ok(varies(allowed.headers, 'Origin'));

  for (const origin of ['https://evil.example', 'null', `https://${forms}`]) {
    const refused = await preflight(origin);
    assert.equal(refused.status, 403, origin);
    assert.deepEqual(corsHeaders(refused.headers), [], origin);
  }
});

test('writes still need the dashboard’s exact Origin; CORS grants reading only', async (context) => {
  const send = await start(context);
  for (const headers of [{ Origin: 'https://evil.example' }, { Origin: 'null' }, {}]) {
    const refused = await send(api, '/api/v1/organizations', { method: 'POST', headers });
    assert.equal(refused.status, 403, JSON.stringify(headers));
    assert.equal(refused.body.code, 'forbidden');
    assert.deepEqual(corsHeaders(refused.headers), []);
  }
  // From the dashboard the write reaches the session check (no session here).
  const fromDashboard = await send(api, '/api/v1/organizations', {
    method: 'POST',
    headers: { Origin: app, 'Content-Type': 'application/json' },
  });
  assert.equal(fromDashboard.status, 401);
  assert.equal(fromDashboard.headers['access-control-allow-origin'], app);
});

test('the session cookie is host-only, Secure, HttpOnly and Lax on the API’s host', async (context) => {
  const send = await start(context);
  const signedOut = await send(api, '/api/v1/session/logout', {
    method: 'POST',
    headers: { Origin: app },
  });
  assert.equal(signedOut.status, 200);
  const [cookie] = signedOut.headers['set-cookie'] ?? [];
  assert.ok(cookie, 'signing out clears the session cookie');
  assert.match(cookie, /^__Host-nithly_session=;/);
  assert.match(cookie, /; Secure/i);
  assert.match(cookie, /; HttpOnly/i);
  assert.match(cookie, /; SameSite=Lax/i);
  assert.match(cookie, /; Path=\//i);
  assert.doesNotMatch(cookie, /Domain=/i);
});

test('the dashboard’s own host is not an API host; forms never answer with CORS', async (context) => {
  const send = await start(context);
  const onDashboardHost = await send('app.acme.example', '/api/v1/session', {
    headers: { Origin: app },
  });
  assert.equal(onDashboardHost.status, 404);
  assert.deepEqual(corsHeaders(onDashboardHost.headers), []);

  const status = await send(forms, '/api/v1/public/status', { headers: { Origin: app } });
  assert.equal(status.status, 200);
  assert.deepEqual(corsHeaders(status.headers), []);
  const formsPreflight = await send(forms, '/api/v1/public/status', {
    method: 'OPTIONS',
    headers: { Origin: app, 'Access-Control-Request-Method': 'POST' },
  });
  assert.notEqual(formsPreflight.status, 204);
  assert.deepEqual(corsHeaders(formsPreflight.headers), []);
  // Dashboard routes stay off the forms host.
  assert.equal((await send(forms, '/api/v1/session', { headers: { Origin: app } })).status, 404);
  // Health checks answer on the API's host without CORS for strangers.
  const health = await send(api, '/api/v1/health/live');
  assert.equal(health.status, 200);
  assert.deepEqual(corsHeaders(health.headers), []);
});

test('without API_ORIGIN nothing changes: the dashboard’s own host, no CORS', async (context) => {
  const send = await start(context, { API_ORIGIN: undefined });
  const session = await send('app.acme.example', '/api/v1/session', { headers: { Origin: app } });
  assert.equal(session.status, 401);
  assert.deepEqual(corsHeaders(session.headers), []);
  assert.equal((await send(api, '/api/v1/session')).status, 404);
  const preflight = await send('app.acme.example', '/api/v1/organizations', {
    method: 'OPTIONS',
    headers: { Origin: app, 'Access-Control-Request-Method': 'POST' },
  });
  assert.deepEqual(corsHeaders(preflight.headers), []);
});
