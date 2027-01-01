import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AttributionResolver } from '../dist/modules/analytics/attribution.js';
import { AnalyticsIngest } from '../dist/modules/analytics/ingest.service.js';
import { VisitDeletions } from '../dist/modules/analytics/visit-deletions.js';
import { Continuity } from '../dist/platform/safety/continuity.js';
import { Recovery } from '../dist/platform/safety/recovery.js';
import { SafetyHealth } from '../dist/platform/safety/safety-health.js';

import { extend, minute, none, promo, start } from './consent-fixture.mjs';
import { by, startRecovery } from './recovery-fixture.mjs';
import { deletionKey, digest, formReference, message, ref } from './visits.mjs';

/**
 * A response is tied to a visit only while the visitor's consent stands: whatever is sent, by
 * whom, how late, how often, and whatever happens at the same moment.
 */
test('a form on its own page is never tied to a visit, whatever it sends; an embedded one is', async (context) => {
  const { visit, page } = await start(context);
  for (const json of [false, true]) {
    const session = await visit(promo);
    const reference = formReference(session);
    for (const sent of [reference, session, digest(session).slice(0, 22), '']) {
      assert.deepEqual(await page(sent, { json }), none);
    }
    // That didn't use the reference up either.
    const embedded = await page(reference, { json, embedded: true });
    assert.equal(embedded.converting.utm.campaign, 'promo');
    assert.equal(embedded.converting.provenance, 'observed');
  }
});

test('a page that doesn’t answer, or an old one still open, gives a response without a source', async (context) => {
  const { visit, page, api } = await start(context);
  const session = await visit(promo);
  // Nothing, the visit's own reference as former scripts passed it on, and rubbish.
  for (const sent of ['', session, 'null', 'x'.repeat(22), `${session}${session}`]) {
    assert.deepEqual(await page(sent, { embedded: true }), none);
  }
  assert.deepEqual(await api(session), none);
});

test('a reference works once, for two minutes, and only for its own website', async (context) => {
  const kit = await start(context);
  const { db, site, visit, api, workspace, website, visitOf } = kit;
  // A visit that began ten minutes ago, as its browser says.
  const session = await visit(promo, {
    events: [
      { n: 1, t: 0 },
      { n: 2, t: 10 * minute },
    ],
    sent: 10 * minute,
  });
  const madeAgo = (ms) => formReference(session, 10 * minute - ms);
  const cases = [
    [0, true],
    [110_000, true],
    [125_000, false],
    [10 * minute, false],
    [-30_000, true],
    [-2 * minute, false],
  ];
  for (const [ago, tied] of cases) {
    const { converting } = await api(madeAgo(ago));
    assert.equal(converting?.utm.campaign, tied ? 'promo' : undefined, `${ago} ms ago`);
  }
  // Repeated, also many at once: exactly one of them.
  const once = madeAgo(0);
  assert.ok((await api(once)).converting);
  assert.deepEqual(await api(once), none);
  const many = madeAgo(0);
  const sources = await Promise.all(Array.from({ length: 6 }, () => api(many)));
  assert.equal(sources.filter(({ converting }) => converting).length, 1);
  // The same request sent again is the same response, with the source it had.
  const [key, reference] = [randomUUID(), madeAgo(0)];
  const first = await api(reference, key);
  assert.ok(first.converting);
  assert.deepEqual(await api(reference, key), first);
  assert.equal((await visitOf(session)).acceptedResponses, 6);

  // Invented, or another website's or workspace's.
  assert.deepEqual(await api(ref()), none);
  for (const owner of [kit, await workspace()]) {
    const other = await website(owner);
    const elsewhere = message({ start: { landingPath: '/', utm: promo } });
    await other.track(elsewhere);
    assert.equal(await db.analyticsSessions.countDocuments({ websiteId: other.websiteId }), 1);
    assert.deepEqual(await api(formReference(elsewhere.session)), none);
  }
  assert.ok(site);
});

