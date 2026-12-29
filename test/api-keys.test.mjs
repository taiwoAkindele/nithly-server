import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { startApiFixture } from './api-fixture.mjs';

test('a name-only website key uses the verified intake path and is isolated to its website', async (context) => {
  const { db, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace(), { consent: false });
  const sibling = await website(target);
  const unverified = await website(target, { verified: false });
  const created = await target.dashboard(`${target.websitePath}/api-keys`, {
    method: 'POST',
    body: { name: 'Website integration' },
  });
  assert.equal(created.status, 201);
  const { secret, key } = created.body;
  assert.match(secret, /^nk_[A-Za-z0-9_-]{43}$/u);
  assert.equal(key.prefix, secret.slice(0, 12));
  assert.equal((await sibling.submit(secret)).status, 404);
  const other = await unverified.create();
  const blocked = await unverified.submit(other.body.secret);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'form_closed');

  const attempt = randomUUID();
  const first = await target.submit(secret, { key: attempt });
  const replay = await target.submit(secret, { key: attempt });
  assert.equal(first.status, 201);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, first.body);
  const submissionId = first.body.id;
  assert.equal(await db.submissions.countDocuments({ formId: target.formId }), 1);
  assert.equal(await db.conversions.countDocuments({ submissionId, status: 'counted' }), 1);
  assert.equal(await db.jobs.countDocuments({ key: `submission.notify:${submissionId}` }), 1);
});

test('API keys are scoped, visible once, repeatably revoked and permanently revoked on archive', async (context) => {
  const { db, logs, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const sibling = await website(target);
  const path = `${target.websitePath}/api-keys`;
  assert.equal((await target.dashboard(path, { cookie: target.member })).status, 403);
  assert.equal((await target.dashboard(path, { cookie: target.outsider })).status, 404);

  const live = await target.create('production', '  CRM integration  ');
  const second = await target.create('production');
  // A test key is refused, whoever asks: dashboards from before test mode was retired can.
  const refused = await target.create('development');
  assert.equal(refused.status, 422);
  assert.equal(refused.body.code, 'validation_failed');
  const other = await sibling.create('production');
  assert.equal(live.status, 201);
  assert.equal(live.headers['cache-control'], 'no-store');
  assert.match(live.body.secret, /^nk_live_[\w-]{43}$/u);
  const { key, secret } = live.body;
  assert.equal(key.name, 'CRM integration');
  assert.equal(key.prefix, secret.slice(0, 12));
  assert.equal(key.lastUsedAt, null);
  const stored = await db.apiKeys.findOne({ _id: key.id });
  assert.equal(stored.verifier, tokenHash(secret));
  const list = await target.dashboard(path);
  assert.deepEqual(
    new Set(list.body.active.map(({ id }) => id)),
    new Set([key.id, second.body.key.id]),
  );
  assert.equal(JSON.stringify(list).includes(stored.verifier), false);
  assert.equal(JSON.stringify(list).includes(secret), false);

  const revoke = `${path}/${key.id}/revoke`;
  assert.equal(
    (
      await sibling.dashboard(`${sibling.websitePath}/api-keys/${key.id}/revoke`, {
        method: 'POST',
      })
    ).status,
    404,
  );
  const revoked = await target.dashboard(revoke, { method: 'POST' });
  assert.equal(revoked.status, 200);
  assert.ok(revoked.body.revokedAt);
  assert.deepEqual((await target.dashboard(revoke, { method: 'POST' })).body, revoked.body);
  assert.equal((await target.submit(secret)).status, 401);
  assert.equal(
    (await target.dashboard(`${target.websitePath}/archive`, { method: 'POST' })).status,
    200,
  );
  const archived = await target.dashboard(path);
  assert.deepEqual(archived.body.active, []);
  assert.equal(archived.body.revoked.length, 2);
  assert.equal((await target.create('production')).status, 404);
  assert.equal((await target.submit(second.body.secret)).status, 401);
  assert.equal(
    (await target.dashboard(`${target.websitePath}/restore`, { method: 'POST' })).status,
    200,
  );
  assert.equal((await target.submit(second.body.secret)).status, 401);
  assert.equal((await sibling.submit(other.body.secret)).status, 201);
  assert.equal((await target.create('production')).status, 201);

  const audit = await db.auditEvents
    .find({ orgId: target.orgId, 'resource.id': { $in: [key.id, second.body.key.id] } })
    .toArray();
  assert.equal(audit.filter(({ action }) => action === 'api_key.created').length, 2);
  assert.equal(audit.filter(({ action }) => action === 'api_key.revoked').length, 2);
  for (const material of [stored, audit, logs]) {
    assert.equal(JSON.stringify(material).includes(secret), false);
  }
});

test('concurrent creation cannot exceed the active cap or leave a key active after archive', async (context) => {
  const { db, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  for (let index = 0; index < 24; index += 1) {
    assert.equal((await target.create('production', `Synthetic key ${index}`)).status, 201);
  }
  const results = await Promise.all([target.create('production'), target.create('production')]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  assert.equal(results.find(({ status }) => status === 409).body.code, 'key_limit');
  const keyId = results.find(({ status }) => status === 201).body.key.id;
  await target.dashboard(`${target.websitePath}/api-keys/${keyId}/revoke`, { method: 'POST' });
  const [creation, archive] = await Promise.all([
    target.create('production', randomUUID()),
    target.dashboard(`${target.websitePath}/archive`, { method: 'POST' }),
  ]);
  assert.ok([201, 404].includes(creation.status));
  assert.equal(archive.status, 200);
  assert.equal(
    await db.apiKeys.countDocuments({ websiteId: target.websiteId, revokedAt: null }),
    0,
  );
});
