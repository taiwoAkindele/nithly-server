import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { longestHeldMs } from '../dist/modules/analytics/ingest.service.js';
import { Recovery } from '../dist/platform/safety/recovery.js';
import { extend, minute, none, promo, start } from './consent-fixture.mjs';
import { by, startRecovery } from './recovery-fixture.mjs';
import { deletionKey, digest, formReference, message, ref } from './visits.mjs';

/** What visitors may ask for outlasts the website, and nothing old brings back what is gone. */
const hour = 60 * minute;

test('visitors of an archived website, or one that gave up its domain, can still withdraw and be deleted', async (context) => {
  const kit = await start(context);
  const { db, orgId, site, visit, withdraw, forget, visitOf, viewsOf, own } = kit;
  const post = async (path, body = {}) => {
    const response = await kit.call('POST', `/websites/${site.websiteId}${path}`, body);
    assert.ok(response.status < 300, JSON.stringify(response.body));
  };
  const readable = ({ status, headers }) => [status, headers['access-control-allow-origin']];
  const domain = await db.websiteDomains.findOne({ websiteId: site.websiteId });
  const steps = [
    ['archived', () => post('/archive')],
    [
      'archived, and the domain released',
      () => post(`/domains/${domain._id}/release`, { confirmHostname: site.hostname }),
    ],
  ];
  const visitors = [];
  for (const step of [...steps, 'another']) {
    const [visitor, key] = [ref(), deletionKey()];
    visitors.push({ visitor, key, session: await visit(promo, { visitor, key }), step });
  }
  const other = visitors.pop();
  for (const [index, [label, change]] of steps.entries()) {
    await change();
    const { visitor, key, session } = visitors[index];
    // Nothing is collected: not a page more, and no visit.
    await site.track(message({ visitor, session, key }));
    const fresh = message({ start: { landingPath: '/', utm: promo } });
    assert.deepEqual(readable(await site.track(fresh)), [204, undefined], label);
    assert.equal(await viewsOf(session), 1, label);
    assert.equal(await visitOf(fresh.session), null, label);

    assert.deepEqual(readable(await withdraw(session)), [204, own], label);
    assert.ok((await visitOf(session)).withdrawnAt, label);
    assert.deepEqual(readable(await forget(key)), [204, own], label);
    assert.equal(await visitOf(session), null, label);
    assert.equal(await db.analyticsDeletionKeys.countDocuments({ _id: digest(key) }), 0);
    // Anyone else's page still can't ask.
    const elsewhere = { origin: 'https://elsewhere.example.test' };
    assert.deepEqual(readable(await forget(other.key, elsewhere)), [204, undefined], label);
    assert.ok(await visitOf(other.session), label);
  }
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 1);
});

test('a message that was held back too long, or from a wrong clock, records nothing', async (context) => {
  const { db, orgId, site, visitOf } = await start(context);
  const close = 5 * minute;
  for (const [at, taken] of [
    [-longestHeldMs + close, true],
    [-longestHeldMs - close, false],
    [-49 * hour, false],
    [longestHeldMs - close, true],
    [longestHeldMs + close, false],
  ]) {
    const batch = message({ at: Date.now() + at });
    assert.equal((await site.track(batch)).status, 204);
    assert.equal((await visitOf(batch.session)) !== null, taken, `${at / hour} hours`);
  }
  const { at, ...without } = message();
  assert.ok(at);
  await site.track(without);
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 2);
  const { rejected } = await db.analyticsUsage.findOne({ orgId });
  assert.equal(rejected.invalid, 4, 'its owners see that something was refused');
});

test('once the record of what was closed has expired, late and repeated messages still bring nothing back', async (context) => {
  const kit = await start(context);
  const { db, orgId, site, withdraw, forget, viewsOf, visitOf, api } = kit;
  const sent = [message(), message(), message()];
  for (const batch of sent) {
    await site.track(batch);
  }
  const [withdrawn, deleted, unknown] = sent;
  await withdraw(withdrawn.session);
  await forget(deleted.deletionKey);
  const never = message();
  await withdraw(never.session);
  // Two days later: what MongoDB removes by then is gone, and the same messages arrive.
  const { expiresAt, at } = await db.analyticsClosedVisits.findOne({ orgId });
  const closedForMs = expiresAt.getTime() - at.getTime();
  assert.ok(2 * longestHeldMs < closedForMs, 'the longest delay that is taken ends first');
  await db.analyticsClosedVisits.deleteMany({ orgId });
  const later = (batch) => ({ ...batch, at: batch.at - closedForMs });
  for (const batch of [withdrawn, deleted, never]) {
    await site.track(later(batch));
  }
  // A new page of the same visit, with everything about it right but that it was withdrawn.
  await site.track(message({ ...withdrawn, key: withdrawn.deletionKey, at: Date.now() }));
  assert.equal(await viewsOf(withdrawn.session), 1);
  assert.equal((await visitOf(withdrawn.session)).pageViews, 1);
  assert.equal(await visitOf(deleted.session), null);
  assert.equal(await visitOf(never.session), null);
  assert.deepEqual(await api(formReference(withdrawn.session)), none);
  assert.deepEqual(await api(formReference(deleted.session)), none);
  assert.ok(await visitOf(unknown.session));
  assert.equal(await db.analyticsDeletionKeys.countDocuments({ orgId }), 2);
});