test('withdrawal ends the visit for messages, forms and servers, and changes nothing before it', async (context) => {
  const kit = await start(context);
  const { db, visit, site, api, page, withdraw, visitOf, viewsOf, own } = kit;
  const [visitor, key] = [ref(), deletionKey()];
  const session = await visit(promo, { visitor, key });
  const [unused, embedded] = [formReference(session), formReference(session)];
  const before = await api(formReference(session));
  assert.ok(before.converting);
  const usage = () => db.analyticsUsage.findOne({ orgId: kit.orgId });
  const { accepted } = await usage();

  const answer = await withdraw(session);
  assert.equal(answer.status, 204);
  assert.equal(answer.headers['access-control-allow-origin'], own);
  assert.match(answer.headers['vary'], /Origin/);
  assert.equal(answer.headers['set-cookie'], undefined);
  const ended = await visitOf(session);
  assert.ok(ended.withdrawnAt);

  // Late messages, references that were already given out, and new ones.
  await site.track(message({ visitor, session, key, events: 3 }));
  assert.equal(await viewsOf(session), 1);
  assert.deepEqual(await api(unused), none);
  assert.deepEqual(await page(embedded, { embedded: true }), none);
  assert.deepEqual(await api(formReference(session)), none);
  // Again, as a browser does that never heard the answer: nothing changes.
  assert.equal((await withdraw(session)).status, 204);
  assert.deepEqual(await visitOf(session), ended);
  assert.equal((await usage()).accepted, accepted, 'withdrawing uses nothing up');

  // What came before stays, with its visit: withdrawal isn't deletion.
  assert.equal(ended.pageViews, 1);
  assert.equal(ended.acceptedResponses, 1);
  assert.equal(
    await db.conversions.countDocuments({
      'attribution.converting.basis': 'session',
      orgId: kit.orgId,
    }),
    1,
  );
  // It holds digests only, and goes by itself.
  const [closed] = await db.analyticsClosedVisits.find({ orgId: kit.orgId }).toArray();
  assert.ok(!JSON.stringify(closed).includes(session));
  assert.ok(Math.abs(closed.expiresAt - Date.now() - 48 * 60 * minute) < minute);
});

test('a withdrawal that arrives before the visit keeps it from ever being recorded', async (context) => {
  const { visitOf, viewsOf, site, withdraw } = await start(context);
  const late = message({ events: 2 });
  await withdraw(late.session);
  await site.track(late);
  assert.equal(await visitOf(late.session), null);
  assert.equal(await viewsOf(late.session), 0);
});

test('a message that is being stored as the visitor withdraws leaves nothing behind', async (context) => {
  const kit = await start(context);
  const { app, db, site, withdraw, visit, visitOf, viewsOf } = kit;
  const ingest = app.get(AnalyticsIngest);
  // Before the visit is written, and after; of a new visit, and of one that went on.
  for (const step of ['storeEvents', 'storeSession', 'keepDeletionKey']) {
    for (const fresh of [true, false]) {
      const [visitor, key] = [ref(), deletionKey()];
      const session = fresh ? ref() : await visit(promo, { visitor, key });
      const real = ingest[step];
      ingest[step] = async (...args) => {
        const result = await real.apply(ingest, args);
        await withdraw(session);
        return result;
      };
      await site.track(message({ visitor, session, key, events: 2 }));
      ingest[step] = real;
      const label = `${step}, ${fresh ? 'new' : 'going on'}`;
      assert.equal(await viewsOf(session), fresh ? 0 : 1, label);
      const left = await visitOf(session);
      if (fresh) {
        assert.equal(left, null, label);
      } else {
        assert.equal(left.pageViews, 1, label);
        assert.ok(left.withdrawnAt, label);
      }
    }
  }
  assert.ok(db);
});

test('withdrawing while a response is being stored: before it or after it, and never in between', async (context) => {
  const kit = await start(context);
  const { app, visit, api, withdraw, visitOf } = kit;
  // Between looking the visit up and storing the response.
  const resolver = app.get(AttributionResolver);
  const real = resolver.resolve;
  const session = await visit(promo);
  resolver.resolve = async (...args) => {
    const found = await real.apply(resolver, args);
    assert.ok(found, 'the visit was there');
    await withdraw(session);
    return found;
  };
  assert.deepEqual(await api(formReference(session)), none);
  resolver.resolve = real;
  assert.equal((await visitOf(session)).acceptedResponses, 0);

  // All at once, as it comes. Every response is stored, and the visit knows exactly its own.
  for (let round = 0; round < 8; round += 1) {
    const busy = await visit(promo);
    const [first, , second, third] = await Promise.all([
      api(formReference(busy)),
      withdraw(busy),
      api(formReference(busy)),
      api(formReference(busy)),
    ]);
    const tied = [first, second, third].filter(({ converting }) => converting).length;
    assert.equal((await visitOf(busy)).acceptedResponses, tied);
    assert.deepEqual(await api(formReference(busy)), none);
  }
});

