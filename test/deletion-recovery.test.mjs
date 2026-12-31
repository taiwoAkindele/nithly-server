import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { TeamRecovery } from '../dist/modules/organizations/index.js';
import { suppressionId } from '../dist/modules/suppressions/index.js';
import { ReleaseTooOld, Continuity } from '../dist/platform/safety/continuity.js';
import { Deletions } from '../dist/platform/erasure/deletions.js';
import { Erasure } from '../dist/platform/erasure/erasure.js';
import { Recovery } from '../dist/platform/safety/recovery.js';
import { SafetyHealth } from '../dist/platform/safety/safety-health.js';
import { by, hour, ledgerSecret, startRecovery } from './recovery-fixture.mjs';

/**
 * Deletions, opt-outs and consent across a restored backup: whatever a person was told is gone
 * stays gone, whoever unsubscribed stays unsubscribed, and nothing newer is touched.
 */
const later = () => new Date(Date.now() + 60_000);
const start = async (context, environment) => {
  const kit = await startRecovery(context, environment);
  const { app, db, orgId, ok, call, site, secret, main, tick } = kit;
  // It has been running for a moment: the ledger covers what happens from its first copy on.
  await tick();
  const contactOf = (email) => db.contacts.findOne({ orgId, email });
  const person = async (email = kit.address(), key) => {
    const id = await kit.respond(email, undefined, key, false);
    await kit.settle();
    return { id, email, contactId: (await contactOf(email))._id };
  };
  const subscribe = (contactId) =>
    ok('POST', `/contacts/${contactId}/marketing`, { status: 'subscribed', note: 'By phone.' });
  const unsubscribe = (contactId) =>
    ok('POST', `/contacts/${contactId}/marketing`, { status: 'unsubscribed' });
  const responsePath = (id) => `/forms/${site.formId}/submissions/${id}`;
  const erasePerson = (email, method = ok) =>
    method('POST', '/personal-data/delete', { email, confirm: email });
  const recovery = app.get(Recovery);
  const stop = () => app.get(Continuity).look();
  const recover = async ({ handled = false } = {}) => {
    await stop();
    assert.ok(await app.get(Continuity).locked());
    const report = await recovery.reconcile(by);
    if (handled) {
      await assert.rejects(recovery.finish(by), /deletion_waiting/);
    }
    await recovery.finish(by, { handled });
    for (const owner of await app.get(TeamRecovery).ownersToVerify()) {
      await app.get(TeamRecovery).verifyOwner(by, owner);
    }
    await stop();
    assert.equal(await app.get(Continuity).locked(), null);
    // Everyone's session ended with the restore; tests go on with one of the backup's.
    return report;
  };
  /** A server that kept the sessions, so that requests can be made after a recovery. */
  const signedIn = async (work) => {
    const sessions = await db.sessions.find({}).toArray();
    const result = await work();
    if (sessions.length > 0) {
      await db.sessions.deleteMany({});
      await db.sessions.insertMany(sessions);
    }
    return result;
  };
  const facts = (filter = {}) => kit.ledger.collection('ledger_facts').find(filter).toArray();
  const statusOf = async (email) => (await contactOf(email))?.marketing.status;
  return {
    ...{ ...kit, contactOf, person, subscribe, unsubscribe, responsePath, erasePerson },
    ...{ recovery, stop, recover, signedIn, facts, statusOf, main, tick, call, secret },
    deletions: app.get(Deletions),
  };
};

