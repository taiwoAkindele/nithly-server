import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { AnalyticsHealth } from '../dist/modules/analytics/analytics-health.js';
import { AnalyticsIngest } from '../dist/modules/analytics/ingest.service.js';
import { AnalyticsLimits } from '../dist/modules/analytics/limits.js';
import { appOrigin, browser, startApiFixture } from './api-fixture.mjs';
import { promo, start } from './consent-fixture.mjs';
import { deletionKey, digest, message, ref } from './visits.mjs';

/** How much analytics takes in, and that reports say what it didn't. */
const day = 86_400_000;
const date = (ms = 0) => new Date(Date.now() - ms).toISOString().slice(0, 10);
const usageOf = (db, trackingId) =>
  db.analyticsUsage.findOne({ environmentId: trackingId }, { sort: { day: -1 } });
/** One visit's message as ingest receives it, from an address of its own unless one is given. */
const messageFrom = (site, { now, client = randomUUID(), ...input } = {}) => ({
  ...{ trackingId: site.tracking.production, origin: `https://${site.hostname}` },
  body: JSON.stringify(message({ ...input, ...(now && { at: now.getTime() }) })),
  ...{ client, userAgent: browser, ...(now && { now }) },
});

test('two servers never take more than a day’s limit, also as the day begins', async (context) => {
  const [one, two] = [await startApiFixture(context), await startApiFixture(context)];
  const site = await one.website(await one.workspace());
  const { db } = one;
  await db.websites.updateOne({ _id: site.websiteId }, { $set: { analyticsDailyEvents: 25 } });
  const servers = [one, two].map(({ app }) => app.get(AnalyticsIngest));
  // Nothing of this day is there yet: the first messages all try to begin its record.
  const now = new Date(Date.now() - 60_000);
  for (let round = 0; round < 10; round += 1) {
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        servers[index % 2].accept(messageFrom(site, { now })),
      ),
    );
  }
  const own = { environmentId: site.tracking.production };
  const usage = await usageOf(db, site.tracking.production);
  assert.deepEqual([usage.accepted, usage.rejected.quota], [25, 55]);
  assert.equal(await db.analyticsUsage.countDocuments(own), 1);
  assert.equal(await db.analyticsPageViews.countDocuments(own), 25);
  assert.equal(await db.analyticsSessions.countDocuments(own), 25);
  const told = [...one.logs, ...two.logs].filter((line) => line.includes('limit_reached'));
  assert.equal(told.length, 1, 'logged once, by one of them');
  assert.ok(told[0].includes(site.websiteId) && !told[0].includes(site.hostname));
});

test('a website’s own limit comes before its workspace’s, and that before the default', async (context) => {
  const { app, workspace, website } = await startApiFixture(context);
  const shared = await workspace();
  const [first, second] = [await website(shared), await website(shared)];
  const limits = app.get(AnalyticsLimits);
  const { orgId } = shared;
  const shown = async (site) =>
    (await site.dashboard(`${site.websitePath}/analytics`)).body.environments.find(
      ({ environment }) => environment === 'production',
    ).usage;
  const both = async () => [(await shown(first)).limit, (await shown(second)).limit];
  assert.deepEqual(await both(), [10_000, 10_000]);
  await limits.setDailyEvents({ orgId, events: 300, apply: true });
  assert.deepEqual(await both(), [300, 300], 'each in full, not shared');
  await limits.setDailyEvents({ orgId, websiteId: first.websiteId, events: 200, apply: true });
  assert.deepEqual(await both(), [200, 300], 'also when it is lower');
  await limits.setDailyEvents({ orgId, events: null, apply: true });
  assert.deepEqual(await both(), [200, 10_000]);
  await limits.setDailyEvents({ orgId, websiteId: first.websiteId, events: null, apply: true });
  assert.deepEqual(await both(), [10_000, 10_000]);
  // One website at its limit takes nothing from the other.
  await limits.setDailyEvents({ orgId, websiteId: first.websiteId, events: 1, apply: true });
  for (const site of [first, first, second, second]) {
    await site.track(message());
  }
  assert.deepEqual([(await shown(first)).accepted, (await shown(second)).accepted], [1, 2]);
});

