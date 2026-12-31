import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { createApp } from '../dist/app.js';
import { CONFIG } from '../dist/config/config.js';
import { AutomationUpkeep } from '../dist/modules/automation/index.js';
import { CustomerEmail, EmailControl } from '../dist/modules/messaging/index.js';
import { Logger } from '../dist/platform/logging/logger.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { Continuity } from '../dist/platform/safety/continuity.js';
import { LedgerCopy } from '../dist/platform/safety/ledger-copy.js';
import { Recovery } from '../dist/platform/safety/recovery.js';
import { SafetyHealth } from '../dist/platform/safety/safety-health.js';
import { startEmail } from './email-fixture.mjs';

/**
 * A backup put back in place of the database, for real: every collection is read out and written
 * back later. Each test has a database and a ledger of its own.
 */
const said = ({ status, reason }) => [status, reason];
const by = { by: 'synthetic-operator', reference: 'TEST-1' };
const hour = 3_600_000;

const start = async (context, environment = {}) => {
  const name = `nithly_marketing_test_recovery_${randomUUID().slice(0, 8)}`;
  const client = await new MongoClient(process.env.MONGODB_URI).connect();
  const main = client.db(name);
  const ledger = client.db(`${name}_ledger`);
  context.after(async () => {
    await main.dropDatabase();
    await ledger.dropDatabase();
    await client.close();
  });
  const kit = await startEmail(context, {
    MONGODB_DATABASE: name,
    LEDGER_MONGODB_DATABASE: `${name}_ledger`,
    ...environment,
  });
  const { app } = kit;
  const tick = async (on = app) => {
    await on.get(Continuity).look();
    await on.get(LedgerCopy).copy();
  };
  const backup = async () => {
    const collections = (await main.listCollections({}, { nameOnly: true }).toArray()).map(
      (collection) => collection.name,
    );
    const kept = await Promise.all(
      collections.map(async (collection) => [
        collection,
        await main.collection(collection).find({}).toArray(),
      ]),
    );
    return async () => {
      for (const { name: collection } of await main.listCollections().toArray()) {
        await main.collection(collection).deleteMany({});
      }
      for (const [collection, documents] of kept) {
        if (documents.length > 0) {
          await main.collection(collection).insertMany(documents);
        }
      }
    };
  };
  /** Another server of the same deployment, as a restart makes one. */
  const restart = async (changes = {}) => {
    const config = app.get(CONFIG);
    const next = await createApp(
      { ...config, safety: { ...config.safety, ...changes } },
      { logger: new Logger('silent', () => {}) },
    );
    context.after(() => next.close());
    return next;
  };
  return { ...kit, main, ledger, tick, backup, restart, name };
};
const state = (kit) => kit.db.platformState.findOne({});