test('a deletion is confirmed only once the ledger has it, and is never lost before that', async (context) => {
  const kit = await start(context);
  const { app, db, tick, person, responsePath, call, deletions, facts, cutLedger } = kit;
  await tick();
  const first = await person();
  const second = await person();
  const back = cutLedger();
  const refused = await call('DELETE', responsePath(first.id));
  assert.deepEqual([refused.status, refused.body.code], [503, 'deletion_pending']);
  const erasure = await kit.erasePerson(second.email, call);
  assert.deepEqual([erasure.status, erasure.body.code], [503, 'deletion_pending']);
  // Recorded, and still there: nothing says it is gone.
  assert.equal(await db.deletionRequests.countDocuments({ state: 'pending' }), 2);
  assert.ok(await db.submissions.findOne({ _id: first.id }));
  assert.equal(await db.auditEvents.countDocuments({ action: 'submission.deleted' }), 0);
  // Asking again finds the same request.
  await call('DELETE', responsePath(first.id));
  assert.equal(await db.deletionRequests.countDocuments({}), 2);
  await deletions.sweep(later());
  assert.equal(await db.deletionRequests.countDocuments({ state: 'pending' }), 2);
  // Somebody notices if it takes long.
  await db.deletionRequests.updateMany({}, { $set: { requestedAt: new Date(Date.now() - hour) } });
  assert.ok((await app.get(SafetyHealth).problems(Date.now())).includes('deletions_waiting'));

  back();
  await deletions.sweep(later());
  assert.equal(await db.deletionRequests.countDocuments({ state: 'completed' }), 2);
  assert.equal(await db.submissions.countDocuments({ _id: { $in: [first.id, second.id] } }), 0);
  assert.equal(await kit.contactOf(second.email), null);
  assert.equal(await db.auditEvents.countDocuments({ action: 'submission.deleted' }), 1);
  assert.equal(await db.auditEvents.countDocuments({ action: 'personal_data.deleted' }), 1);
  const kept = await facts({ kind: 'deletion' });
  assert.deepEqual(kept.map(({ data }) => data.state).sort(), ['completed', 'completed']);
  assert.ok(!JSON.stringify(kept).includes('@'), 'identifiers only');
  assert.ok(
    !JSON.stringify(await db.deletionRequests.find({}).toArray()).includes('@'),
    'nor here',
  );
});

test('someone who writes again while their deletion waits is a new contact, and keeps nothing old', async (context) => {
  const kit = await start(context);
  const { db, tick, person, call, deletions, cutLedger } = kit;
  await tick();
  const before = await person();
  await kit.subscribe(before.contactId);
  const back = cutLedger();
  assert.equal((await kit.erasePerson(before.email, call)).body.code, 'deletion_pending');
  const after = await person(before.email);
  assert.equal(after.contactId, before.contactId, 'the contact is still there until it is done');
  back();
  await deletions.sweep(later());
  await kit.settle();
  assert.equal(await db.submissions.findOne({ _id: before.id }), null);
  assert.ok(await db.submissions.findOne({ _id: after.id }));
  const contact = await kit.contactOf(before.email);
  assert.notEqual(contact._id, before.contactId);
  assert.equal(contact.marketing.status, 'not_set', 'the earlier consent went with the deletion');
  assert.equal(await db.contacts.countDocuments({ email: before.email }), 1);
  const entries = await db.contactActivity.find({ contactId: contact._id }).toArray();
  assert.deepEqual(
    entries.flatMap(({ submissionId }) => submissionId ?? []),
    [after.id],
  );
  const conversion = await db.conversions.findOne({ submissionId: after.id });
  assert.equal(conversion?.status, 'counted');
  assert.equal(await db.conversions.countDocuments({ submissionId: before.id }), 0);
});

test('a server that stops at any point of a deletion leaves it to be finished once', async (context) => {
  const kit = await start(context);
  const { app, db, tick, person, responsePath, call, facts } = kit;
  await tick();
  const erasure = app.get(Erasure);
  const real = erasure.eraseTargets.bind(erasure);
  const { id } = await person();
  // After the ledger, before the data.
  erasure.eraseTargets = () => Promise.reject(new Error('Synthetic: the server stopped.'));
  assert.equal((await call('DELETE', responsePath(id))).body.code, 'deletion_pending');
  assert.equal((await facts({ kind: 'deletion' }))[0].data.state, 'pending');
  assert.ok(await db.submissions.findOne({ _id: id }));
  erasure.eraseTargets = real;
  // Two other servers find it at the same moment.
  const others = await Promise.all([kit.restart(), kit.restart()]);
  await Promise.all(others.map((other) => other.get(Continuity).look()));
  await Promise.all(others.map((other) => other.get(Deletions).sweep(later())));
  assert.equal(await db.submissions.findOne({ _id: id }), null);
  assert.equal(await db.auditEvents.countDocuments({ action: 'submission.deleted' }), 1);
  assert.equal((await db.deletionRequests.findOne({})).state, 'completed');

  // The work was done and only its answer lost.
  const other = await person();
  const { transaction } = db;
  const database = (await import('../dist/database/database.js')).Database;
  const target = app.get(database);
  let runs = 0;
  target.transaction = async (operation) => {
    const result = await transaction(operation);
    runs += 1;
    if (runs === 2) {
      throw new Error('Synthetic: the answer was lost.');
    }
    return result;
  };
  assert.equal((await call('DELETE', responsePath(other.id))).status, 200);
  delete target.transaction;
  assert.equal(await db.submissions.findOne({ _id: other.id }), null);
});