test('messages are limited for each address, and events for each day, and the two aren’t mixed up', async (context) => {
  const { app, db, workspace, website } = await startApiFixture(context);
  const site = await website(await workspace());
  const other = await website(await workspace());
  const ingest = app.get(AnalyticsIngest);
  const client = randomUUID();
  // A visit of many pages: one message with 19 events is one message, and 19 events.
  const visit = { visitor: ref(), session: ref(), key: deletionKey() };
  await ingest.accept(messageFrom(site, { ...visit, client }));
  await ingest.accept({
    ...messageFrom(site, { client }),
    body: JSON.stringify({
      ...message({
        ...visit,
        events: Array.from({ length: 19 }, (_, index) => ({ n: index + 2, t: index })),
      }),
      deletionKey: undefined,
    }),
  });
  assert.equal((await usageOf(db, site.tracking.production)).accepted, 20);
  const send = async (target, count) => {
    for (let sent = 0; sent < count; sent += 5) {
      await Promise.all(
        Array.from({ length: Math.min(5, count - sent) }, () =>
          ingest.accept(messageFrom(target, { client })),
        ),
      );
    }
  };
  await send(site, 123);
  const usage = await usageOf(db, site.tracking.production);
  // A minute can end in between, and then begins again: never more than 120 in one.
  assert.ok([5, 0].includes(usage.rejected?.rate ?? 0), JSON.stringify(usage));
  assert.equal(usage.accepted + (usage.rejected?.rate ?? 0), 143);
  assert.equal(usage.rejected?.quota, undefined);
  await send(other, 5);
  assert.equal((await usageOf(db, other.tracking.production)).accepted, 5, 'not used up there');
});

test('a crowd on one website leaves room for others, and is told as a gap', async (context) => {
  const kit = await start(context);
  const { app, db, site, ok, logs } = kit;
  await kit.visit(promo);
  const other = await kit.website(await kit.workspace());
  const ingest = app.get(AnalyticsIngest);
  const crowd = Promise.all(Array.from({ length: 80 }, () => ingest.accept(messageFrom(site))));
  const beside = Promise.all(Array.from({ length: 4 }, () => ingest.accept(messageFrom(other))));
  await Promise.all([crowd, beside]);
  const stored = (target) =>
    db.analyticsPageViews.countDocuments({ environmentId: target.tracking.production });
  assert.equal(await stored(site), 1 + 6);
  assert.equal(await stored(other), 4);
  assert.deepEqual(app.get(AnalyticsHealth).problems(), ['busy']);
  assert.ok(logs.some((line) => line.includes('analytics_busy')));
  // Noted beside the crowd, not in its way.
  const noted = async () => (await usageOf(db, site.tracking.production)).missedFrom;
  for (let waited = 0; !(await noted()) && waited < 50; waited += 1) {
    await new Promise((done) => setTimeout(done, 100));
  }
  const { gaps, availability } = await ok('GET', '/reports/traffic?days=7');
  assert.deepEqual(gaps, [{ from: date(), to: date() }]);
  assert.equal(availability.visits.state, 'partial');
  const health = await kit.send('/api/v1/health/analytics', { method: 'GET' });
  assert.deepEqual([health.status, health.body], [503, { ok: false, problems: ['busy'] }]);
});