test('a restored backup stops everything, and what it forgot is put right before anything runs', async (context) => {
  const kit = await start(context);
  const { app, db, orgId, ok, call, site, confirm, active, draft, publish, act, send } = kit;
  const { respond, address, work, mail, actionOf, control, tick, backup } = kit;
  const kept = await active([confirm()]);
  const other = await active([kit.addTags(await kit.tag())]);
  const edited = await draft([kit.addTags(await kit.tag())]);
  const { key, secret } = (await site.create('production', 'Revoked later')).body;
  const untouched = (await site.create('production', 'Kept')).body;
  const membership = await db.memberships.findOne({ orgId, role: 'member' });
  const stopper = address();
  await respond(stopper);
  await work();
  const link = new URL(/<(.*)>/.exec(mail.accepted[0].headers['List-Unsubscribe'])[1]).pathname;
  // All of that was a while ago.
  await db.auditEvents.updateMany({}, { $set: { occurredAt: new Date(Date.now() - hour) } });
  await tick();
  const restore = await backup();

  // What happens after the backup.
  const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
  assert.equal((await send(link, { body: '', headers: form })).status, 200);
  const blocked = address();
  await control.block(blocked, true, by);
  await site.dashboard(`${site.websitePath}/api-keys/${key.id}/revoke`, {
    method: 'POST',
    body: {},
  });
  await act(other, 'pause');
  await publish(edited);
  await act(edited, 'archive');
  const erased = await respond(address());
  await ok('DELETE', `/forms/${site.formId}/submissions/${erased}`);
  const limits = { 'recipient-form': 2, 'reserve-daily': 41 };
  await control.changePlatform({ action: 'limits', set: limits }, by, async () => 0);
  await control.changeWorkspace(orgId, { action: 'limit', daily: 77 }, by);
  assert.ok((await call('DELETE', `/members/${membership._id}`)).status < 300);
  // Two beats: a server that knows nothing yet allows for one, taken while an email was on its way.
  await tick();
  await tick();
  const facts = JSON.stringify(await kit.ledger.collection('ledger_facts').find({}).toArray());
  for (const secretly of [stopper, blocked, 'example.test', 'Synthetic workspace', secret]) {
    assert.ok(!facts.includes(secretly), 'nothing that names anyone');
  }

  await restore();
  const caught = await respond(address());
  await kit.settle(['automation.follow']);
  // Even a server that hasn't looked yet lets no email through.
  const { calls } = mail.state;
  await kit.runOnce(['automation.confirm_by_email']);
  assert.equal(mail.state.calls, calls);
  await app.get(Continuity).look();
  assert.equal((await app.get(Continuity).locked()).why, 'earlier_data');

  // Nothing is believed, taken in or run, whichever server answers and however often it restarts.
  const again = await kit.restart();
  assert.equal((await again.get(Continuity).locked()).why, 'earlier_data');
  assert.equal(await again.get(JobRunner).runOnce({}), 0);
  const locked = await call('GET', '/workflows');
  assert.deepEqual([locked.status, locked.body.code], [503, 'unavailable']);
  assert.equal(locked.headers['retry-after'], '300');
  const api = await site.submit(secret);
  assert.equal(api.status, 503);
  const page = await send(`/f/${site.publicId}`, { method: 'GET' });
  assert.equal(page.status, 503);
  assert.match(page.body, /temporarily unavailable/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors \*/);
  assert.match((await send(`/f/${site.publicId}`, { body: '' })).body, /wasn’t saved/);
  assert.equal((await kit.report('email.delivered', mail.accepted[0])).status, 503, 'sent again');
  assert.equal((await send(link, { method: 'GET' })).status, 200, 'stopping always works');
  const health = (path) => send(`/api/v1/health/${path}`, { method: 'GET' });
  assert.equal((await health('ready')).status, 200);
  const { status, body } = await health('recovery');
  assert.deepEqual([status, body.problems], [503, ['recovery']]);

  const recovery = app.get(Recovery);
  await assert.rejects(recovery.finish(by), /Reconcile first/);
  await assert.rejects(recovery.notRestored(by), /isn’t the database/);
  const plan = await recovery.plan();
  assert.equal(plan.complete, true, JSON.stringify(plan));
  assert.equal(plan.forgotten['member.removed'], 1);
  const { results, toDoAgain } = await recovery.reconcile(by);
  assert.equal(results.teams.done.membersRemoved, 1);
  assert.equal(results.apiKeys.done.keysRevoked, 1);
  assert.equal(results.workflows.done.workflowsTurnedOff, 1);
  assert.equal(results.email.done.emailStopsRestored, 1);
  assert.deepEqual(toDoAgain[orgId]['submission.deleted'], [erased]);
  await recovery.reconcile(by);
  await recovery.finish(by);
  await app.get(Continuity).look();
  assert.equal(await app.get(Continuity).locked(), null);

  assert.equal(await db.sessions.countDocuments({}), 0, 'everyone signs in again');
  assert.equal(await db.memberships.findOne({ _id: membership._id }), null);
  assert.ok((await db.apiKeys.findOne({ _id: key.id })).revokedAt);
  assert.equal((await db.apiKeys.findOne({ _id: untouched.key.id })).revokedAt ?? null, null);
  const statusOf = async (_id) => (await db.workflows.findOne({ _id })).status;
  assert.deepEqual(
    [await statusOf(kept), await statusOf(other), await statusOf(edited)],
    ['active', 'paused', 'draft'],
  );
  assert.equal(await db.emailStops.countDocuments({ orgId }), 1);
  assert.equal(await db.emailSuppressions.countDocuments({ reason: 'blocked' }), 1);
  const settings = await db.emailSettings.findOne({});
  assert.equal(settings.paused.reason, 'database_restored');
  assert.equal(settings.limits['recipient-form'], 2);
  assert.equal((await db.mailSettings.findOne({})).values['reserve-daily'], 41);
  assert.equal((await control.workspace(orgId)).dailyLimit, 77);

  // Emails wait until support resumes them, and what came before is never sent.
  await work();
  const [action] = (await kit.storedRun(caught, kept)).actions;
  assert.deepEqual(said(action), ['unconfirmed', 'database_restored']);
  assert.equal(mail.state.calls, calls);
  const upkeep = app.get(AutomationUpkeep);
  const resume = { action: 'resume', found: 'backup_reconciled' };
  await control.changePlatform(resume, by, (before) => upkeep.emailsWaiting(before));
  await db.emailRecipients.deleteMany({});
  const [fine, stopped, off] = [
    await respondWith(untouched.secret, site, address()),
    await respondWith(untouched.secret, site, stopper),
    await respondWith(untouched.secret, site, blocked),
  ];
  await work();
  assert.equal((await actionOf(fine)).status, 'done');
  assert.deepEqual(said(await actionOf(stopped)), ['skipped', 'recipient_stopped']);
  assert.deepEqual(said(await actionOf(off)), ['skipped', 'address_blocked']);
});