test('the same deletion asked for twice at once is one deletion', async (context) => {
  const kit = await start(context);
  const { db, tick, person, call } = kit;
  await tick();
  const { email } = await person();
  const answers = await Promise.all([
    kit.erasePerson(email, call),
    kit.erasePerson(email, call),
    kit.erasePerson(email, call),
  ]);
  assert.ok(answers.some(({ status }) => status === 200 || status === 201));
  assert.equal(await kit.contactOf(email), null);
  assert.equal(await db.submissions.countDocuments({ email }), 0);
  const audited = await db.auditEvents
    .find({ action: 'personal_data.deleted', 'details.responses': 1 })
    .toArray();
  assert.equal(audited.length, 1);
});

test('after a restore, exactly what was deleted is deleted again, and nothing newer', async (context) => {
  const kit = await start(context);
  const { app, db, orgId, tick, person, ok, facts, recovery, respond } = kit;
  const key = randomUUID();
  const single = await person(undefined, key);
  const erased = await person();
  const viaContact = await person();
  const binned = await person();
  const bulk = [await person(), await person()];
  const restored = await person();
  await ok('DELETE', `/contacts/${restored.contactId}`);
  const untouched = await person();
  await tick();
  const restore = await kit.backup();

  await ok('DELETE', kit.responsePath(single.id));
  await kit.erasePerson(erased.email);
  await ok('POST', `/contacts/${viaContact.contactId}/erase`, { confirm: viaContact.email });
  await ok('DELETE', `/contacts/${binned.contactId}`);
  await ok('POST', '/contacts/bulk', {
    action: 'delete',
    ids: bulk.map(({ contactId }) => contactId),
  });
  await ok('POST', `/contacts/${restored.contactId}/restore`);
  await tick();
  await kit.signedIn(async () => {
    await kit.close();
    await restore();
    assert.ok(await db.submissions.findOne({ _id: single.id }), 'the backup brought it back');
    const report = await kit.recover();
    assert.equal(report.complete, true, JSON.stringify(report));
    assert.equal(report.results.deletions.done.deletionsRepeated, 3);
    assert.equal(report.results.contacts.done.contactsDeletedAgain, 3);
    assert.equal(report.results.contacts.done.contactsBroughtBackAgain, 1);
  });
  for (const { id } of [single, erased, viaContact]) {
    assert.equal(await db.submissions.findOne({ _id: id }), null);
    assert.equal(await db.consentRecords.countDocuments({ submissionId: id }), 0);
  }
  assert.equal(await kit.contactOf(erased.email), null);
  assert.equal(await kit.contactOf(viaContact.email), null);
  for (const { email } of [binned, ...bulk]) {
    assert.equal((await kit.contactOf(email)).state, 'deleted');
    assert.ok((await kit.contactOf(email)).purgeAt);
  }
  assert.equal((await kit.contactOf(restored.email)).state, 'active');
  assert.equal((await kit.contactOf(untouched.email)).state, 'active');
  assert.ok(await db.submissions.findOne({ _id: untouched.id }));

  // Someone who was erased writes again. Nothing repeats the old deletion on them.
  const again = await person(erased.email);
  await kit.app.get(Deletions).sweep(later());
  await tick();
  await kit.close();
  await recovery.reconcile(by);
  await recovery.reconcile(by);
  await recovery.notRestored(by);
  await app.get(Continuity).look();
  assert.ok(await db.submissions.findOne({ _id: again.id }), 'their new response stays');
  assert.equal((await kit.contactOf(erased.email))._id, again.contactId);
  assert.ok((await facts({ kind: 'deletion' })).length >= 3);

  // An integration that sends the deleted response's request again doesn't bring it back.
  const { apiKeys } = db;
  await apiKeys.updateMany({ orgId }, { $unset: { revokedAt: true, revokedBy: true } });
  assert.equal(await respond(single.email, undefined, key, false), single.id);
  assert.equal(await db.submissions.countDocuments({ email: single.email }), 0);
});

