/**
 * The release before rules for page addresses (Release B), beside this one and after a rollback,
 * on one database. Not part of the test suite:
 *
 *   MONGODB_URI=<disposable replica set on this machine> \
 *     node test/addresses-drill.mjs <a built checkout of the release before>
 *
 * 1. This version collects a website with a rule, and loses some of its visits to the limit.
 * 2. The earlier release runs beside it with analytics on: it counts on the same day's use, and
 *    records what the rule hides. This is why a rollback needs analytics off.
 * 3. The earlier release runs with analytics off: it takes no visit, and withdrawals, deletions,
 *    forms and reports work.
 * 4. This version goes on, remembers what was missed, and the clean-up removes what the earlier
 *    release recorded, without losing a visit, a conversion or a campaign's results.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';
import { AddressCleanup } from '../dist/modules/reports/address-cleanup.js';
import { deletionKey, formReference, message, ref } from './visits.mjs';

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
}
const print = (text) => process.stdout.write(`${text}\n`);
const utm = { source: 'whatsapp', campaign: 'promo' };
/** Both releases must read the same references and confirmations. */
const settings = (database) => ({
  MONGODB_DATABASE: database,
  FORMS_SECRET: 'cd'.repeat(32),
  AUTH_CODE_SECRET: 'ab'.repeat(32),
});

/** What both releases answer, for a workspace that already exists. */
const requests = ({ send }, { orgId, owner, site }, appOrigin) => {
  const publicly = (kind, body) =>
    send(`/api/v1/public/analytics/${site.trackingId}/${kind}`, {
      body: JSON.stringify(body),
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        Origin: `https://${site.hostname}`,
        'User-Agent': 'Mozilla/5.0 (Synthetic Test Browser)',
      },
    });
  return {
    read: async (path) => {
      const { status, body } = await send(`/api/v1/organizations/${orgId}${path}`, {
        method: 'GET',
        body: undefined,
        host: new URL(appOrigin).host,
        headers: { Origin: appOrigin, Cookie: owner, Accept: 'application/json;v=4' },
      });
      assert.equal(status, 200, `${path} ${JSON.stringify(body)}`);
      return body;
    },
    visit: async (path) => {
      const [session, key] = [ref(), deletionKey()];
      const batch = message({ session, key, path, start: { landingPath: path, utm } });
      return { session, key, status: (await publicly('events', batch)).status };
    },
    withdraw: async (session) => (await publicly('withdraw', { v: 2, sessions: [session] })).status,
    forget: async (key) => (await publicly('forget', { v: 2, keys: [key] })).status,
    respond: async (session) => {
      const { status, body } = await send(site.endpoint, {
        body: {
          answers: { [site.emailKey]: `person-${randomUUID()}@example.test` },
          attribution: { session: formReference(session) },
        },
        headers: { Authorization: `Bearer ${site.secret}`, 'Idempotency-Key': randomUUID() },
      });
      assert.ok(status < 300, JSON.stringify(body));
      return status;
    },
  };
};

/** In a process of its own, with the earlier release's code. */
const earlier = async (directory, database, analytics, about) => {
  const { appOrigin, startApiFixture } = await import(
    pathToFileURL(resolve(directory, 'test/api-fixture.mjs')).href
  );
  const closers = [];
  const context = { after: (close) => closers.unshift(close) };
  try {
    const kit = await startApiFixture(context, {
      ...settings(database),
      VISIT_ANALYTICS: analytics,
    });
    const does = requests(kit, about, appOrigin);
    const visit = await does.visit('/Staff/Ada-Obi');
    const result = {
      events: visit.status,
      form: await does.respond(visit.session),
      withdrawal: await does.withdraw(about.withdraws.session),
      deletion: await does.forget(about.forgets.key),
      panel: (await does.read(`/websites/${about.site.websiteId}/analytics`)).enabled,
      visits: typeof (await does.read('/reports/traffic?days=30')).sessions,
      performance: typeof (await does.read(`/campaigns/${about.campaignId}/performance?days=30`)),
    };
    print(`RESULT ${JSON.stringify(result)}`);
  } finally {
    for (const close of closers) {
      await close();
    }
  }
};
const runEarlier = (directory, database, analytics, about) =>
  new Promise((done, failed) => {
    execFile(
      process.execPath,
      [
        ...[fileURLToPath(import.meta.url), '--earlier', directory, database, analytics],
        JSON.stringify(about),
      ],
      { env: process.env, timeout: 120_000 },
      (error, stdout, stderr) =>
        error
          ? failed(new Error(`${stdout}\n${stderr}`))
          : done(JSON.parse(/^RESULT (.*)$/m.exec(stdout)?.[1] ?? 'null')),
    );
  });

