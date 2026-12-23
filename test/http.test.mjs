import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';

/**
 * Transport rules that depend on configuration only: strict transport security wherever an origin
 * is HTTPS, request IDs kept only from trusted proxies, forwarded headers believed only from the
 * configured addresses.
 */
const start = async (context, overrides = {}) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: 'https://app.acme.example',
      PUBLIC_ORIGIN: 'https://forms.acme.example',
      FORMS_SECRET: randomBytes(32).toString('hex'),
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      JOB_RUNNER: 'off',
      ...overrides,
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const { port } = new URL(await app.getUrl());
  return (host, path, headers = {}) =>
    new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        { host: '127.0.0.1', port, path, headers: { Host: host, ...headers } },
        (response) => {
          response.resume();
          response.on('end', () =>
            resolve({ status: response.statusCode, headers: response.headers }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end();
    });
};

test('HTTPS origins get strict transport security on both hosts; loopback HTTP does not', async (context) => {
  const send = await start(context);
  const dashboard = await send('app.acme.example', '/api/v1/session');
  assert.equal(dashboard.status, 401);
  assert.match(dashboard.headers['strict-transport-security'], /max-age=\d+/);
  const forms = await send('forms.acme.example', '/api/v1/public/status');
  assert.equal(forms.status, 200);
  assert.match(forms.headers['strict-transport-security'], /max-age=\d+/);

  const local = await start(context, {
    APP_ORIGIN: 'http://127.0.0.1:5173',
    PUBLIC_ORIGIN: 'http://forms.localhost:3001',
  });
  const plain = await local('127.0.0.1:5173', '/api/v1/session');
  assert.equal(plain.status, 401);
  assert.equal(plain.headers['strict-transport-security'], undefined);
});

test('request IDs from trusted proxies are kept; others are replaced', async (context) => {
  const id = 'edge-7f3a9c21-req';
  const untrusted = await start(context);
  const replaced = await untrusted('app.acme.example', '/api/v1/session', { 'X-Request-ID': id });
  assert.notEqual(replaced.headers['x-request-id'], id);

  const trusted = await start(context, { TRUST_PROXY: '127.0.0.0/8' });
  const kept = await trusted('app.acme.example', '/api/v1/session', { 'X-Request-ID': id });
  assert.equal(kept.headers['x-request-id'], id);
  for (const malformed of ['short', 'has space in it', `${'x'.repeat(129)}`, 'a@b.example.test']) {
    const response = await trusted('app.acme.example', '/api/v1/session', {
      'X-Request-ID': malformed,
    });
    assert.notEqual(response.headers['x-request-id'], malformed, malformed);
  }
});

test('forwarded host names are believed only from configured proxy ranges', async (context) => {
  const forwarded = { 'X-Forwarded-Host': 'forms.acme.example' };
  // The peer is 127.0.0.1: inside the first range, outside the second.
  const inside = await start(context, { TRUST_PROXY: '127.0.0.0/8' });
  assert.equal(
    (await inside('internal-service:3000', '/api/v1/public/status', forwarded)).status,
    200,
  );
  const outside = await start(context, { TRUST_PROXY: '10.0.0.0/8' });
  assert.equal(
    (await outside('internal-service:3000', '/api/v1/public/status', forwarded)).status,
    404,
  );
  // Without a trusted proxy, an internal host name reaches neither surface; health still answers.
  const none = await start(context);
  assert.equal((await none('internal-service:3000', '/api/v1/public/status')).status, 404);
  assert.equal((await none('internal-service:3000', '/api/v1/session')).status, 404);
  assert.equal((await none('internal-service:3000', '/api/v1/health/live')).status, 200);
});