test('a deletion asked for just before the database is lost isn’t lost with it', async (context) => {
  const kit = await start(context);
  const { app, db, tick, person, responsePath, call, facts, logs } = kit;
  const [cut, announced, unheard] = [await person(), await person(), await person()];
  await tick();
  const restore = await kit.backup();

  // The database fails after the ledger was told, and before anything was deleted.
  const erasure = app.get(Erasure);
  const real = erasure.eraseTargets;
  erasure.eraseTargets = () => Promise.reject(new Error('Synthetic: the database is gone.'));
  assert.equal((await call('DELETE', responsePath(cut.id))).body.code, 'deletion_pending');
  erasure.eraseTargets = real;
  // A recovery was announced a moment ago, and this server hasn't heard.
  await (await kit.restart()).get(Recovery).begin(by);
  assert.equal((await call('DELETE', responsePath(announced.id))).body.code, 'deletion_pending');
  assert.deepEqual(
    (await facts({ kind: 'deletion' })).map(({ data }) => data.state),
    ['pending', 'pending'],
  );
  // The ledger is away as well. Only the log is left, and it says which one, and not whose.
  const back = kit.cutLedger();
  assert.equal((await call('DELETE', responsePath(unheard.id))).body.code, 'deletion_pending');
  back();
  const line = logs
    .map((text) => JSON.parse(text))
    .findLast((one) => one.event === 'deletion_waiting');
  assert.deepEqual(
    [line.workspaceId, line.resourceType, line.resourceId],
    [kit.orgId, 'response', unheard.id],
  );
  assert.ok(!logs.join().includes('@example.test'));

  await kit.signedIn(async () => {
    await restore();
    assert.equal(await db.deletionRequests.countDocuments({}), 0, 'the backup knows of none');
    const report = await kit.recover({ handled: true });
    assert.equal(report.results.deletions.done.deletionsRepeated, 2);
  });
  assert.equal(await db.submissions.countDocuments({ _id: { $in: [cut.id, announced.id] } }), 0);
  assert.ok(await db.submissions.findOne({ _id: unheard.id }), 'left to a person, who was told');
});

test('after a restore only consent that is given anew counts, not what a server sends again', async (context) => {
  const kit = await start(context);
  const { db, tick, person, subscribe, statusOf, orgId } = kit;
  const [before, resent, asked] = [await person(), await person(), await person()];
  await subscribe(before.contactId);
  await tick();
  const restore = await kit.backup();
  await kit.signedIn(async () => {
    await kit.close();
    await restore();
    await kit.recover();
  });
  assert.notEqual(await statusOf(before.email), 'subscribed');
  const { ContactRecords } = await import('../dist/modules/contacts/contact-records.js');
  const { systemScope } = await import('../dist/platform/access/scopes.js');
  const given = async (email, channel, at) => {
    await db.consentRecords.insertOne({
      ...{ _id: randomUUID(), orgId, submissionId: randomUUID(), email },
      ...{ purpose: 'Marketing', wording: 'Write to me.', status: 'given' },
      ...{ history: [{ status: 'given', at, channel }], createdAt: at, updatedAt: at },
    });
    const evidence = await db.transaction((session) =>
      kit.app
        .get(ContactRecords, { strict: false })
        .evidence(systemScope(orgId, 'job'), email, session),
    );
    return evidence.filter(({ status }) => status === 'given').length;
  };
  const day = 24 * hour;
  assert.equal(await given(resent.email, 'api', new Date()), 0, 'it may be an old one, sent again');
  assert.equal(await given(resent.email, 'api', new Date(Date.now() + 8 * day)), 1);
  assert.equal(await given(asked.email, 'form', new Date()), 1, 'they ticked the box just now');
});