test('a withdrawal is confirmed only to the website’s own pages, and can’t be made for another’s', async (context) => {
  const kit = await start(context);
  const { visit, withdraw, visitOf, website, workspace, own, site } = kit;
  const session = await visit(promo);
  const elsewhere = await withdraw(session, { origin: 'https://elsewhere.example.test' });
  assert.deepEqual(
    [elsewhere.status, elsewhere.headers['access-control-allow-origin']],
    [204, undefined],
  );
  const other = await website(await workspace());
  assert.equal(
    (await other.track({ v: 2, sessions: [session] }, { kind: 'withdraw' })).status,
    204,
  );
  await withdraw(ref());
  assert.equal((await visitOf(session)).withdrawnAt, undefined);
  for (const body of ['', '{}', { v: 1, sessions: [session] }, { v: 2, sessions: [] }]) {
    assert.equal((await site.track(body, { kind: 'withdraw' })).status, 400);
  }
  // Too often is said, so the script tries again later instead of believing it.
  let last;
  for (let count = 0; count < 61; count += 1) {
    last = await withdraw(ref());
  }
  assert.equal(last.status, 429);
  assert.equal(last.headers['access-control-allow-origin'], own);
  assert.ok(Number(last.headers['retry-after']) > 0);
});

test('version 1 is refused, except to delete, and nothing an earlier release looks for is there', async (context) => {
  const { db, orgId, site, visit, forget, api } = await start(context);
  const former = {
    v: 1,
    visitor: ref(),
    session: ref(),
    start: { landingPath: '/' },
    events: [{ id: ref(), kind: 'form_view', path: '/', t: 0 }],
  };
  assert.equal((await site.track(former)).status, 204);
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 0);
  assert.equal((await db.analyticsUsage.findOne({ orgId }))?.rejected, undefined, 'not a fault');

  const key = deletionKey();
  const session = await visit(promo, { key });
  // This is how the release before this one finds the visit of a response.
  assert.equal(await db.analyticsSessions.findOne({ sessionId: session }), null);
  assert.deepEqual(await api(session), none);
  // A visit that release recorded can't be tied to anything any more either.
  const plain = ref();
  const copy = await db.analyticsSessions.findOne({ orgId });
  const { handle, beganAt, ...old } = copy;
  assert.ok(handle && beganAt);
  await db.analyticsSessions.insertOne({ ...old, _id: randomUUID(), sessionId: plain });
  assert.deepEqual(await api(plain), none);
  assert.deepEqual(await api(formReference(plain)), none);

  assert.equal((await forget(key)).status, 204);
  const again = await visit(promo, { key: deletionKey() });
  assert.ok(again);
  const second = deletionKey();
  await visit(promo, { key: second });
  await site.track({ v: 1, keys: [second] }, { kind: 'forget' });
  assert.equal(await db.analyticsDeletionKeys.findOne({ _id: digest(second) }), null);
});

test('events keep their order and time, however late, repeated or impossible', async (context) => {
  const { db, site, visitOf } = await start(context);
  const [visitor, session, key] = [ref(), ref(), deletionKey()];
  const of = (rest) => message({ visitor, session, key, start: { landingPath: '/a' }, ...rest });
  const at = Date.now();
  // They were here before, so the server knows their key.
  await site.track(message({ visitor, key }));
  // The second tab's message comes first, and the first one is ten minutes late.
  await site.track(of({ path: '/b', events: [{ n: 2, t: 4_000 }], sent: 5_000 }));
  await site.track(of({ path: '/a', events: [{ n: 1, t: 0 }], sent: 10 * minute }));
  const tied = of({ path: '/c', events: [{ n: 3, t: 8_000 }], sent: 9_000 });
  await Promise.all([site.track(tied), site.track(tied)]);
  await site.track(of({ path: '/d', events: [{ n: 3, t: 8_000 }], sent: 8_000 }));
  const views = await db.analyticsPageViews
    .find({ sessionId: digest(session) })
    .sort({ n: 1, path: 1 })
    .toArray();
  assert.deepEqual(
    views.map(({ n, path }) => [n, path]),
    [
      [1, '/a'],
      [2, '/b'],
      [3, '/c'],
      [3, '/d'],
    ],
    'two tabs that took one number: nobody knows which was first',
  );
  const near = (date, expected) => Math.abs(date.getTime() - expected) < 3_000;
  assert.ok(near(views[0].at, at - 10 * minute));
  assert.ok(near(views[1].at, at - 1_000));
  assert.ok(views.every(({ unsure }) => unsure === undefined));
  const visited = await visitOf(session);
  assert.equal(visited.pageViews, 4);
  assert.equal(visited.landingPath, '/a', 'as the first message to arrive said');

  // An impossible time isn't guessed at, and a device that doubts its clock is believed.
  const odd = message({ events: [{ n: 1, t: 9_000 }], sent: 1_000 });
  const old = message({ events: [{ n: 1, t: 0 }], sent: 3 * 24 * 60 * minute });
  const doubtful = message({ sent: 2_000, unsure: true });
  for (const batch of [odd, old, doubtful]) {
    await site.track(batch);
    const view = await db.analyticsPageViews.findOne({ sessionId: digest(batch.session) });
    assert.equal(view.unsure, true);
    assert.ok(near(view.at, Date.now()));
  }
  assert.equal((await visitOf(old.session)).unsure, true);
});