test('what a few addresses lose may be missing visits, and changes no number', async (context) => {
  const kit = await start(context);
  const { app, db, site, ok } = kit;
  await kit.visit(promo);
  const campaignId = await kit.campaign();
  await kit.link(campaignId);
  const production = site.tracking.production;
  const ingest = app.get(AnalyticsIngest);
  const noted = async (field) => {
    for (let waited = 0; waited < 50; waited += 1) {
      const usage = await usageOf(db, production);
      if (usage?.[field]) {
        return usage;
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    return assert.fail(`${field} was never noted`);
  };
  const before = await ok('GET', '/reports/traffic?days=7');
  assert.deepEqual([before.gaps, before.possibleGaps], [[], []]);

  // One computer, also with all the addresses of its own network, sends far too many at once.
  await Promise.all(
    Array.from({ length: 300 }, (_, index) =>
      ingest.accept(messageFrom(site, { client: `2001:db8:1:2::${index}`, path: '/robot' })),
    ),
  );
  const doubted = await noted('doubtedFrom');
  assert.equal(doubted.missedFrom, undefined, 'it can’t make the numbers incomplete');
  assert.ok(doubted.expiresAt > new Date(Date.now() + 750 * day));
  const today = [{ from: date(), to: date() }];
  const traffic = await ok('GET', '/reports/traffic?days=7');
  assert.deepEqual([traffic.gaps, traffic.possibleGaps], [[], today]);
  assert.equal(traffic.availability.visits.state, before.availability.visits.state);
  assert.equal(traffic.availability.rate.state, before.availability.rate.state);
  const campaign = await kit.performance(campaignId, 'days=7');
  assert.deepEqual([campaign.gaps, campaign.possibleGaps], [[], today]);
  const panel = (await ok('GET', `/websites/${site.websiteId}/analytics`)).environments.find(
    ({ environment }) => environment === 'production',
  );
  assert.deepEqual([panel.missedDays, panel.doubtedDays], [[], today.map(({ from }) => from)]);

  // A crowd of many addresses is a gap, and then there is no doubt left to tell.
  await db.analyticsUsage.updateOne({ _id: doubted._id }, { $unset: { missedFrom: 1 } });
  const other = await kit.website({ orgId: kit.orgId, ownerId: kit.ownerId, owner: kit.owner });
  await Promise.all(Array.from({ length: 80 }, () => ingest.accept(messageFrom(other))));
  for (let waited = 0; waited < 50; waited += 1) {
    if ((await usageOf(db, other.tracking.production))?.missedFrom) {
      break;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  const both = await ok('GET', '/reports/traffic?days=7');
  assert.deepEqual([both.gaps, both.possibleGaps], [today, []]);
  const older = await kit.call('GET', '/reports/traffic?days=7', undefined, undefined, 1);
  assert.equal('possibleGaps' in older.body, false);
});

test('refusals for speed are told once they are many for what the website gets', async (context) => {
  const { app, db, workspace, website } = await startApiFixture(context);
  const site = await website(await workspace());
  const production = site.tracking.production;
  const ingest = app.get(AnalyticsIngest);
  const now = new Date();
  await site.track(message());
  const record = await usageOf(db, production);
  const client = randomUUID();
  const refuse = async (times, at = now) => {
    for (let index = 0; index < times; index += 1) {
      await ingest.accept(messageFrom(site, { client, now: at }));
    }
  };
  const set = (change) => db.analyticsUsage.updateOne({ _id: record._id }, { $set: change });
  // Its minute is used up, whenever the next one begins.
  await refuse(120);
  const fast = app.get(AnalyticsIngest);
  const { tooMany } = Object.getPrototypeOf(fast);
  fast.tooMany = async () => true;
  context.after(() => {
    fast.tooMany = tooMany;
  });
  await set({ accepted: 10, 'rejected.rate': 48 });
  await refuse(1);
  assert.equal((await usageOf(db, production)).doubtedFrom, undefined, '49 are few');
  await refuse(1);
  assert.ok((await usageOf(db, production)).doubtedFrom, '50 aren’t');
  // One that gets 9,000 events a day loses more than that before it matters.
  await db.analyticsUsage.updateOne(
    { _id: record._id },
    {
      $unset: { doubtedFrom: 1, doubtedTo: 1 },
      $set: { accepted: 9_000, 'rejected.rate': 400 },
    },
  );
  await refuse(40);
  assert.equal((await usageOf(db, production)).doubtedFrom, undefined);
  await refuse(10);
  const told = await usageOf(db, production);
  assert.equal(told.rejected.rate, 450);
  assert.ok(told.doubtedFrom);
  // It is carried on at most once a minute.
  await refuse(1, new Date(now.getTime() + 30_000));
  assert.deepEqual((await usageOf(db, production)).doubtedTo, told.doubtedTo);
  await refuse(1, new Date(now.getTime() + 61_000));
  assert.ok((await usageOf(db, production)).doubtedTo > told.doubtedTo);
  assert.equal(told.missedFrom, undefined);
});

test('the monitor tells trouble from a website at its limit, and forgets after 15 minutes', () => {
  const at = Date.UTC(2027, 0, 1);
  const after = (...counts) => {
    const health = new AnalyticsHealth();
    for (const [what, times] of counts) {
      for (let index = 0; index < times; index += 1) {
        health.count(what, at);
      }
    }
    return health;
  };
  assert.deepEqual(after().problems(at), []);
  assert.deepEqual(after(['received', 99], ['refused', 99]).problems(at), [], 'too few to say');
  assert.deepEqual(after(['received', 100], ['refused', 5]).problems(at), []);
  assert.deepEqual(after(['received', 100], ['refused', 6]).problems(at), ['refused']);
  assert.deepEqual(after(['failed', 2], ['leftOut', 19]).problems(at), []);
  const both = after(['failed', 3], ['leftOut', 20]);
  assert.deepEqual(both.problems(at + 14 * 60_000), ['busy', 'storage_failing']);
  assert.deepEqual(both.problems(at + 15 * 60_000), []);
});

test('reports say on which days visits are missing, for as long as visits are kept', async (context) => {
  // A database of its own: other files change when this deployment was counting, too.
  const database = `nithly_limits_${randomUUID().slice(0, 8)}`;
  const client = new MongoClient(process.env.MONGODB_URI);
  const kit = await start(context, { MONGODB_DATABASE: database });
  context.after(async () => {
    await client.db(database).dropDatabase();
    await client.close();
  });
  const { app, db, orgId, site, ok } = kit;
  const session = await kit.visit(promo);
  const { _id, ...visit } = await kit.visitOf(session);
  assert.ok(_id);
  const visitAt = (ms) =>
    db.analyticsSessions.insertOne({
      ...{ ...visit, _id: randomUUID(), sessionId: ref(), handle: ref() },
      ...{ startedAt: new Date(Date.now() - ms), lastSeenAt: new Date(Date.now() - ms) },
    });
  await visitAt(100 * day);
  await visitAt(60 * day);
  await db.websiteDomains.updateOne(
    { websiteId: site.websiteId },
    { $set: { verifiedAt: new Date(Date.now() - 200 * day) } },
  );
  await db.analyticsCounting.replaceOne(
    { _id: 'service' },
    { periods: [{ from: new Date(Date.now() - 200 * day), through: new Date() }] },
    { upsert: true },
  );
  const complete = { state: 'complete', from: null };
  const partial = { state: 'partial', from: null };
  const campaignId = await kit.campaign();
  await kit.link(campaignId, { tags: { ...promo } });
  const names = (await db.campaignNames.find({ campaignId }).toArray()).map(({ name }) => name);
  await db.analyticsSessions.updateMany({ orgId }, { $set: { 'utm.campaign': names[0] } });
  await ok('POST', `/campaigns/${campaignId}/expenses`, {
    ...{ amount: 50_000, currency: 'NGN', date: date(), description: 'Synthetic' },
    operationId: randomUUID(),
  });
  await kit.respond('ada@example.test', await kit.visit({ ...promo, campaign: names[0] }));
  const whole = await kit.performance(campaignId, 'days=7');
  assert.deepEqual([whole.availability.visits, whole.gaps], [complete, []]);
  assert.equal(whole.costs.perConversion, 50_000);
  assert.ok(whole.previous);

  // 60 days ago, longer than refusals are kept for, the limit was reached for an hour; the limit
  // was then raised, and nothing was missed after. The day's record outlives others.
  const ingest = app.get(AnalyticsIngest);
  const reach = async (ms) => {
    await db.websites.updateOne({ _id: site.websiteId }, { $set: { analyticsDailyEvents: 0 } });
    await ingest.accept(messageFrom(site, { now: new Date(Date.now() - ms) }));
    await db.websites.updateOne({ _id: site.websiteId }, { $unset: { analyticsDailyEvents: 1 } });
  };
  await reach(60 * day);
  const record = await db.analyticsUsage.findOne({
    environmentId: site.tracking.production,
    day: date(60 * day),
  });
  assert.ok(record.expiresAt > new Date(Date.now() + 690 * day), 'kept as long as visits can be');
  await ingest.accept(messageFrom(site, { now: new Date(Date.now() - 60 * day + 1_000) }));
  const traffic = (query) => ok('GET', `/reports/traffic?${query}`);
  const missed = [{ from: date(60 * day), to: date(60 * day) }];
  const around = `from=${date(65 * day)}&to=${date(55 * day)}`;
  const then = await traffic(around);
  assert.deepEqual([then.gaps, then.availability], [missed, { visits: partial, rate: partial }]);
  assert.deepEqual((await ok('GET', `/reports/attribution?${around}`)).gaps, missed);
  const quiet = `from=${date(50 * day)}&to=${date(40 * day)}`;
  const none = await traffic(quiet);
  assert.deepEqual([none.sessions, none.availability.visits, none.gaps], [0, complete, []]);
  const of = await kit.performance(campaignId, around);
  assert.deepEqual([of.availability.visits, of.previous, of.gaps], [partial, null, missed]);
  const unknown = of.series.filter(({ counted }) => !counted).map(({ start }) => start);
  assert.deepEqual(unknown, [], 'that day has a number, and the note says it may be too low');
  const older = await kit.call('GET', `/reports/attribution?${around}`, undefined, undefined, 1);
  assert.equal('gaps' in older.body, false);

  // Today: what was spent is known, and not what each result cost.
  await reach(0);
  const today = await kit.performance(campaignId, 'days=7');
  assert.equal(today.costs.spent, 50_000);
  assert.deepEqual([today.costs.perConversion, today.costs.perNewContact], [null, null]);
  assert.equal(today.previous, null);
  // A day without any visit while some were turned away isn't a nought.
  await reach(3 * day);
  const low = await kit.performance(campaignId, 'days=7');
  assert.deepEqual(
    low.series.filter(({ counted }) => !counted).map(({ start }) => start),
    [date(3 * day)],
  );
  const panel = await ok('GET', `/websites/${site.websiteId}/analytics`);
  const { missedDays, usage } = panel.environments.find(
    ({ environment }) => environment === 'production',
  );
  assert.deepEqual(missedDays, [date(3 * day), date()]);
  assert.equal(usage.resetsAt, `${date(-day)}T00:00:00.000Z`);

  // Another website of the workspace: its own report is whole, and the workspace's isn't.
  const sister = await kit.website({ orgId, ownerId: kit.ownerId, owner: kit.owner });
  await sister.track(message());
  const own = await traffic(`days=7&websiteId=${sister.websiteId}`);
  assert.deepEqual(own.gaps, []);
  assert.equal((await traffic('days=7')).gaps.length, 2);
  // Another workspace sees none of it.
  const stranger = await kit.website(await kit.workspace());
  await stranger.track(message());
  const theirs = await kit.send(`/api/v1/organizations/${stranger.orgId}/reports/traffic?days=7`, {
    ...{ method: 'GET', host: new URL(appOrigin).host },
    headers: { Cookie: stranger.owner, Accept: 'application/json;v=2' },
  });
  assert.deepEqual([theirs.status, theirs.body.sessions, theirs.body.gaps], [200, 1, []]);
});

test('while analytics is overrun, forms, withdrawals and deletions work as ever', async (context) => {
  const kit = await start(context);
  const { app, db, site } = kit;
  const key = deletionKey();
  const [leaving, forgotten] = [ref(), ref()];
  await site.track(message({ session: leaving }));
  await site.track(message({ session: forgotten, key }));
  await db.websites.updateOne({ _id: site.websiteId }, { $set: { analyticsDailyEvents: 0 } });
  const ingest = app.get(AnalyticsIngest);
  let running = true;
  const flood = Promise.all(
    Array.from({ length: 30 }, async () => {
      while (running) {
        await ingest.accept(messageFrom(site));
        await new Promise((done) => setImmediate(done));
      }
    }),
  );
  try {
    const sent = await Promise.all(Array.from({ length: 10 }, () => site.submit(kit.secret)));
    assert.ok(sent.every(({ status }) => status === 201));
    assert.equal((await kit.withdraw(leaving)).status, 204);
    assert.equal((await kit.forget(key)).status, 204);
    assert.equal((await kit.call('GET', '/reports/conversions?days=7')).body.total, 10);
  } finally {
    running = false;
    await flood;
  }
  assert.ok((await kit.visitOf(leaving)).withdrawnAt);
  assert.equal(await db.analyticsSessions.countDocuments({ sessionId: digest(forgotten) }), 0);
});
