import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { between, common, joined } from '../dist/common/time-spans.js';
import { CountingRecord } from '../dist/modules/analytics/counting-record.js';
import { minute, promo, start } from './consent-fixture.mjs';
import { ref } from './visits.mjs';

/** Reports tell days on which nobody counted visits from days without any. */
const hour = 60 * minute;
const day = 24 * hour;
const ago = (ms) => new Date(Date.now() - ms);
const date = (ms = 0) => ago(ms).toISOString().slice(0, 10);

/** A workspace whose visits began 20 days ago, and a server that says it was counting then. */
const startCounting = async (context) => {
  const kit = await start(context);
  const { db, orgId, site, visit, ok } = kit;
  const record = kit.app.get(CountingRecord);
  await visit(promo);
  const latest = await db.analyticsSessions.findOne({ orgId });
  const visitAt = (at, rest = {}) =>
    db.analyticsSessions.insertOne({
      ...latest,
      ...{ _id: randomUUID(), sessionId: ref(), startedAt: at, lastSeenAt: at, ...rest },
    });
  await visitAt(ago(20 * day));
  await db.websiteDomains.updateOne(
    { websiteId: site.websiteId },
    { $set: { verifiedAt: ago(30 * day) } },
  );
  const counted = (...periods) =>
    db.analyticsCounting.replaceOne(
      { _id: 'service' },
      { periods: periods.map(([from, through]) => ({ from: ago(from), through: ago(through) })) },
      { upsert: true },
    );
  await counted([30 * day, 0]);
  const traffic = (query = 'days=30') => ok('GET', `/reports/traffic?${query}`);
  const campaignId = await kit.campaign();
  await kit.link(campaignId, { tags: { ...promo } });
  const names = (await db.campaignNames.find({ campaignId }).toArray()).map(({ name }) => name);
  await db.analyticsSessions.updateMany({ orgId }, { $set: { 'utm.campaign': names[0] } });
  const performance = (query) => kit.performance(campaignId, query);
  return { ...kit, record, counted, traffic, performance, visitAt, campaignId };
};

test('spans of time join, and leave what lies between them and what they share', () => {
  const span = (from, to) => ({ from: new Date(from), to: new Date(to) });
  assert.deepEqual(joined([span(5, 6), span(1, 3), span(2, 4), span(9, 9)]), [
    span(1, 4),
    span(5, 6),
  ]);
  assert.deepEqual(between([span(2, 3), span(5, 20)], span(0, 10)), [span(0, 2), span(3, 5)]);
  assert.deepEqual(between([], span(0, 10)), [span(0, 10)]);
  assert.deepEqual(common([[span(0, 5), span(7, 9)], [span(4, 8)]]), [span(4, 5), span(7, 8)]);
  assert.deepEqual(common([]), []);
});

test('servers that count visits say so, and a silence between them stays', async (context) => {
  const { db, record } = await startCounting(context);
  const periods = async () => (await db.analyticsCounting.findOne({})).periods;
  await db.analyticsCounting.deleteMany({});
  const at = (ms) => new Date(Date.UTC(2026, 11, 20) + ms);
  // Two servers, in any order, and a deployment of ten minutes.
  for (const ms of [0, 5 * minute, 3 * minute, 15 * minute]) {
    await record.note(at(ms));
  }
  assert.deepEqual(await periods(), [{ from: at(0), through: at(15 * minute) }]);
  await record.note(at(3 * hour));
  await record.note(at(3 * hour + 5 * minute));
  assert.deepEqual(await periods(), [
    { from: at(0), through: at(15 * minute) },
    { from: at(3 * hour), through: at(3 * hour + 5 * minute) },
  ]);
});

test('a time when visits weren’t counted is told, and isn’t nought', async (context) => {
  const kit = await startCounting(context);
  const { counted, traffic, performance } = kit;
  const complete = { state: 'complete', from: null };
  const quiet = await traffic('days=7');
  assert.deepEqual(quiet.gaps, []);
  assert.deepEqual(quiet.availability.visits, complete, 'nobody came, and somebody counted');

  // Switched off, rolled back or down: from ten days ago to four days ago.
  await counted([30 * day, 10 * day], [4 * day, 0]);
  const gaps = [{ from: date(10 * day), to: date(4 * day) }];
  const broken = await traffic('days=15');
  assert.deepEqual(broken.gaps, gaps);
  assert.deepEqual(broken.availability.visits, { state: 'partial', from: null });
  assert.deepEqual(
    broken.availability.rate,
    { state: 'partial', from: null },
    'of some visits only',
  );
  const of = await performance('days=15');
  assert.deepEqual(of.gaps, gaps);
  assert.deepEqual(of.availability.conversions, { state: 'partial', from: null });
  const uncounted = of.series.filter(({ counted: known }) => !known).map(({ start }) => start);
  assert.deepEqual(
    uncounted,
    [9, 8, 7, 6, 5].map((days) => date(days * day)),
  );
  assert.equal(of.previous, null, 'nothing fair to compare');

  // A period wholly in the gap has no number at all: of visits, rates or credited responses.
  const inside = `from=${date(8 * day)}&to=${date(6 * day)}`;
  const unknown = { state: 'unavailable', from: null };
  const none = await traffic(inside);
  assert.deepEqual([none.sessions, none.availability.visits], [0, unknown]);
  assert.deepEqual(none.availability.rate, unknown);
  assert.deepEqual((await performance(inside)).availability.conversions, unknown);
  // Less than an hour isn't worth telling.
  await counted([30 * day, 2 * day], [2 * day - 50 * minute, 0]);
  assert.deepEqual((await traffic()).gaps, []);
  // Off now, since three days ago.
  await counted([30 * day, 3 * day]);
  assert.deepEqual((await traffic('days=2')).availability.visits, unknown);
  const older = await kit.call('GET', '/reports/traffic?days=30', undefined, undefined, 1);
  assert.equal('gaps' in older.body, false);
});