test('reports say when tabs began to share a visit, only where both ways meet', async (context) => {
  const { db, orgId, visit, ok, call } = await start(context);
  await visit(promo);
  const shared = async (query = 'days=30') =>
    (await ok('GET', `/reports/traffic?${query}`)).sharedVisitsFrom;
  assert.equal(await shared(), null);
  const { handle, beganAt, ...former } = await db.analyticsSessions.findOne({ orgId });
  assert.ok(handle && beganAt);
  const day = 24 * 60 * minute;
  const startedAt = new Date(Date.now() - 5 * day);
  await db.analyticsSessions.insertOne({
    ...{ ...former, startedAt },
    ...{ _id: randomUUID(), sessionId: ref() },
  });
  assert.equal(await shared(), new Date().toISOString().slice(0, 10));
  assert.equal(await shared('days=2'), null, 'none from before in the period');
  const older = await call('GET', '/reports/traffic?days=30', undefined, undefined, 1);
  assert.equal('sharedVisitsFrom' in older.body, false);
});

test('nothing is kept of a visitor whose deletion key the server doesn’t have', async (context) => {
  const { db, orgId, site, viewsOf, visitOf, forget, own } = await start(context);
  const [visitor, session, key] = [ref(), ref(), deletionKey()];
  const of = (rest) => message({ visitor, session, key, ...rest });
  const without = () => ({ ...of(), deletionKey: undefined });
  const readable = ({ status, headers }) => [status, headers['access-control-allow-origin']];
  // The first message was lost, and with it the key.
  assert.deepEqual(readable(await site.track(without())), [204, undefined]);
  assert.equal(await visitOf(session), null);
  assert.equal(await db.analyticsPageViews.countDocuments({ orgId }), 0);

  // Registered, which only the website may see, and only then.
  assert.deepEqual(readable(await site.track(of())), [204, own]);
  const elsewhere = { origin: 'https://elsewhere.example.test' };
  assert.deepEqual(readable(await site.track(of(), elsewhere)), [204, undefined]);
  assert.deepEqual(readable(await site.track('{}')), [204, undefined]);
  await db.analyticsDeletionKeys.updateOne({ orgId }, { $set: { expiresAt: new Date() } });
  assert.deepEqual(readable(await site.track(without())), [204, undefined]);
  assert.equal(await viewsOf(session), 2);
  // It lasts as long as the visit, also when it isn't sent.
  const [kept] = await db.analyticsDeletionKeys.find({ orgId }).toArray();
  assert.equal(kept._id, digest(key));
  assert.ok(kept.expiresAt >= (await visitOf(session)).expiresAt);

  await forget(key);
  await site.track(without());
  await site.track({ ...message({ visitor }), deletionKey: undefined });
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 0);
  assert.equal(await db.analyticsDeletionKeys.countDocuments({ orgId }), 0);
});

test('a deletion isn’t confirmed until the ledger has it, and is finished even if nobody asks again', async (context) => {
  const kit = extend(await startRecovery(context));
  const { app, db, orgId, tick, cutLedger, visit, visitOf, viewsOf, site, forget, own, ledger } =
    kit;
  await tick();
  const [visitor, key] = [ref(), deletionKey()];
  const session = await visit(promo, { visitor, key });
  const back = cutLedger();
  const refused = await forget(key);
  assert.equal(refused.status, 503);
  assert.equal(refused.headers['access-control-allow-origin'], own);
  assert.ok(await visitOf(session), 'nothing says it is gone');
  assert.ok((await db.analyticsDeletionKeys.findOne({ _id: digest(key) })).requestedAt);
  // Meanwhile nothing is added.
  await site.track(message({ visitor, session, key }));
  await site.track(message({ visitor, key }));
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 1);
  const deletions = app.get(VisitDeletions);
  const later = () => new Date(Date.now() + minute);
  await deletions.sweep(later());
  assert.ok(await visitOf(session));
  await db.analyticsDeletionKeys.updateMany(
    { orgId },
    { $set: { requestedAt: new Date(Date.now() - 10 * minute) } },
  );
  assert.ok((await app.get(SafetyHealth).problems(Date.now())).includes('deletions_waiting'));

  back();
  await deletions.sweep(later());
  assert.equal(await visitOf(session), null);
  assert.equal(await viewsOf(session), 0);
  assert.equal(await db.analyticsDeletionKeys.countDocuments({ orgId }), 0);
  const facts = await ledger.collection('ledger_facts').find({ kind: 'visit_deletion' }).toArray();
  assert.equal(facts.length, 1);
  for (const secretly of [visitor, session, key, digest(visitor), digest(session)]) {
    assert.ok(!JSON.stringify(facts).includes(secretly), 'only the digest of the random key');
  }
  // The browser asks again, and hears that it is done.
  assert.equal((await forget(key)).status, 204);
  assert.equal(
    await ledger.collection('ledger_facts').countDocuments({ kind: 'visit_deletion' }),
    1,
  );
});

