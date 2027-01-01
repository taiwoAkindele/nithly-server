import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { checkMigrations, MigrationError, MigrationRunner } from '../dist/database/migrations.js';
import { migrations } from '../dist/migrations/index.js';
import { baselineIndexes, indexName } from '../dist/migrations/0001-baseline-indexes.js';
import { apiKeyIndexes } from '../dist/migrations/0003-api-key-indexes.js';
import { conversionReportIndexes } from '../dist/migrations/0004-conversion-report-indexes.js';
import { analyticsIndexes } from '../dist/migrations/0005-analytics-indexes.js';
import { analyticsDeletionKeyIndexes } from '../dist/migrations/0006-analytics-deletion-keys.js';
import {
  addDeletionRequests,
  deletionRequestIndexes,
} from '../dist/migrations/0017-deletion-requests.js';
import {
  addConsentedVisits,
  consentedVisitIndexes,
} from '../dist/migrations/0018-consented-visits.js';
import { websiteAnalyticsOf } from '../dist/modules/websites/index.js';
import { Logger } from '../dist/platform/logging/logger.js';

/**
 * Migrations against databases of their own, created for each test and dropped after it: the
 * runner changes the schema, so nothing here touches the database other tests share.
 */
const scratch = async (context) => {
  assert.ok(process.env.MONGODB_URI, 'Set MONGODB_URI to an isolated test replica set.');
  const name = `nithly_migrations_${randomUUID().slice(0, 8)}`;
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const db = client.db(name);
  context.after(async () => {
    await db.dropDatabase();
    await client.close();
  });
  const transaction = (operation) =>
    client.withSession((session) => session.withTransaction(() => operation(session)));
  const lines = [];
  const logger = new Logger('debug', (line) => lines.push(JSON.parse(line)));
  const runner = (list, options) =>
    new MigrationRunner(db, transaction, list, logger, { pollMs: 20, ...options });
  return { name, db, runner, lines };
};

/** A migration that counts its runs in a collection, slowly enough for runners to overlap. */
const counting = (id, { fail = 0, delayMs = 50, destructive } = {}) => {
  let failures = fail;
  return {
    id,
    description: `Counts its runs (${id}).`,
    ...(destructive && { destructive: true }),
    async apply({ db }) {
      await sleep(delayMs);
      if (failures > 0) {
        failures -= 1;
        throw new TypeError('synthetic failure');
      }
      await db.collection('runs').updateOne({ _id: id }, { $inc: { count: 1 } }, { upsert: true });
    },
  };
};

const runs = async (db, id) => (await db.collection('runs').findOne({ _id: id }))?.count ?? 0;

test('the list of migrations is ordered, unique and well named', () => {
  assert.equal(checkMigrations(migrations), migrations);
  const valid = counting('0001-first');
  assert.throws(() => checkMigrations([valid, counting('0001-first')]), MigrationError);
  assert.throws(() => checkMigrations([counting('0002-b'), counting('0001-a')]), MigrationError);
  assert.throws(() => checkMigrations([counting('1-bad')]), MigrationError);
  assert.throws(() => checkMigrations([counting('0001-Bad_Name')]), MigrationError);
});