test('a repeated request finds no way back after an ordinary deletion either', async (context) => {
  const kit = await start(context);
  const { db, tick, person, ok, respond, address } = kit;
  await tick();
  const key = randomUUID();
  const { id, email } = await person(undefined, key);
  await ok('DELETE', kit.responsePath(id));
  assert.equal(await respond(email, undefined, key, false), id);
  assert.equal(await respond(address(), undefined, key, false), id, 'whatever it says now');
  assert.equal(await db.submissions.countDocuments({ _id: id }), 0);
  const receipt = await db.submissionReceipts.findOne({ submissionId: id });
  assert.equal(receipt.fingerprint, 'erased', 'and nothing of the answers is left to compare');
});

test('contacts aren’t deleted while the ledger can’t be told', async (context) => {
  const kit = await start(context);
  const { db, tick, person, call, ok } = kit;
  await tick();
  const one = await person();
  const two = await person();
  const back = kit.cutLedger();
  const single = await call('DELETE', `/contacts/${one.contactId}`);
  assert.deepEqual([single.status, single.body.code], [503, 'unavailable']);
  const ids = [one.contactId, two.contactId];
  const bulk = await call('POST', '/contacts/bulk', { action: 'delete', ids });
  assert.equal(bulk.status, 503);
  assert.equal(await db.contacts.countDocuments({ state: 'deleted' }), 0, 'all or nothing');
  back();
  await ok('POST', '/contacts/bulk', { action: 'delete', ids });
  assert.equal(await db.contacts.countDocuments({ state: 'deleted' }), 2);
});

test('opt-outs survive a restore, also of addresses the backup never had', async (context) => {
  const kit = await start(context);
  const { db, orgId, tick, person, subscribe, unsubscribe, statusOf, ok, facts } = kit;
  const before = await person();
  await subscribe(before.contactId);
  const backAgain = await person();
  await unsubscribe(backAgain.contactId);
  await tick();
  const restore = await kit.backup();

  await unsubscribe(before.contactId);
  await subscribe(backAgain.contactId);
  // Someone who came, agreed, unsubscribed and was erased, all after the backup.
  const unknown = await person();
  await subscribe(unknown.contactId);
  await unsubscribe(unknown.contactId);
  await kit.erasePerson(unknown.email);
  await tick();
  // And one in the very last moment, that no copy was made of.
  const last = kit.address();
  await ok('POST', '/personal-data/withdraw-consent', { email: last });
  const text = JSON.stringify(await facts({ kind: 'opt_out' }));
  for (const { email } of [before, unknown, { email: last }]) {
    assert.ok(!text.includes(email));
    assert.ok(!text.includes(suppressionId(orgId, email)), 'not even the database’s own digest');
  }

  await kit.signedIn(async () => {
    await kit.close();
    await restore();
    assert.equal(await statusOf(before.email), 'subscribed', 'as the backup has it');
    const report = await kit.recover();
    assert.equal(report.optOutsKnown, true, JSON.stringify(report));
    assert.equal(report.results.contacts.done.optOutsRestored, 3);
    assert.equal(report.results.contacts.done.optOutsLiftedAgain, 1);
  });
  assert.equal(await statusOf(before.email), 'unsubscribed');
  // Nor is anyone else subscribed by what a backup says, with every opt-out known.
  assert.notEqual(await statusOf(backAgain.email), 'subscribed');
  const [record] = await db.consentRecords.find({ email: before.email }).toArray();
  assert.equal(record.status, 'withdrawn', 'the evidence says so too');
  // Added again, they are still unsubscribed. No record here names them.
  for (const email of [unknown.email, last]) {
    await ok('POST', '/contacts', { email, operationId: randomUUID() });
    assert.equal(await statusOf(email), 'unsubscribed', email);
  }
  // It can be lifted like any other, for good.
  const contact = await kit.contactOf(unknown.email);
  await subscribe(contact._id);
  assert.equal(await statusOf(unknown.email), 'subscribed');
  await tick();
  const lifted = (await facts({ kind: 'opt_out', 'data.lifted': { $exists: true } })).length;
  assert.ok(lifted >= 2);
});

