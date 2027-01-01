import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { MongoClient } from 'mongodb';
import { AnalyticsIngest } from '../dist/modules/analytics/ingest.service.js';
import { Database } from '../dist/database/database.js';
import { digest, formReference, startCampaigns } from './campaigns-fixture.mjs';

/**
 * A response is stored once and answered truly, whatever happens to analytics or to the database
 * while it comes in. MongoDB itself is made to fail here (its `failCommand` fail point), so this
 * checks what the driver and the server really do. It needs a test server that was started with
 * `--setParameter enableTestCommands=1`; without that these tests are skipped, and say so.
 */
const appName = `nithly-intake-${process.pid}`;
let client;
let able = false;
before(async () => {
  client = await new MongoClient(process.env.MONGODB_URI).connect();
  able = await client
    .db('admin')
    .command({ configureFailPoint: 'failCommand', mode: 'off' })
    .then(
      () => true,
      () => false,
    );
});
after(async () => {
  if (able) {
    await client.db('admin').command({ configureFailPoint: 'failCommand', mode: 'off' });
  }
  await client.close();
});

const start = async (context) => {
  if (!able) {
    context.skip('This MongoDB has no fail points (enableTestCommands).');
    return null;
  }
  const kit = await startCampaigns(context);
  // Only this test's own connection fails, not the files that run beside it.
  const database = kit.app.get(Database);
  const own = await new MongoClient(process.env.MONGODB_URI, { appName }).connect();
  const former = { client: database.client, db: database.db };
  Object.assign(database, { client: own, db: own.db(former.db.databaseName) });
  context.after(async () => {
    await Promise.all([own.close(), former.client.close()]);
  });
  const fail = (failCommands, data, mode = { times: 1 }) =>
    client.db('admin').command({
      configureFailPoint: 'failCommand',
      mode,
      data: { appName, failCommands, ...data },
    });
  const heal = () => client.db('admin').command({ configureFailPoint: 'failCommand', mode: 'off' });
  const { db, orgId, site, secret } = kit;
  const { secret: apiSecret = secret } = (await site.create('production', 'Failing')).body;
  const send = (session, key = randomUUID(), email = `person-${randomUUID()}@example.test`) =>
    site.submit(apiSecret, {
      key,
      body: {
        answers: { [site.emailKey]: email },
        ...(session && { attribution: { session: formReference(session) } }),
      },
    });
  /** What was stored for one response, counted: one of each, or it isn't right. */
  const stored = async (submissionId) => ({
    submissions: await db.submissions.countDocuments({ _id: submissionId }),
    conversions: await db.conversions.countDocuments({ submissionId, status: 'counted' }),
    receipts: await db.submissionReceipts.countDocuments({ submissionId }),
    received: await db.submissionEvents.countDocuments({ submissionId, type: 'received' }),
  });
  const once = { submissions: 1, conversions: 1, receipts: 1, received: 1 };
  const total = () => db.submissions.countDocuments({ orgId });
  return { ...kit, fail, heal, send, stored, once, total, name: former.db.databaseName };
};