test('the baseline creates every index once, and a rerun changes nothing', async (context) => {
  const { db, runner } = await scratch(context);
  const plan = await runner(migrations).plan();
  assert.equal(plan[0].changes.length, baselineIndexes.length);
  assert.deepEqual(await runner(migrations).migrate(), {
    applied: [
      '0001-baseline-indexes',
      '0003-api-key-indexes',
      '0004-conversion-report-indexes',
      '0005-analytics-indexes',
      '0006-analytics-deletion-keys',
      '0007-contact-indexes',
      '0008-consent-without-response',
      '0009-queue-contact-backfill',
      '0010-campaign-indexes',
      '0011-queue-contact-history',
      '0012-visit-outcomes',
      '0013-job-history-index',
      '0014-automation-indexes',
      '0015-mail-records',
      '0016-sending-safety',
      '0017-deletion-requests',
      '0018-consented-visits',
    ],
  });

  for (const [collection, keys, options] of baselineIndexes) {
    const names = (await db.collection(collection).indexes()).map(({ name }) => name);
    const name = indexName(keys, options);
    // 0008 replaces this one, so consent can exist without a response.
    const replaced = collection === 'consent_records' && name === 'submissionId_1';
    assert.ok(names.includes(replaced ? 'consent_per_response' : name), `${collection} ${name}`);
    assert.ok(!replaced || !names.includes(name));
  }
  const keyIndexes = await db.collection('api_keys').indexes();
  assert.ok(keyIndexes.some(({ key, unique }) => key.verifier === 1 && unique));
  assert.ok(keyIndexes.some(({ name }) => name === indexName(apiKeyIndexes.website)));
  for (const [collection, indexes] of Object.entries({
    ...analyticsIndexes,
    ...analyticsDeletionKeyIndexes,
  })) {
    const present = await db.collection(collection).indexes();
    for (const [keys, options] of indexes) {
      assert.ok(
        present.some(
          ({ name, expireAfterSeconds }) =>
            name === indexName(keys) && expireAfterSeconds === options.expireAfterSeconds,
        ),
        `${collection} ${indexName(keys)}`,
      );
    }
  }
  const conversionIndexes = await db.collection('conversions').indexes();
  assert.ok(
    conversionIndexes.some(({ name }) => name === indexName(conversionReportIndexes.workspace)),
  );
  // Only destructive migrations are left, for an operator to apply by hand.
  assert.ok((await runner(migrations).plan()).every(({ destructive }) => destructive));
  // Nothing due: no lock taken, nothing written.
  const before = await db.command({ dbHash: 1 });
  assert.deepEqual(await runner(migrations).migrate(), { applied: [] });
  assert.equal((await db.command({ dbHash: 1 })).md5, before.md5);
  const record = await db.collection('schema_migrations').findOne({ _id: '0001-baseline-indexes' });
  assert.equal(record.status, 'applied');
  assert.equal(record.attempts, 1);
});

test('earlier releases are kept out for good, and a recovery under way goes on', async (context) => {
  const { db, runner } = await scratch(context);
  const state = () => db.collection('platform_state').findOne({ _id: 'platform' });
  const barrier = {
    why: 'announced',
    at: new Date(0),
    by: 'newer_server',
    reference: 'minimum release',
  };
  const apply = () => addDeletionRequests.apply({ db });

  // A database no server has used yet: the first one writes this itself.
  await apply();
  assert.equal(await state(), null);

  // One in use, and then one that somebody is recovering.
  await db.collection('platform_state').insertOne({ _id: 'platform', databaseId: 'synthetic' });
  await apply();
  assert.deepEqual(await state(), {
    _id: 'platform',
    databaseId: 'synthetic',
    recovery: barrier,
    minimumRelease: 2,
  });
  const recovery = { why: 'restored', at: new Date(), by: 'operator', reference: 'TEST-1' };
  await db.collection('platform_state').replaceOne({ _id: 'platform' }, { recovery });
  await apply();
  const moved = await state();
  assert.deepEqual([moved.stopped, moved.recovery], [recovery, barrier]);
  // Again, as after a failure: nothing moves twice. A later release’s number is never lowered.
  await db.collection('platform_state').updateOne({}, { $set: { minimumRelease: 3 } });
  await apply();
  assert.deepEqual(await state(), { ...moved, minimumRelease: 3 });

  for (const [collection, indexes] of Object.entries(deletionRequestIndexes)) {
    const present = (await db.collection(collection).indexes()).map(({ key }) =>
      JSON.stringify(key),
    );
    for (const [keys] of indexes) {
      assert.ok(present.includes(JSON.stringify(keys)), collection);
    }
  }
  assert.ok((await runner(migrations).migrate()).applied.includes('0017-deletion-requests'));
});

test('each website keeps its choice about analytics, and earlier servers collect nothing', async (context) => {
  const { db } = await scratch(context);
  const apply = () => addConsentedVisits.apply({ db });
  const website = (id, fields = {}) => ({ _id: id, orgId: 'one', operationId: id, ...fields });
  await db
    .collection('websites')
    .insertMany([
      website('untouched'),
      website('on', { analytics: { enabled: true, arrivalContext: false } }),
      website('off', { analytics: { enabled: false } }),
      website('context', { analytics: { arrivalContext: false } }),
    ]);
  const states = async () =>
    Object.fromEntries(
      (await db.collection('websites').find({}).toArray()).map((site) => [site._id, site]),
    );
  await apply();
  const moved = await states();
  // What this release and the one before it read, each with its own rule for a missing value.
  const now = (site) => websiteAnalyticsOf(site).enabled;
  const before = (site) => site.analytics?.enabled !== false;
  assert.deepEqual(
    Object.values(moved).map((site) => [site._id, now(site), before(site)]),
    [
      ['untouched', true, false],
      ['on', true, false],
      ['off', false, false],
      ['context', true, false],
    ],
  );
  assert.deepEqual(moved.on.analytics, { enabled: false, arrivalContext: false }, 'the rest stays');

  // Again, as after a failure, also once an owner has chosen since: nothing moves twice.
  await db
    .collection('websites')
    .updateOne({ _id: 'on' }, { $set: { visitAnalytics: { enabled: false } } });
  const chosen = await states();
  await apply();
  assert.deepEqual(await states(), chosen);

  for (const [collection, indexes] of Object.entries(consentedVisitIndexes)) {
    const present = (await db.collection(collection).indexes()).map(({ key }) =>
      JSON.stringify(key),
    );
    for (const [keys] of indexes) {
      assert.ok(present.includes(JSON.stringify(keys)), collection);
    }
  }
});