const respondWith = async (secret, site, email) => {
  const response = await site.submit(secret, {
    body: { answers: { [site.emailKey]: email }, confirmationEmail: true },
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.id;
};

test('without a ledger that covers it, a restore gives nobody but owners their access back', async (context) => {
  const kit = await start(context);
  const { app, db, orgId, site, confirm, active, tick, backup, control } = kit;
  await active([confirm()]);
  const { key } = (await site.create('production', 'Any')).body;
  await db.users.updateMany({}, { $set: { password: { salt: 'a', digest: 'b', version: 'c' } } });
  await tick();
  const restore = await backup();
  await tick();
  // The old database went on after the ledger last heard of it.
  const recovery = app.get(Recovery);
  await kit.ledger
    .collection('ledger_deployment')
    .updateOne({}, { $set: { copiedThrough: new Date(Date.now() - hour) } });
  await restore();
  await app.get(Continuity).look();
  const plan = await recovery.plan();
  assert.deepEqual([plan.complete, plan.missing], [false, 'ledger_behind']);
  const { results } = await recovery.reconcile(by);
  assert.equal(results.teams.done.membersRemoved, 1);
  assert.ok((await db.apiKeys.findOne({ _id: key.id })).revokedAt);
  assert.equal(await db.memberships.countDocuments({ orgId, role: 'owner' }), 1);
  assert.equal(await db.workflows.countDocuments({ status: 'active' }), 0);
  assert.equal(await db.users.countDocuments({ 'password.digest': 'b' }), 0);
  await recovery.finish(by);
  await app.get(Continuity).look();

  // Who asked to stop can't be known: email stays off until a person has compared the lists.
  assert.equal((await control.overview()).settings.paused.reason, 'suppressions_unrecovered');
  const resume = (found) => control.changePlatform({ action: 'resume', found }, by, async () => 0);
  await assert.rejects(resume('looked_fine'), /suppressions_reviewed/);
  await resume('suppressions_reviewed');
  assert.equal((await control.workspace(orgId)).reason, 'restore_check');
  await control.changeWorkspace(orgId, { action: 'checked' }, by);
  assert.equal((await control.workspace(orgId)).state, 'ready');
  // A later restore can't rely on what came before this one.
  const { coveredFrom } = await kit.ledger.collection('ledger_deployment').findOne({});
  assert.ok(Date.now() - coveredFrom.getTime() < hour / 2);
});

test('sleeping, restarting and a ledger that is away stop nothing', async (context) => {
  const kit = await start(context);
  const { app, confirm, active, respond, address, work, actionOf, tick, main, send } = kit;
  await active([confirm()]);
  await tick();
  // Nobody ran a server for a month.
  const long = new Date(Date.now() - 30 * 24 * hour);
  await main.collection('platform_state').updateOne({}, { $set: { beatAt: long } });
  await kit.ledger.collection('ledger_deployment').updateOne({}, { $set: { beatAt: long } });
  const woken = await kit.restart();
  assert.equal(await woken.get(Continuity).locked(), null);
  assert.equal(woken.get(Continuity).trusted, true);
  await tick();

  // A server that has checked goes on without the ledger. One that never could keeps email back,
  // and does everything else.
  const { ledger } = app.get(CONFIG).safety;
  const away = { ...ledger, uri: 'mongodb://127.0.0.1:9/?directConnection=true' };
  const alone = await kit.restart({ ledger: away });
  assert.equal(await alone.get(Continuity).locked(), null);
  assert.equal(alone.get(Continuity).trusted, false);
  assert.deepEqual(await alone.get(SafetyHealth).problems(), ['ledger_unreachable']);
  const { systemScope } = await import('../dist/platform/access/scopes.js');
  const { Database } = await import('../dist/database/database.js');
  const request = {
    ...{ runId: randomUUID(), actionId: randomUUID(), sourceId: randomUUID() },
    ...{ responseId: randomUUID(), formId: randomUUID(), occurredAt: new Date() },
    ...{ replyToId: null, email: address() },
  };
  const outcome = await alone
    .get(Database)
    .transaction((session) =>
      alone.get(CustomerEmail).reserve(systemScope(kit.orgId, 'job'), request, session),
    );
  assert.deepEqual([outcome.kind, outcome.reason], ['wait', 'email_paused']);
  const fine = await respond(address());
  await work();
  assert.equal((await actionOf(fine)).status, 'done');
  // It didn't raise the number either, which would have hidden a restore.
  const before = (await state(kit)).beat;
  await alone.get(Continuity).look();
  assert.equal((await state(kit)).beat, before);
  assert.equal((await send('/api/v1/health/recovery', { method: 'GET' })).status, 200);
});

test('a ledger that forgot, or belongs to another deployment, is never taken for this one’s', async (context) => {
  const kit = await start(context);
  const { app, tick } = kit;
  const recovery = app.get(Recovery);
  await tick();
  const deployments = kit.ledger.collection('ledger_deployment');
  const own = await deployments.findOne({});

  // Set to another deployment's by mistake: this one stops, and the other isn't touched.
  await deployments.replaceOne({}, { ...own, databaseId: 'another' });
  await app.get(Continuity).look();
  assert.equal((await app.get(Continuity).locked()).why, 'other_database');
  assert.equal((await deployments.findOne({})).recovery, undefined);
  await deployments.replaceOne({}, own);
  await recovery.notRestored(by);
  await app.get(Continuity).look();
  assert.equal(await app.get(Continuity).locked(), null);

  await deployments.deleteMany({});
  const fresh = await kit.restart();
  assert.equal(await fresh.get(Continuity).locked(), null, 'the product goes on');
  assert.equal(fresh.get(Continuity).trusted, false, 'customer email doesn’t');
  await recovery.rebind(by);
  await fresh.get(Continuity).look();
  assert.equal(fresh.get(Continuity).trusted, true);

  // Announced before a restore that then wasn't needed.
  await recovery.begin(by);
  assert.equal((await app.get(Continuity).locked()).why, 'announced');
  await recovery.notRestored(by);
  await app.get(Continuity).look();
  assert.equal(await app.get(Continuity).locked(), null);
  assert.deepEqual(
    (await state(kit)).history.map(({ action }) => action),
    ['not-restored', 'rebind', 'begin', 'not-restored'],
  );
});

test('a server from before a safeguard keeps running, without customer email', async (context) => {
  const kit = await start(context);
  const { db, confirm, active, respond, address, work, actionOf, app } = kit;
  await active([confirm()]);
  await db.platformState.updateOne({}, { $set: { minimumLevel: 2 } });
  await app.get(Continuity).look();
  const waiting = await respond(address());
  await work();
  assert.deepEqual(said(await actionOf(waiting)), ['waiting', 'email_paused']);
  await db.platformState.updateOne({}, { $unset: { minimumLevel: true } });
  await work();
  assert.equal((await actionOf(waiting)).status, 'done');
  // What earlier versions read says stop.
  const { migrations } = await import('../dist/migrations/index.js');
  const safety = migrations.at(-1);
  await safety.apply({ db: kit.main });
  const former = await kit.main.collection('email_settings').findOne({ _id: 'customer' });
  assert.equal(former.paused.reason, 'newer_server');
  assert.ok(app.get(EmailControl));
});