test('a website that was archived, switched off or without its domain wasn’t counted either', async (context) => {
  const kit = await startCounting(context);
  const { db, site, traffic, ok, owner } = kit;
  const websites = { websiteId: site.websiteId };
  const only = `days=30&websiteId=${site.websiteId}`;
  const saved = (enabled) =>
    ok('PUT', `/websites/${site.websiteId}/analytics`, { enabled, arrivalContext: false });
  assert.ok(owner);
  await saved(false);
  await saved(false);
  const { visitAnalytics } = await db.websites.findOne({ _id: site.websiteId });
  assert.ok(Date.now() - visitAnalytics.since.getTime() < minute);
  const sinceWas = (days) =>
    db.websites.updateOne(
      { _id: site.websiteId },
      { $set: { 'visitAnalytics.since': ago(days * day) } },
    );
  await sinceWas(9);
  assert.deepEqual((await traffic(only)).gaps, [{ from: date(9 * day), to: date() }]);
  await saved(true);
  const { visitPauses } = await db.websites.findOne({ _id: site.websiteId });
  assert.equal(visitPauses.length, 1);
  await db.websites.updateOne(
    { _id: site.websiteId },
    { $set: { 'visitPauses.0.to': ago(7 * day) } },
  );
  const off = { from: date(9 * day), to: date(7 * day) };
  assert.deepEqual((await traffic(only)).gaps, [off]);

  await ok('POST', `/websites/${site.websiteId}/archive`, {});
  await db.websites.updateOne({ _id: site.websiteId }, { $set: { archivedAt: ago(5 * day) } });
  const archived = { from: date(5 * day), to: date() };
  assert.deepEqual((await traffic(only)).gaps, [off, archived]);
  await ok('POST', `/websites/${site.websiteId}/restore`, {});
  await db.websites.updateOne(
    { _id: site.websiteId },
    { $set: { 'visitPauses.1.to': ago(4 * day) } },
  );
  const both = [off, { from: date(5 * day), to: date(4 * day) }];
  assert.deepEqual((await traffic(only)).gaps, both);

  // It was given up, and verified again two days later.
  const domain = await db.websiteDomains.findOne(websites);
  await db.websiteDomains.updateOne({ _id: domain._id }, { $set: { verifiedAt: ago(2 * day) } });
  await db.websiteDomains.insertOne({
    ...domain,
    ...{
      _id: randomUUID(),
      status: 'released',
      verifiedAt: ago(40 * day),
      releasedAt: ago(3 * day),
    },
  });
  const gaps = [...both, { from: date(3 * day), to: date(2 * day) }];
  assert.deepEqual((await traffic(only)).gaps, gaps);
  // The whole workspace wasn't counted only when none of its websites was.
  assert.deepEqual((await traffic()).gaps, gaps);
  const other = await kit.website(kit);
  await db.websiteDomains.updateOne(
    { websiteId: other.websiteId },
    { $set: { verifiedAt: ago(6 * day) } },
  );
  assert.deepEqual((await traffic()).gaps, [off]);
});

test('visits from before the method changed are told apart, and never compared', async (context) => {
  const kit = await startCounting(context);
  const { db, orgId, traffic, performance, counted } = kit;
  const first = await db.analyticsSessions.findOne({ orgId }, { sort: { startedAt: 1 } });
  const { handle, beganAt, ...former } = first;
  assert.ok(handle && beganAt);
  await db.analyticsSessions.replaceOne({ _id: first._id }, former);
  await counted([10 * day, 0]);
  const latest = await db.analyticsSessions.findOne({ orgId, handle: { $exists: true } });
  await db.analyticsSessions.updateOne(
    { _id: latest._id },
    { $set: { startedAt: ago(9 * day), lastSeenAt: ago(9 * day) } },
  );
  for (const report of [await traffic('days=25'), await performance('days=25')]) {
    assert.equal(report.sharedVisitsFrom, date(9 * day));
    // Ten days of silence before anyone noted when visits were counted may mean anything.
    assert.deepEqual(report.gaps, [{ from: date(20 * day), to: date(10 * day) }]);
  }
  assert.equal((await traffic('days=5')).sharedVisitsFrom, null);
  // The week of the change against the one before: two methods, so no comparison.
  assert.equal((await performance('days=15')).previous, null);
});