test('a lost or changed key for the opt-outs is noticed, and one that was replaced isn’t', async (context) => {
  const kit = await start(context);
  const { app, tick, person, unsubscribe, statusOf, recovery, stop } = kit;
  const someone = await person();
  await tick();
  const restore = await kit.backup();
  await unsubscribe(someone.contactId);
  await tick();
  await kit.close();
  await restore();
  const other = 'cd'.repeat(32);
  const lost = await kit.restart({ secrets: [other] });
  const plan = await lost.get(Recovery).plan();
  assert.deepEqual([plan.complete, plan.optOutsKnown], [true, false]);
  const replaced = await kit.restart({ secrets: [other, ledgerSecret] });
  assert.equal((await replaced.get(Recovery).plan()).optOutsKnown, true);
  await stop();
  await recovery.reconcile(by);
  await recovery.finish(by);
  await app.get(Continuity).look();
  assert.equal(await statusOf(someone.email), 'unsubscribed');
});

for (const [why, environment, handled] of [
  ['when they aren’t kept', { LEDGER_OPT_OUTS: 'off' }, false],
  ['when the database wasn’t closed', {}, true],
]) {
  test(`without the opt-outs, nobody counts as subscribed until confirmed again: ${why}`, async (context) => {
    const kit = await start(context, environment);
    const { db, orgId, tick, person, subscribe, unsubscribe, statusOf, facts } = kit;
    const [one, two] = [await person(), await person()];
    await subscribe(one.contactId);
    await subscribe(two.contactId);
    await tick();
    const restore = await kit.backup();
    await unsubscribe(one.contactId);
    await tick();
    if (environment.LEDGER_OPT_OUTS === 'off') {
      assert.equal((await facts({ kind: 'opt_out' })).length, 0);
    }
    if (!handled) {
      await kit.close();
    }
    const { memberships } = db;
    const members = await memberships.find({ orgId }).toArray();
    await kit.signedIn(async () => {
      await restore();
      const report = await kit.recover({ handled });
      assert.equal(report.optOutsKnown, false);
      assert.equal(report.complete, !handled);
    });
    for (const { email } of [one, two]) {
      assert.notEqual(await statusOf(email), 'subscribed');
    }
    // The evidence stays, and doesn't count: not even when the contact is worked out again.
    assert.equal(await db.consentRecords.countDocuments({ status: 'given', email: two.email }), 1);
    await kit.erasePerson(kit.address(), kit.call);
    for (const member of members) {
      await memberships.replaceOne({ _id: member._id }, member, { upsert: true });
    }
    await subscribe(two.contactId);
    assert.equal(await statusOf(two.email), 'subscribed', 'confirmed again, it does');
  });
}

test('a backup outside the ledger’s cover can’t be put into use', async (context) => {
  const kit = await start(context);
  const { app, tick, recovery, stop } = kit;
  await tick();
  const restore = await kit.backup();
  await tick();
  await kit.close();
  const deployments = kit.ledger.collection('ledger_deployment');
  const own = await deployments.findOne({});
  await restore();
  await stop();
  const refuses = async (missing) => {
    const report = await recovery.reconcile(by);
    assert.equal(report.missing, missing);
    assert.equal(report.deletionsKnown, false);
    await assert.rejects(recovery.finish(by), /can’t be used/);
    assert.ok(await app.get(Continuity).locked());
  };
  await deployments.updateOne({}, { $set: { coveredFrom: new Date(Date.now() + hour) } });
  await refuses('backup_before_ledger');
  await deployments.updateOne({}, { $set: { coveredFrom: own.coveredFrom } });
  const old = new Date(Date.now() - 100 * 24 * hour);
  await deployments.updateOne({}, { $set: { coveredFrom: old } });
  const { beatAt } = await kit.db.platformState.findOne({});
  await kit.db.platformState.updateOne({}, { $set: { beatAt: new Date(old.getTime() + hour) } });
  await refuses('backup_too_old');
  await kit.db.platformState.updateOne({}, { $set: { beatAt } });
  await recovery.reconcile(by);
  await recovery.finish(by);
  await stop();
  assert.equal(await app.get(Continuity).locked(), null);
});