test('a failing visit costs a response its source, never the response', async (context) => {
  const kit = await start(context);
  if (!kit) {
    return;
  }
  const { db, visit, send, fail, heal, stored, once, settle, orgId, name } = kit;
  const sessions = `${name}.analytics_sessions`;
  const outcomes = `${name}.visit_outcomes`;
  const promo = { source: 'whatsapp', campaign: 'promo' };
  const cases = [
    ['too slow, for ever', ['findAndModify'], { namespace: sessions, errorCode: 50 }, 'alwaysOn'],
    ['refused, for ever', ['insert'], { namespace: outcomes, errorCode: 8000 }, 'alwaysOn'],
    [
      'in conflict, for ever',
      ['findAndModify'],
      { namespace: sessions, errorCode: 112, errorLabels: ['TransientTransactionError'] },
      'alwaysOn',
    ],
  ];
  for (const [label, commands, data, mode] of cases) {
    const session = await visit(promo);
    await fail(commands, data, mode);
    const started = Date.now();
    const response = await send(session);
    await heal();
    assert.equal(response.status, 201, `${label}: ${JSON.stringify(response.body)}`);
    assert.ok(Date.now() - started < 5_000, label);
    assert.deepEqual(await stored(response.body.id), once, label);
    const conversion = await db.conversions.findOne({ submissionId: response.body.id });
    assert.deepEqual(conversion.attribution, { first: null, converting: null }, label);
    // Its contact and everything after it are made as for any other.
    await settle();
    const { email } = await db.submissions.findOne({ _id: response.body.id });
    assert.equal(await db.contacts.countDocuments({ orgId, email }), 1, label);
  }

  // Failing once only, or losing its connection, it even keeps its source.
  for (const [label, data] of [
    ['once', { namespace: sessions, errorCode: 50 }],
    ['disconnected', { namespace: sessions, closeConnection: true }],
  ]) {
    const session = await visit(promo);
    await fail(['findAndModify'], data);
    const response = await send(session);
    assert.equal(response.status, 201, label);
    assert.deepEqual(await stored(response.body.id), once, label);
    const { attribution, visitOutcome } = await db.conversions.findOne({
      submissionId: response.body.id,
    });
    assert.deepEqual([attribution.converting.utm.campaign, visitOutcome], ['promo', 'counted']);
    const visited = await db.analyticsSessions.findOne({ sessionId: digest(session) });
    assert.equal(visited.acceptedResponses, 1);
  }
});

test('a transaction that MongoDB ends is run again, and stored once', async (context) => {
  const kit = await start(context);
  if (!kit) {
    return;
  }
  const { visit, send, fail, stored, once, name } = kit;
  for (const [label, commands, data] of [
    [
      'ended before the response is written',
      ['insert'],
      {
        namespace: `${name}.submissions`,
        errorCode: 251,
        errorLabels: ['TransientTransactionError'],
      },
    ],
    ['connection lost on commit', ['commitTransaction'], { closeConnection: true }],
  ]) {
    const session = await visit();
    await fail(commands, data);
    const response = await send(session);
    assert.equal(response.status, 201, `${label}: ${JSON.stringify(response.body)}`);
    assert.deepEqual(await stored(response.body.id), once, label);
  }
});

test('a commit whose answer is lost is answered by what was stored', async (context) => {
  const kit = await start(context);
  if (!kit) {
    return;
  }
  const { send, fail, stored, once, total } = kit;
  // The commit goes through, and the server then says that waiting for it took too long. The
  // driver gives up on that one.
  const committed = {
    writeConcernError: { code: 50, codeName: 'MaxTimeMSExpired', errmsg: 'synthetic' },
  };
  const before = await total();
  const key = randomUUID();
  const email = 'ambiguous@example.test';
  await fail(['commitTransaction'], committed);
  const response = await send(undefined, key, email);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.deepEqual(await stored(response.body.id), once);
  const again = await send(undefined, key, email);
  assert.deepEqual([again.status, again.body.id], [200, response.body.id], 'a repeat, and known');
  assert.equal(await total(), before + 1);

  // This one never went through. It isn't claimed, and sending it again stores it once.
  const other = randomUUID();
  await fail(['commitTransaction'], { errorCode: 50 });
  const refused = await send(undefined, other, email);
  assert.equal(refused.status, 503);
  assert.equal(await total(), before + 1);
  const second = await send(undefined, other, email);
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.deepEqual(await stored(second.body.id), once);
  assert.equal(await total(), before + 2);
});

test('a crowd of visits is counted short before it takes connections from forms', async (context) => {
  const kit = await startCampaigns(context);
  const ingest = kit.app.get(AnalyticsIngest);
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const real = ingest.take;
  let started = 0;
  ingest.take = async () => {
    started += 1;
    await held;
  };
  // Of one website no more than six at once; of all of them, ten.
  const from = (trackingId, length) => Array.from({ length }, () => ingest.accept({ trackingId }));
  const crowd = from(randomUUID(), 20);
  assert.equal(started, 6);
  crowd.push(...from(randomUUID(), 20));
  assert.equal(started, 10);
  const id = await kit.respond('during@example.test', undefined, undefined, false);
  assert.ok(id, 'forms go on');
  release();
  await Promise.all(crowd);
  ingest.take = real;
  await kit.visit();
  assert.equal(await kit.db.analyticsSessions.countDocuments({ orgId: kit.orgId }), 1);
});