test('retired privacy settings are removed by hand, never from published versions', async (context) => {
  const { db, runner } = await scratch(context);
  const orgId = randomUUID();
  const retired = { purpose: 'Synthetic', lawfulBasis: 'consent', notice: 'Synthetic notice.' };
  const kept = { policyUrl: null, retentionDays: null, marketingConsent: null };
  // Unique values for the baseline's unique indexes.
  const unique = () => ({
    publicId: randomUUID(),
    createdBy: 'synthetic',
    operationId: randomUUID(),
  });
  await db.collection('forms').insertMany([
    { _id: 'old', orgId, ...unique(), draft: { title: 'Old', privacy: { ...retired, ...kept } } },
    { _id: 'new', orgId, ...unique(), draft: { title: 'New', privacy: kept } },
  ]);
  await db.collection('form_versions').insertOne({
    _id: 'v1',
    orgId,
    definition: { title: 'Old', privacy: { ...retired, ...kept } },
  });
  await db.collection('privacy_settings').insertOne({
    _id: randomUUID(),
    orgId,
    controllerName: 'Synthetic Ltd',
    privacyEmail: 'privacy@example.test',
    privacyPolicyUrl: 'https://synthetic.example.test/privacy',
  });

  // Startup applies the baseline and leaves this one waiting for an operator.
  assert.deepEqual(await runner(migrations).migrate(), {
    applied: [
      '0001-baseline-indexes',
      '0003-api-key-indexes',
      '0004-conversion-report-indexes',
      '0005-analytics-indexes',
      '0006-analytics-deletion-keys',
      '0007-contact-indexes',
      '0008-consent-without-response',
      '0009-queue-contact-backfill',
      '0010-campaign-indexes',
      '0011-queue-contact-history',
      '0012-visit-outcomes',
      '0013-job-history-index',
      '0014-automation-indexes',
      '0015-mail-records',
      '0016-sending-safety',
      '0017-deletion-requests',
      '0018-consented-visits',
    ],
  });
  const [step] = await runner(migrations).plan();
  assert.equal(step.id, '0002-remove-retired-privacy-settings');
  assert.equal(step.destructive, true);
  assert.deepEqual(step.changes, [
    'forms: remove purpose, lawful basis and notice from 1 draft(s)',
    'privacy_settings: remove business name and privacy email from 1 workspace(s)',
  ]);

  assert.deepEqual(await runner(migrations).migrate({ destructive: true }), {
    applied: ['0002-remove-retired-privacy-settings'],
  });
  assert.deepEqual((await db.collection('forms').findOne({ _id: 'old' })).draft.privacy, kept);
  assert.deepEqual((await db.collection('forms').findOne({ _id: 'new' })).draft.privacy, kept);
  // Published versions never change.
  assert.deepEqual(
    (await db.collection('form_versions').findOne({ _id: 'v1' })).definition.privacy,
    {
      ...retired,
      ...kept,
    },
  );
  const settings = await db.collection('privacy_settings').findOne({ orgId });
  assert.equal(settings.controllerName, undefined);
  assert.equal(settings.privacyEmail, undefined);
  assert.equal(settings.privacyPolicyUrl, 'https://synthetic.example.test/privacy');
  assert.deepEqual((await runner(migrations).plan()).length, 0);
});

test('processes starting together apply each migration exactly once', async (context) => {
  const { db, runner } = await scratch(context);
  const list = [counting('0001-a'), counting('0002-b'), counting('0003-c')];
  const results = await Promise.all(Array.from({ length: 6 }, () => runner(list).migrate()));
  assert.deepEqual(results.flatMap(({ applied }) => applied).sort(), [
    '0001-a',
    '0002-b',
    '0003-c',
  ]);
  for (const { id } of list) {
    assert.equal(await runs(db, id), 1, id);
  }
  assert.equal(await db.collection('schema_migrations_lock').countDocuments(), 0);
});