test('a source is found once, whatever is repeated, late or simultaneous, and never stops a response', async (context) => {
  const { db, orgId, site, secret, visit, visitOf } = await start(context);
  const session = await visit(promo);
  const email = () => `${randomUUID()}@example.test`;
  const body = (reference, address) => ({
    answers: { [site.emailKey]: address },
    ...(reference && { attribution: { session: reference } }),
  });
  const send = (key, reference, address) =>
    site.submit(secret, { key, body: body(reference, address) });
  const campaignOf = async ({ body: { id } }) =>
    (await db.conversions.findOne({ submissionId: id })).attribution.converting?.utm.campaign;

  // The answer was lost, and the business's server asks again: with the same reference, a new one,
  // one that no longer works, and none. It is the same response, with the source it had.
  const [key, address] = [randomUUID(), email()];
  const first = await send(key, formReference(session), address);
  assert.equal(first.status, 201);
  for (const reference of [formReference(session), ref(), 'rubbish', undefined]) {
    const again = await send(key, reference, address);
    assert.deepEqual([again.status, again.body.id], [200, first.body.id]);
  }
  assert.equal(await campaignOf(first), 'promo');
  assert.equal((await visitOf(session)).acceptedResponses, 1);

  // First sent without a source: a repetition with one doesn't change what was stored.
  const [second, other] = [randomUUID(), email()];
  const plain = await send(second, undefined, other);
  assert.equal((await send(second, formReference(session), other)).body.id, plain.body.id);
  assert.equal(await campaignOf(plain), undefined);

  // The same request six times at once: one response, one conversion, counted once.
  const [third, person, once] = [randomUUID(), email(), formReference(session)];
  const same = await Promise.all(Array.from({ length: 6 }, () => send(third, once, person)));
  assert.ok(same.every(({ status }) => status === 200 || status === 201));
  assert.equal(new Set(same.map(({ body: { id } }) => id)).size, 1);
  assert.equal(await campaignOf(same[0]), 'promo');

  // Six people with one reference at once: all are stored, and one of them has the source.
  const shared = formReference(session);
  const many = await Promise.all(
    Array.from({ length: 6 }, () => send(randomUUID(), shared, email())),
  );
  assert.deepEqual(new Set(many.map(({ status }) => status)), new Set([201]));
  const sources = await Promise.all(many.map(campaignOf));
  assert.equal(sources.filter((source) => source === 'promo').length, 1);
  assert.equal((await visitOf(session)).acceptedResponses, 3);

  // The same key with other answers is refused, as ever, whatever its reference.
  assert.equal((await send(key, formReference(session), email())).status, 409);
  const counted = await db.conversions.countDocuments({ orgId, status: 'counted' });
  assert.equal(counted, 9);
  assert.equal(await db.submissions.countDocuments({ orgId }), 9);
});

test('a release that can’t repeat deletions of visits can’t finish a recovery, and may still run', async (context) => {
  const kit = extend(await startRecovery(context));
  const { app, db, tick, backup, visit, visitOf, forget, main } = kit;
  const deployments = kit.ledger.collection('ledger_deployment');
  await tick();
  const before = await deployments.findOne({});
  assert.equal(before.recoveryLevel, undefined, 'until there is such a deletion, any may');
  const key = deletionKey();
  const session = await visit(promo, { key });
  const restore = await backup();
  await forget(key);
  await tick();
  const fenced = await deployments.findOne({});
  assert.equal(fenced.recoveryLevel, 3);
  assert.deepEqual(fenced.coversFrom, before.coveredFrom);
  assert.deepEqual(fenced.comparedFrom, before.comparedFrom ?? before.coveredFrom);
  // What the release before this one refuses by: no backup can be from after that.
  assert.ok(fenced.coveredFrom > new Date('9000-01-01'));
  // It can go on running: what it reads to tell whether it may is as it was.
  const state = await db.platformState.findOne({});
  assert.deepEqual([state.minimumRelease, state.minimumLevel], [2, undefined]);

  await kit.close();
  await restore();
  const recovery = app.get(Recovery);
  assert.deepEqual((await recovery.status()).ledger.coveredFrom, before.coveredFrom);
  // A later release has left something this one doesn't know.
  await deployments.updateOne({}, { $set: { recoveryLevel: 99 } });
  const untouched = await main.collection('memberships').find({}).toArray();
  await assert.rejects(recovery.reconcile(by), /newer release/);
  await assert.rejects(recovery.finish(by, { handled: true }), /newer release/);
  assert.deepEqual(await main.collection('memberships').find({}).toArray(), untouched);
  await deployments.updateOne({}, { $set: { recoveryLevel: 3 } });

  // Reconciled by the release before, which says nothing about its level: not enough.
  const report = await recovery.reconcile(by);
  assert.equal(report.complete, true);
  await db.platformState.updateOne({}, { $unset: { 'reconciled.level': true } });
  await assert.rejects(recovery.finish(by, { handled: true }), /earlier release/);
  await recovery.reconcile(by);
  await recovery.finish(by);
  assert.equal(await visitOf(session), null);
  const after = await deployments.findOne({});
  assert.equal(after.recovery, undefined);
  assert.deepEqual(after.coversFrom, before.coveredFrom);
  assert.deepEqual(after.coveredFrom, fenced.coveredFrom, 'it stays closed to them');
});