const drill = async (directory) => {
  const { appOrigin } = await import('./api-fixture.mjs');
  const { start } = await import('./consent-fixture.mjs');
  const database = `nithly_addresses_drill_${randomUUID().slice(0, 8)}`;
  const closers = [];
  const context = { after: (close) => closers.unshift(close) };
  try {
    const kit = await start(context, settings(database));
    const { db, orgId, site } = kit;
    const campaignId = await kit.campaign();
    await kit.link(campaignId, { tags: { source: utm.source, campaign: utm.campaign } });
    const about = {
      ...{ orgId, campaignId, owner: kit.owner },
      site: {
        ...{ websiteId: site.websiteId, hostname: site.hostname, endpoint: site.endpoint },
        ...{ emailKey: site.emailKey, trackingId: site.tracking.production, secret: kit.secret },
      },
    };
    const does = requests(kit, about, appOrigin);
    const addressesOf = async () => {
      const [views, visits, conversions] = await Promise.all([
        db.analyticsPageViews.find({ orgId }).toArray(),
        db.analyticsSessions.find({ orgId }).toArray(),
        db.conversions.find({ orgId }).toArray(),
      ]);
      return {
        counts: [views.length, visits.length, conversions.length],
        names: (JSON.stringify([views, visits, conversions]).match(/ada-obi/giu) ?? []).length,
      };
    };

    // 1. A rule, a visit it hides, and a limit that turns one away.
    await db.websites.updateOne({ _id: site.websiteId }, { $set: { hiddenPaths: ['/staff'] } });
    const hidden = await does.visit('/Staff/Ada-Obi');
    assert.equal(hidden.status, 204);
    assert.equal((await addressesOf()).names, 0);
    const [withdraws, forgets] = [await does.visit('/pricing'), await does.visit('/pricing')];
    await db.websites.updateOne({ _id: site.websiteId }, { $set: { analyticsDailyEvents: 3 } });
    await does.visit('/pricing');
    await db.websites.updateOne({ _id: site.websiteId }, { $unset: { analyticsDailyEvents: 1 } });
    const usage = () => db.analyticsUsage.findOne({ orgId, websiteId: site.websiteId });
    const missed = await usage();
    assert.ok(missed.missedFrom, 'the limit left a gap');
    assert.equal(missed.accepted, 3);
    print('1. This version hid what the rule covers, and noted what the limit turned away.');

    // 2. The earlier release beside this one, with analytics on.
    const beside = await runEarlier(directory, database, 'on', { ...about, withdraws, forgets });
    assert.deepEqual(beside, {
      ...{ events: 204, form: 201, withdrawal: 204, deletion: 204, panel: true },
      ...{ visits: 'number', performance: 'object' },
    });
    const recorded = await addressesOf();
    assert.ok(recorded.names > 0, 'the earlier release knows no rule');
    assert.equal((await usage()).accepted, 4, 'both count on the same use');
    const later = await does.visit('/Staff/Ada-Obi');
    assert.equal(later.status, 204);
    assert.equal((await addressesOf()).names, recorded.names, 'this version still hides');
    print('2. Side by side both work. The earlier release recorded an address the rule hides.');

    // 3. A rollback in the documented order: analytics off.
    const before = await addressesOf();
    const more = { withdraws: later, forgets: hidden };
    const off = await runEarlier(directory, database, 'off', { ...about, ...more });
    assert.deepEqual(off, {
      ...{ events: 404, form: 201, withdrawal: 204, deletion: 204, panel: false },
      ...{ visits: 'number', performance: 'object' },
    });
    const after = await addressesOf();
    assert.equal(after.names, before.names, 'nothing was recorded with analytics off');
    print('3. Rolled back with analytics off: 404 for events, and everything else works.');

    // 4. Forward again.
    const still = await usage();
    assert.deepEqual(still.missedFrom, missed.missedFrom);
    assert.ok(still.expiresAt.getTime() > Date.now() + 700 * 86_400_000, 'the gap is kept');
    const report = async () => {
      const { visitors, sessions, pageViews, conversion, availability } = await does.read(
        '/reports/traffic?days=30',
      );
      return { visitors, sessions, pageViews, conversion, availability };
    };
    const reported = await report();
    const input = {
      ...{ orgId, websiteId: site.websiteId },
      ...{ operator: 'synthetic-operator', reference: 'DRILL-3' },
    };
    const cleanup = kit.app.get(AddressCleanup);
    await cleanup.run({ ...input, apply: false });
    assert.equal((await addressesOf()).names, before.names, 'looking changes nothing');
    await cleanup.run({ ...input, apply: true });
    const cleaned = await addressesOf();
    assert.deepEqual(cleaned, { counts: after.counts, names: 0 });
    assert.deepEqual(await report(), reported);
    print(
      `4. Forward again: the gap is remembered and the address is gone. ${JSON.stringify(reported)}`,
    );
    print('Passed.');
  } finally {
    for (const close of closers) {
      await close();
    }
    const client = await new MongoClient(uri).connect();
    await client.db(database).dropDatabase();
    await client.close();
  }
};

const [first, ...others] = process.argv.slice(2);
if (first === '--earlier') {
  const [directory, database, analytics, about] = others;
  await earlier(directory, database, analytics, JSON.parse(about));
} else {
  assert.ok(first, 'Name the directory of the release before this one, built.');
  await drill(first);
}