test('deletions from before each was kept hold recovery until a person has repeated them', async (context) => {
  const kit = await start(context);
  const { db, tick, orgId, recovery, stop, app } = kit;
  await tick();
  const restore = await kit.backup();
  const former = (action, details) => ({
    _id: randomUUID(),
    ...{ scope: 'workspace', orgId, actorUserId: 'synthetic', action, requestId: 'synthetic' },
    ...{ resource: { type: 'workspace', id: orgId }, occurredAt: new Date(), details },
    expiresAt: new Date(Date.now() + 24 * hour),
  });
  await db.auditEvents.insertMany([
    former('personal_data.deleted', { responses: 2 }),
    former('contact.deleted', { contacts: 3 }),
    former('contact.deleted', { contacts: 3, kept: true }),
  ]);
  await tick();
  await kit.close();
  await restore();
  await stop();
  const { results } = await recovery.reconcile(by);
  assert.equal(results.deletions.unrepeated, 2);
  await assert.rejects(recovery.finish(by), /only has their number/);
  await recovery.finish(by, { handled: true });
  await stop();
  assert.equal(await app.get(Continuity).locked(), null);
});

test('a backup only seconds old is noticed by what the ledger remembers', async (context) => {
  const kit = await start(context);
  const { db, tick, person, ok } = kit;
  const { id } = await person();
  await tick();
  const restore = await kit.backup();
  await ok('DELETE', kit.responsePath(id));
  await restore();
  // Its number is the ledger's own, so that says nothing. Its forgotten deletion does.
  const { beat } = await db.platformState.findOne({});
  assert.equal((await kit.ledger.collection('ledger_deployment').findOne({})).beat, beat);
  const fresh = await kit.restart();
  assert.equal((await fresh.get(Continuity).locked()).why, 'earlier_data');
});

test('a server that starts on an unused database waits for the ledger, and goes on by itself', async (context) => {
  const kit = await start(context);
  const { db, tick } = kit;
  await tick();
  const long = new Date(Date.now() - hour);
  const unused = { $set: { beatAt: long, aliveAt: long } };
  const away = { uri: 'mongodb://127.0.0.1:9/?directConnection=true', name: 'x', tls: false };
  await db.platformState.updateOne({}, unused);
  const alone = await kit.restart({ ledger: { ...away, hosts: ['127.0.0.1'] } });
  assert.equal((await alone.get(Continuity).locked()).why, 'unconfirmed');
  assert.deepEqual(await alone.get(SafetyHealth).problems(), ['unconfirmed', 'ledger_unreachable']);
  // It is this server's own doubt: others, and the database, aren't stopped.
  assert.equal((await db.platformState.findOne({})).stopped, undefined);
  const fresh = await kit.restart();
  assert.equal(await fresh.get(Continuity).locked(), null);
  await alone.get(Continuity).look();
  assert.equal(await alone.get(Continuity).locked(), null, 'in use again, so it can’t be a backup');
});

test('a release that knows less than the database needs doesn’t start', async (context) => {
  const kit = await start(context);
  const { db, app, tick } = kit;
  await tick();
  const state = await db.platformState.findOne({});
  assert.equal(state.recovery.by, 'newer_server', 'what the release before this one stops for');
  assert.equal(state.minimumRelease, 2);
  await db.platformState.updateOne({}, { $set: { minimumRelease: 99 } });
  await assert.rejects(
    kit.restart().then((next) => next.init()),
    ReleaseTooOld,
  );
  // One that already runs stops, without stopping anyone else.
  await app.get(Continuity).look();
  assert.equal((await app.get(Continuity).locked()).why, 'newer_release');
  assert.equal((await db.platformState.findOne({})).stopped, undefined);
});
