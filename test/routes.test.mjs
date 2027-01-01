import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { isPublicPath } from '../dist/platform/public-host/public-host.js';
import { routesOf } from './route-list.mjs';

/**
 * Authentication is the default. Every route the application registers is listed from Nest's own
 * metadata: each one is either in the reviewed list of public routes below, or refuses a caller
 * without a session. Adding a public route means changing this list, on purpose, in review.
 */
const reviewedPublicRoutes = [
  'GET /api/v1/auth/callback',
  'GET /api/v1/health/account-email',
  'GET /api/v1/health/analytics',
  'GET /api/v1/health/email',
  'GET /api/v1/health/jobs',
  'GET /api/v1/health/live',
  'GET /api/v1/health/ready',
  'GET /api/v1/health/recovery',
  'GET /api/v1/public/status',
  'POST /api/v1/auth/password/registration',
  'POST /api/v1/auth/password/registration/confirm',
  'POST /api/v1/auth/password/reset',
  'POST /api/v1/auth/password/reset/confirm',
  'POST /api/v1/auth/password/sign-in',
  'POST /api/v1/auth/start',
  'POST /api/v1/invitations/:inviteId/join',
  'POST /api/v1/invitations/:inviteId/preview',
  'POST /api/v1/invitations/:inviteId/reject',
  'POST /api/v1/public/analytics/:trackingId/events',
  'POST /api/v1/public/analytics/:trackingId/forget',
  'POST /api/v1/public/analytics/:trackingId/withdraw',
  'POST /api/v1/public/email-events/resend',
  'POST /api/v1/public/forms/:publicId/submissions',
  'POST /api/v1/public/integrations/forms/:publicId/submissions',
  'POST /api/v1/reply-address/answer',
  'POST /api/v1/reply-address/read',
  'POST /api/v1/session/logout',
];
test('public routes are exactly the reviewed list; every other route needs a session', async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const origin = 'http://127.0.0.1:5173';
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: origin,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      JOB_RUNNER: 'off',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();

  const routes = routesOf(app);
  assert.ok(routes.length > 60, `found ${routes.length} routes`);
  const publicRoutes = routes.filter(({ reason }) => reason);
  assert.deepEqual(
    publicRoutes.map(({ method, path }) => `${method} ${path}`).sort(),
    reviewedPublicRoutes,
  );
  for (const { reason } of publicRoutes) {
    assert.ok(typeof reason === 'string' && reason.length > 10, 'each public route says why');
  }

  const guarded = routes.filter(({ reason }) => !reason);
  for (const { method, path } of guarded) {
    const concrete = path.replace(/:[A-Za-z]+/g, () => randomUUID());
    const response = await fetch(new URL(concrete, url), {
      method,
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      ...(method !== 'GET' && { body: '{}' }),
    });
    assert.equal(response.status, 401, `${method} ${path}`);
    assert.equal((await response.json()).code, 'unauthenticated', `${method} ${path}`);
  }
});

test('the public host serves only its own paths, outside the dashboard routes', () => {
  for (const path of ['/f/abc', '/api/v1/public/forms/abc/submissions', '/assets/forms/embed.js']) {
    assert.equal(isPublicPath(path), true, path);
  }
  for (const path of ['/api/v1/session', '/api/v1/organizations', '/api/v1/health/live', '/']) {
    assert.equal(isPublicPath(path), false, path);
  }
});
