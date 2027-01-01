import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { AnalyticsIngest } from '../dist/modules/analytics/ingest.service.js';
import { extend, minute, none, promo, start } from './consent-fixture.mjs';
import { startRecovery } from './recovery-fixture.mjs';
import { deletionKey, digest, formReference, message, ref } from './visits.mjs';

/**
 * The deletion credential reaches the server in two kinds of message only: the registration of a
 * visit, which may be repeated, and a deletion. Synthetic data only.
 */
const arrived = { landingPath: '/', utm: promo };
const event = (n, t = 0) => ({ id: ref(), kind: 'page', path: '/pricing', n, t });

test('a deletion key beside ordinary events is refused, and nothing of the message is kept', async (context) => {
  const { db, orgId, site, visitOf, viewsOf, own } = await start(context);
  const [visitor, session, key] = [ref(), ref(), deletionKey()];
  const registration = message({ visitor, session, key, start: arrived });
  const wrong = [[event(2)], [event(1), event(2)], [event(1), event(1)], [event(2), event(1)]].map(
    (events) => ({ ...registration, events }),
  );
  for (const known of [false, true]) {
    for (const batch of wrong) {
      const answer = await site.track(JSON.stringify(batch));
      assert.equal(answer.status, 204);
      assert.equal(answer.headers['access-control-allow-origin'], undefined, 'not confirmed');
      assert.ok(!answer.body);
    }
    assert.equal(await viewsOf(session), known ? 1 : 0);
    assert.equal(await db.analyticsDeletionKeys.countDocuments({ orgId }), known ? 1 : 0);
    if (!known) {
      const answer = await site.track(JSON.stringify(registration));
      assert.equal(answer.headers['access-control-allow-origin'], own);
    }
  }
  const [usage] = await db.analyticsUsage.find({ orgId }).toArray();
  assert.equal(usage.rejected.invalid, 8);
  // The same events are taken without it.
  await site.track(JSON.stringify({ ...registration, deletionKey: undefined, events: [event(2)] }));
  assert.equal((await visitOf(session)).pageViews, 2);
});

test('a registration that is repeated, also all at once, counts once', async (context) => {
  const { db, orgId, site, visitOf, viewsOf, own, api } = await start(context);
  const registration = message({ start: arrived });
  // As many as a server takes of one website at once, and then more.
  const answers = [];
  for (const length of [6, 2]) {
    answers.push(
      ...(await Promise.all(
        Array.from({ length }, () => site.track(JSON.stringify(registration))),
      )),
    );
  }
  for (const { headers } of answers) {
    assert.equal(headers['access-control-allow-origin'], own, 'each is confirmed');
  }
  // Much later, after the visit went on and brought a response.
  const { session, visitor } = registration;
  await site.track(message({ session, visitor, key: undefined, events: [event(2)] }));
  assert.equal((await api(formReference(session))).converting.utm.campaign, 'promo');
  const before = await visitOf(session);
  await site.track(
    JSON.stringify({ ...registration, sent: 7 * minute, start: { landingPath: '/x' } }),
  );
  const after = await visitOf(session);
  for (const name of [
    'pageViews',
    'landingPath',
    'utm',
    'acceptedResponses',
    'converted',
    'handle',
  ]) {
    assert.deepEqual(after[name], before[name], name);
  }
  assert.equal(await viewsOf(session), 2);
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 1);
  assert.equal(await db.analyticsDeletionKeys.countDocuments({ orgId }), 1);
  const [usage] = await db.analyticsUsage.find({ orgId }).toArray();
  assert.equal(usage.accepted, 2, 'and takes its place in the day’s allowance once');
});

test('a registration sent again brings no withdrawn or deleted visit back, whenever it comes', async (context) => {
  const kit = await start(context);
  const { app, db, orgId, site, visitOf, viewsOf, withdraw, forget, api } = kit;
  const ingest = app.get(AnalyticsIngest);
  const ends = {
    withdraw: ({ session }) => withdraw(session),
    forget: ({ deletionKey: key }) => forget(key),
  };
  const nothing = async ({ session }, why) => {
    const visit = await visitOf(session);
    assert.ok(visit === null || visit.withdrawnAt, why);
    assert.deepEqual(await api(formReference(session)), none, why);
  };
  for (const [name, end] of Object.entries(ends)) {
    const again = (batch) => site.track(JSON.stringify({ ...batch, at: Date.now() }));
    // Registered, ended, and sent again: one that the browser never saw confirmed.
    const known = message({ start: arrived });
    await again(known);
    assert.equal((await end(known)).status, 204);
    const views = await viewsOf(known.session);
    assert.equal((await again(known)).headers['access-control-allow-origin'], undefined);
    await Promise.all([again(known), again(known), again(known)]);
    assert.equal(await viewsOf(known.session), views, name);
    await nothing(known, `${name}, known`);

    // Ended before any registration arrived.
    const never = message({ start: arrived });
    assert.equal((await end(never)).status, 204);
    await again(never);
    assert.equal(await visitOf(never.session), null);
    await nothing(never, `${name}, never known`);

    // Ended at each moment of its being stored.
    for (const step of ['keepDeletionKey', 'storeEvents', 'storeSession']) {
      const during = message({ start: arrived });
      const real = ingest[step];
      ingest[step] = async (...args) => {
        const result = await real.apply(ingest, args);
        assert.equal((await end(during)).status, 204);
        return result;
      };
      const answer = await again(during);
      ingest[step] = real;
      assert.equal(answer.headers['access-control-allow-origin'], undefined);
      await again(during);
      assert.equal(await viewsOf(during.session), 0, `${name} during ${step}`);
      await nothing(during, `${name} during ${step}`);
    }
  }
  // Who withdrew can still have their visits deleted, and who was deleted has nothing left.
  assert.equal(await db.analyticsDeletionKeys.countDocuments({ orgId }), 4);
});