test('a visitor whose analytics are deleted can’t come back with a late or simultaneous message', async (context) => {
  const kit = await start(context);
  const { app, db, orgId, site, visit, forget, visitOf } = kit;
  // The message that would register the key is still on its way.
  const late = message();
  assert.equal((await forget(late.deletionKey)).status, 204);
  await site.track(late);
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 0);

  const ingest = app.get(AnalyticsIngest);
  for (const step of ['storeEvents', 'storeSession', 'keepDeletionKey']) {
    const [visitor, key] = [ref(), deletionKey()];
    const session = await visit(promo, { visitor, key });
    const next = message({ visitor, key });
    const real = ingest[step];
    ingest[step] = async (...args) => {
      const result = await real.apply(ingest, args);
      assert.equal((await forget(key)).status, 204);
      return result;
    };
    await site.track(next);
    ingest[step] = real;
    assert.equal(await visitOf(session), null, step);
    assert.equal(await visitOf(next.session), null, step);
    for (const name of ['analyticsSessions', 'analyticsPageViews', 'analyticsDeletionKeys']) {
      assert.equal(await db[name].countDocuments({ orgId }), 0, `${step} ${name}`);
    }
  }
});

test('deletions are limited for each website and address, and say so', async (context) => {
  const { forget, visit, own, visitOf, website, workspace } = await start(context);
  const key = deletionKey();
  const session = await visit(promo, { key });
  for (let count = 0; count < 30; count += 1) {
    assert.equal((await forget(deletionKey())).status, 204);
  }
  const answer = await forget(key);
  assert.equal(answer.status, 429);
  assert.equal(answer.headers['access-control-allow-origin'], own);
  assert.ok(await visitOf(session));
  // Another website isn't affected by it.
  const other = await website(await workspace());
  const elsewhere = await other.track({ v: 2, keys: [deletionKey()] }, { kind: 'forget' });
  assert.equal(elsewhere.status, 204);
});

test('after a restore, visitors who had their analytics deleted are deleted again, and nobody else', async (context) => {
  const kit = extend(await startRecovery(context));
  const { app, db, orgId, tick, backup, visit, visitOf, forget, api } = kit;
  await tick();
  const [key, kept] = [deletionKey(), deletionKey()];
  const session = await visit(promo, { key });
  const other = await visit(promo, { key: kept });
  const { converting } = await api(formReference(session));
  assert.ok(converting);
  const restore = await backup();
  assert.equal((await forget(key)).status, 204);
  await tick();
  await kit.close();
  await restore();
  assert.ok(await visitOf(session), 'the backup brought it back');
  await app.get(Continuity).look();
  assert.ok(await app.get(Continuity).locked());
  assert.equal((await forget(kept)).status, 503, 'meanwhile nothing is confirmed');

  const recovery = app.get(Recovery);
  const { results } = await recovery.reconcile(by);
  assert.equal(results.visitDeletions.done.visitorsDeletedAgain, 1);
  assert.equal((await recovery.reconcile(by)).results.visitDeletions.done.visitorsDeletedAgain, 0);
  await recovery.finish(by);
  assert.equal(await visitOf(session), null);
  assert.ok(await visitOf(other));
  assert.equal(await db.visitOutcomes.countDocuments({ orgId }), 0);
  assert.equal(await db.submissions.countDocuments({ orgId }), 1, 'its response stays');
});

test('a backup only seconds old is noticed by a deletion it forgot', async (context) => {
  const kit = extend(await startRecovery(context));
  const { tick, backup, visit, forget } = kit;
  await tick();
  const key = deletionKey();
  await visit(promo, { key });
  await tick();
  const restore = await backup();
  await forget(key);
  await restore();
  const again = await kit.restart();
  await again.get(Continuity).look();
  assert.ok(await again.get(Continuity).locked());
});