test('a failed migration is recorded, stops startup, and runs again next time', async (context) => {
  const { db, runner, lines } = await scratch(context);
  const list = [counting('0001-a'), counting('0002-flaky', { fail: 1 }), counting('0003-c')];
  await assert.rejects(runner(list).migrate(), (error) => {
    assert.ok(error instanceof MigrationError);
    assert.equal(error.reason, 'migration_failed');
    assert.equal(error.migration, '0002-flaky');
    return true;
  });
  const failed = await db.collection('schema_migrations').findOne({ _id: '0002-flaky' });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.failure, { errorClass: 'TypeError' });
  assert.equal(await runs(db, '0003-c'), 0, 'later migrations wait');
  assert.equal(await db.collection('schema_migrations_lock').countDocuments(), 0, 'lock released');

  assert.deepEqual(await runner(list).migrate(), { applied: ['0002-flaky', '0003-c'] });
  const recovered = await db.collection('schema_migrations').findOne({ _id: '0002-flaky' });
  assert.equal(recovered.status, 'applied');
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.failure, undefined);
  assert.equal(await runs(db, '0001-a'), 1);
  assert.ok(lines.some(({ event }) => event === 'migration_applied'));
  assert.ok(!JSON.stringify(lines).includes('synthetic failure'), 'messages are never logged');
});

test('a held lock makes others wait; an abandoned one expires', async (context) => {
  const { db, runner } = await scratch(context);
  const locks = db.collection('schema_migrations_lock');
  await locks.insertOne({
    _id: 'migrations',
    owner: 'a stopped process',
    acquiredAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
  await assert.rejects(
    runner([counting('0001-a')], { waitMs: 200 }).migrate(),
    (error) => error instanceof MigrationError && error.reason === 'migration_lock_timeout',
  );
  assert.equal(await runs(db, '0001-a'), 0);

  await locks.updateOne({ _id: 'migrations' }, { $set: { expiresAt: new Date(Date.now() - 1) } });
  assert.deepEqual(await runner([counting('0001-a')]).migrate(), { applied: ['0001-a'] });
  assert.equal(await locks.countDocuments(), 0);
});

test('destructive migrations never run at startup, only when asked', async (context) => {
  const { db, runner, lines } = await scratch(context);
  const list = [counting('0001-a'), counting('0002-drop-old', { destructive: true })];
  assert.deepEqual(await runner(list).migrate(), { applied: ['0001-a'] });
  assert.equal(await runs(db, '0002-drop-old'), 0);
  assert.ok(lines.some(({ event }) => event === 'migrations_need_operator'));
  // Tools may run on a database with only destructive migrations pending.
  await runner(list).verify();
  assert.deepEqual(await runner(list).migrate({ destructive: true }), {
    applied: ['0002-drop-old'],
  });
});

test('a version older than the database ignores migrations it does not know', async (context) => {
  const { db, runner } = await scratch(context);
  await runner([counting('0001-a'), counting('0002-newer')]).migrate();
  const older = runner([counting('0001-a')]);
  assert.deepEqual(await older.migrate(), { applied: [] });
  await older.verify();
  assert.deepEqual(
    (await older.status()).unknown.map(({ _id }) => _id),
    ['0002-newer'],
  );
  assert.equal(await runs(db, '0001-a'), 1);
});

test('verification refuses pending migrations and writes nothing', async (context) => {
  const { db, runner } = await scratch(context);
  await db.collection('marker').insertOne({ _id: 'present' });
  const before = await db.command({ dbHash: 1 });
  await assert.rejects(runner([counting('0001-a')]).verify(), (error) => {
    assert.equal(error.reason, 'schema_behind');
    assert.deepEqual(error.pending, ['0001-a']);
    return true;
  });
  assert.equal((await db.command({ dbHash: 1 })).md5, before.md5);
});

test('the application migrates a fresh database before it reports ready', async (context) => {
  const { name, db } = await scratch(context);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: 'http://127.0.0.1:5173',
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: name,
      JOB_RUNNER: 'off',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const ready = await fetch(new URL('/api/v1/health/ready', await app.getUrl()));
  assert.equal(ready.status, 200);
  const record = await db.collection('schema_migrations').findOne({ _id: '0001-baseline-indexes' });
  assert.equal(record.status, 'applied');
  assert.ok((await db.collection('submissions').indexes()).length > 1);
});