test('forms are received while registration is refused, fails, or never happens', async (context) => {
  const kit = await start(context);
  const { app, db, orgId, site, api, page } = kit;
  const before = await db.submissions.countDocuments({ orgId });
  const ingest = app.get(AnalyticsIngest);
  const real = ingest.keepDeletionKey;
  const lost = message({ start: arrived });
  assert.deepEqual(await page(formReference(lost.session), { embedded: true, json: true }), none);
  assert.deepEqual(await api(formReference(lost.session)), none);

  ingest.keepDeletionKey = () => Promise.reject(new Error(`no room for ${lost.deletionKey}`));
  const failed = await site.track(JSON.stringify(lost));
  assert.ok(!failed.headers['access-control-allow-origin']);
  assert.deepEqual(await page(formReference(lost.session), { embedded: true, json: true }), none);
  assert.deepEqual(await api(formReference(lost.session)), none);
  ingest.keepDeletionKey = real;

  // Once it gets through, the next response has its source. The earlier ones stay as they were.
  await site.track(JSON.stringify(lost));
  const { converting } = await page(formReference(lost.session), { embedded: true, json: true });
  assert.equal(converting.utm.campaign, 'promo');
  assert.equal(await db.submissions.countDocuments({ orgId }), before + 5);
  assert.equal(await db.conversions.countDocuments({ orgId, status: 'counted' }), before + 5);
});

test('the deletion key is in no log, no answer and no database, whatever goes wrong', async (context) => {
  const kit = extend(await startRecovery(context));
  const { app, db, site, tick, cutLedger, forget, ledger, logs } = kit;
  await tick();
  const answers = [];
  const secrets = new Set();
  const remember = (key) => {
    secrets.add(key);
    return key;
  };
  const say = async (body, options) => {
    answers.push(await site.track(typeof body === 'string' ? body : JSON.stringify(body), options));
  };
  const made = () => {
    const batch = message({ start: arrived });
    remember(batch.deletionKey);
    return batch;
  };
  const good = made();
  await say(good);
  await say({ ...made(), events: [event(3)] });
  await say({ ...made(), visitor: 'x' });
  await say(JSON.stringify(made()).slice(0, -1));
  await say({ ...made(), start: { landingPath: '/', filler: 'x'.repeat(20_000) } });
  await say(made(), { origin: 'https://elsewhere.example.test' });
  await say(made(), { agent: 'Googlebot/2.1' });
  await say({ v: 2, keys: [remember(deletionKey()), 'short'] }, { kind: 'forget' });
  await say({ v: 2, sessions: [remember(deletionKey())] }, { kind: 'withdraw' });
  await say({ v: 2, keys: [remember(deletionKey())] }, { kind: 'nothing-here' });

  // Errors of our own that name it: a database says what it couldn't store.
  const ingest = app.get(AnalyticsIngest);
  for (const step of ['keepDeletionKey', 'storeEvents', 'storeSession']) {
    const real = ingest[step];
    const batch = made();
    ingest[step] = () => Promise.reject(new Error(`E11000 dup key: ${batch.deletionKey}`));
    await say(batch);
    ingest[step] = real;
  }
  // The ledger is away, so the deletion waits.
  const back = cutLedger();
  const waiting = await forget(good.deletionKey);
  assert.equal(waiting.status, 503);
  answers.push(waiting);

  const reader = await new MongoClient(process.env.MONGODB_URI).connect();
  context.after(() => reader.close());
  const everything = [];
  for (const database of [reader.db(db.submissions.dbName), ledger]) {
    for (const { name } of await database.listCollections().toArray()) {
      if (!name.startsWith('system.')) {
        everything.push(...(await database.collection(name).find({}).toArray()));
      }
    }
  }
  const stored = JSON.stringify(everything);
  assert.ok(stored.includes(digest(good.deletionKey)), 'only its digest is');
  assert.ok(logs.length > 0);
  const said = JSON.stringify(answers.map(({ status, headers, body }) => [status, headers, body]));
  for (const secret of secrets) {
    for (const [where, text] of Object.entries({ stored, said, logs: logs.join('\n') })) {
      assert.ok(!text.includes(secret), where);
    }
  }
  back();
  assert.equal((await forget(good.deletionKey)).status, 204);
  assert.equal(await db.analyticsDeletionKeys.findOne({ _id: digest(good.deletionKey) }), null);
});
