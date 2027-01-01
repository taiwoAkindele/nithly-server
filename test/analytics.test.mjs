import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { trackerAsset } from '../dist/modules/analytics/tracker.js';
import { channelOf, normaliseReferrer, normaliseTag } from '../dist/modules/analytics/normalise.js';
import { normalisePath } from '../dist/modules/analytics/path-rules.js';
import { publicOrigin, startApiFixture } from './api-fixture.mjs';
import { deletionKey, digest, formReference, message as batch, ref } from './visits.mjs';

const usageOf = (db, trackingId) =>
  db.analyticsUsage.findOne({ environmentId: trackingId }, { sort: { day: -1 } });

test('paths, tags and referrers keep nothing that could identify someone', () => {
  assert.equal(normalisePath('/Pricing/?ref=ada@example.test#top'), '/Pricing');
  assert.equal(
    normalisePath('/users/ada%40example.test/orders/1234567/invoice'),
    '/users/:id/orders/:id/invoice',
  );
  assert.equal(normalisePath('/call/+234-801-234-5678'), '/call/:id');
  assert.equal(normalisePath('/t/3f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'), '/t/:id');
  const article = '/blog/how-to-grow-a-small-business-in-lagos';
  assert.equal(normalisePath(article), article, 'a long name made of words isn’t a code');
  assert.equal(normalisePath('/blog/growing'), '/blog/growing');
  assert.equal(normalisePath('https://example.test/'), null);
  assert.equal(normalisePath('/'), '/');
  assert.ok(normalisePath(`/${'a/'.repeat(150)}`).length <= 200);

  assert.equal(normaliseTag('  December_Promo  '), 'december_promo');
  assert.equal(normaliseTag('ada@example.test'), undefined);
  assert.equal(normaliseTag('+2348012345678'), undefined);
  assert.equal(normaliseTag('a1b2c3d4e5f6a7b8c9d0'), undefined);
  assert.equal(normaliseTag('Black Friday <b>!</b>'), 'black friday bb');
  assert.equal(normaliseTag('x'.repeat(150)).length, 100);

  assert.equal(normaliseReferrer('www.Google.com'), 'google.com');
  assert.equal(normaliseReferrer('shop.example.test', ['shop.example.test']), undefined);
  assert.equal(normaliseReferrer('not a host'), undefined);

  assert.equal(channelOf({ utm: { medium: 'cpc' } }), 'paid');
  assert.equal(channelOf({ utm: { medium: 'email' } }), 'email');
  assert.equal(channelOf({ utm: { source: 'whatsapp' } }), 'campaign');
  assert.equal(channelOf({ referrer: 'google.com.ng' }), 'search');
  assert.equal(channelOf({ referrer: 'l.instagram.com' }), 'social');
  assert.equal(channelOf({ referrer: 'blog.example.test' }), 'referral');
  assert.equal(channelOf({}), 'direct');
});

test('campaign names people choose are kept, in any language, and codes and numbers are not', () => {
  for (const [raw, kept] of [
    ['december-sale-2026-lagos', 'december-sale-2026-lagos'],
    ['Back_to_School_2026_Lagos', 'back_to_school_2026_lagos'],
    ['BlackFriday2026Lagos', 'blackfriday2026lagos'],
    ['sale-20261224-lagos-shops', 'sale-20261224-lagos-shops'],
    ['sale-24-12-2026-lagos-shops', 'sale-24-12-2026-lagos-shops'],
    ['school-fees-2026-2027-lagos', 'school-fees-2026-2027-lagos'],
    ['q4-fy26-lagos-b2b-leads', 'q4-fy26-lagos-b2b-leads'],
    ['nysc-cds-batch-b-2026-camp', 'nysc-cds-batch-b-2026-camp'],
    ['tech4good-hackathon-2026', 'tech4good-hackathon-2026'],
    ['iPhone15ProMax-giveaway-NG', 'iphone15promax-giveaway-ng'],
    ['Ọjà Ọdún', 'ọjà ọdún'],
    ['Été 2026', 'été 2026'],
    ['عرض رمضان ٢٠٢٦', 'عرض رمضان ٢٠٢٦'],
    ['የገና ቅናሽ', 'የገና ቅናሽ'],
  ]) {
    assert.equal(normaliseTag(raw), kept, raw);
    assert.equal(normaliseTag(kept), kept, `${kept} changes when cleaned again`);
  }
  // One name, however its accents were typed.
  assert.equal(
    normaliseTag('Ọjà Ọdún'.normalize('NFD')),
    normaliseTag('Ọjà Ọdún'.normalize('NFC')),
  );
  // Cut at 100 whole characters.
  assert.equal(Array.from(normaliseTag('𞤀'.repeat(150))).length, 100);

  for (const raw of [
    'ada＠example.test',
    'ada%40example.test',
    '+٢٣٤٨٠١٢٣٤٥٦٧٨',
    'ada-08031234567-lagos-lead',
    'ada-0803-123-4567-lagos',
    'ada_234_803_123_4567_lead',
    'd9428888-122b-11e1-b85c-61cd3cbb3210',
    'sale-d9428888-122b-11e1-b85c-61cd3cbb3210',
    '23851234567890123',
    '\u200b\u202e',
  ]) {
    assert.equal(normaliseTag(raw), undefined, raw);
  }
  // Random codes: none of these kinds, and few of the kind that can look like words by chance.
  const kept = (make) =>
    Array.from({ length: 5_000 }, make).filter((code) => normaliseTag(code)).length / 5_000;
  assert.equal(
    kept(() => randomUUID()),
    0,
  );
  assert.equal(
    kept(() => randomBytes(16).toString('hex')),
    0,
  );
  assert.ok(kept(() => randomBytes(16).toString('base64url')) < 0.06);
  assert.ok(kept(() => randomBytes(32).toString('base64url')) < 0.01);
});

test('the tracking script is small, and reads no forms', async (context) => {
  const { body } = trackerAsset(publicOrigin);
  const size = gzipSync(body).length;
  assert.ok(size <= 10_240, `the script is ${size} bytes gzip; the budget is 10 kB`);
  for (const forbidden of [
    'eval(',
    'document.cookie',
    'new Function',
    'FormData',
    "querySelector('form",
    'innerHTML',
    'textContent',
  ]) {
    assert.ok(!body.includes(forbidden), `the script contains ${forbidden}`);
  }
  assert.ok(body.includes('globalPrivacyControl'));

  const { send } = await startApiFixture(context);
  const served = await send('/assets/analytics/v1.js', { method: 'GET' });
  assert.equal(served.status, 200);
  assert.match(served.headers['content-type'], /javascript/);
  assert.equal(served.headers['cross-origin-resource-policy'], 'cross-origin');
  assert.ok(!served.headers['set-cookie']);
});

test('with analytics switched off, ingest isn’t served, and the script collects nothing', async (context) => {
  const { send, workspace, website } = await startApiFixture(context, { VISIT_ANALYTICS: 'off' });
  const target = await website(await workspace());
  const script = await send('/assets/analytics/v1.js', { method: 'GET' });
  assert.equal(script.status, 200, 'it still withdraws and deletes');
  assert.equal(script.body, trackerAsset(publicOrigin, false).body);
  assert.equal(script.headers['cache-control'], 'public, max-age=300');
  assert.equal((await target.track(batch())).status, 404);
  assert.equal((await target.track({ v: 2, sessions: [ref()] }, { kind: 'withdraw' })).status, 204);
  assert.equal(
    (await target.track({ v: 2, keys: [deletionKey()] }, { kind: 'forget' })).status,
    204,
  );
});

test('ingest takes consented events from verified sites only, and counts each event once', async (context) => {
  const { db, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const visit = batch({
    events: 2,
    start: {
      landingPath: '/pricing?utm_source=x',
      referrer: 'www.google.com',
      utm: { source: 'Facebook', medium: 'CPC', campaign: 'December_Promo' },
      device: 'mobile',
    },
  });

  const accepted = await target.track(visit);
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers['cache-control'], 'no-store');
  const session = await db.analyticsSessions.findOne({ sessionId: digest(visit.session) });
  assert.equal(session.orgId, target.orgId);
  assert.equal(session.environment, 'production');
  assert.equal(session.landingPath, '/pricing');
  assert.equal(session.channel, 'paid');
  assert.deepEqual(session.utm, { source: 'facebook', medium: 'cpc', campaign: 'december_promo' });
  assert.equal(session.referrerHost, 'google.com');
  assert.equal(session.device, 'mobile');
  assert.equal(session.pageViews, 2);
  assert.ok(session.expiresAt > new Date(Date.now() + 390 * 86_400_000));
  assert.equal(await db.analyticsPageViews.countDocuments({ sessionId: digest(visit.session) }), 2);

  // The same batch again (a resend), and two at once: nothing is counted twice.
  await Promise.all([target.track(visit), target.track(visit)]);
  assert.equal(await db.analyticsPageViews.countDocuments({ sessionId: digest(visit.session) }), 2);
  assert.equal(
    (await db.analyticsSessions.findOne({ sessionId: digest(visit.session) })).pageViews,
    2,
  );
  assert.equal((await usageOf(db, target.tracking.production)).accepted, 2);

  // A later batch of the same visit adds to it.
  await target.track({ ...batch({ visitor: visit.visitor, session: visit.session }) });
  assert.equal(
    (await db.analyticsSessions.findOne({ sessionId: digest(visit.session) })).pageViews,
    3,
  );

  const refused = async (options, reason) => {
    const other = batch();
    const response = await target.track(other, options);
    assert.equal(response.status, 204, reason);
    assert.equal(
      await db.analyticsPageViews.countDocuments({ sessionId: digest(other.session) }),
      0,
      reason,
    );
  };
  await refused({ origin: 'https://elsewhere.example.test' }, 'another site');
  await refused({ origin: '' }, 'no origin');
  await refused({ origin: 'http://localhost:3000' }, 'a local address in production');
  await refused({ agent: 'Googlebot/2.1 (+http://www.google.com/bot.html)' }, 'a crawler');
  await refused({ agent: '' }, 'no user agent');
  const usage = await usageOf(db, target.tracking.production);
  assert.equal(usage.rejected.origin, 3);
  assert.equal(usage.rejected.bot, 2);

  for (const body of [
    'not json',
    JSON.stringify({ v: 2 }),
    JSON.stringify({ ...batch(), start: undefined }),
    JSON.stringify(batch({ sent: -1 })),
    JSON.stringify(batch({ events: 21 })),
  ]) {
    assert.equal((await target.track(body)).status, 204);
  }
  assert.equal((await usageOf(db, target.tracking.production)).rejected.invalid, 5);

  // Test tracking is retired: its ID, still on some sites, collects nothing.
  for (const from of ['http://localhost:5173', undefined]) {
    const local = batch();
    await target.track(local, { environment: 'development', ...(from && { origin: from }) });
    assert.equal(
      await db.analyticsSessions.countDocuments({ sessionId: digest(local.session) }),
      0,
    );
  }

  // An unknown tracking ID, or an archived website, stores nothing.
  await db.websites.updateOne({ _id: target.websiteId }, { $set: { status: 'archived' } });
  const archived = batch();
  await target.track(archived);
  assert.equal(
    await db.analyticsSessions.countDocuments({ sessionId: digest(archived.session) }),
    0,
  );
});

test('nothing personal reaches storage: canaries in paths, tags and referrers', async (context) => {
  const { db, client, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const canaries = ['ada.canary@example.test', '+2348012345678', '08012345678'];
  const visit = batch({
    start: {
      landingPath: `/welcome/${encodeURIComponent(canaries[0])}?email=${canaries[0]}#${canaries[1]}`,
      referrer: canaries[0],
      utm: { source: canaries[0], medium: canaries[1], campaign: canaries[2], content: 'fine' },
    },
    path: `/u/${canaries[2]}/profile`,
  });
  await target.track(visit);
  const stored = JSON.stringify([
    await db.analyticsSessions.find({ orgId: target.orgId }).toArray(),
    await db.analyticsPageViews.find({ orgId: target.orgId }).toArray(),
    await db.analyticsUsage.find({ orgId: target.orgId }).toArray(),
    await db.rateLimits.find({}).toArray(),
  ]);
  assert.ok(stored.includes('/welcome/:id'), 'the visit was stored');
  const secrets = [visit.visitor, visit.session, visit.deletionKey];
  for (const value of [...canaries, client, 'Synthetic Test Browser', ...secrets]) {
    assert.ok(!stored.includes(value), `analytics stored ${value}`);
  }
});

test('the daily quota is configurable per workspace, and never touches form intake', async (context) => {
  const { db, workspace, website } = await startApiFixture(context, {
    ANALYTICS_DAILY_EVENTS: '100',
  });
  const target = await website(await workspace());
  for (let index = 0; index < 5; index += 1) {
    await target.track(batch({ events: 20 }));
  }
  const over = batch({ events: 1 });
  await target.track(over);
  assert.equal(await db.analyticsPageViews.countDocuments({ sessionId: digest(over.session) }), 0);
  const usage = await usageOf(db, target.tracking.production);
  assert.equal(usage.accepted, 100);
  assert.equal(usage.rejected.quota, 1);

  // The workspace's own allowance replaces the default.
  await db.organizations.updateOne({ _id: target.orgId }, { $set: { analyticsDailyEvents: 150 } });
  await target.track(over);
  assert.equal(await db.analyticsPageViews.countDocuments({ sessionId: digest(over.session) }), 1);

  // Over the quota or not, form responses are accepted as ever.
  const key = (await target.create('production')).body;
  const response = await target.submit(key.secret);
  assert.equal(response.status, 201);
  assert.equal(await db.conversions.countDocuments({ submissionId: response.body.id }), 1);
});

test('a deletion key removes only its visitor’s visits, in its environment, once, and never a response', async (context) => {
  const { db, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const key = (await target.create('production')).body;
  const visitor = ref();
  const kept = ref();
  const [visitorKey, keptKey, developmentKey] = [deletionKey(), deletionKey(), deletionKey()];
  const [visitorId, keptId] = [digest(visitor), digest(kept)];
  const converted = batch({ visitor, key: visitorKey, start: { landingPath: '/' } });
  await target.track(converted);
  const submitted = await target.submit(key.secret, {
    body: {
      answers: { [target.emailKey]: 'forget@example.test' },
      attribution: { session: formReference(converted.session) },
    },
  });
  assert.equal(submitted.status, 201);
  const snapshot = (await db.conversions.findOne({ submissionId: submitted.body.id })).attribution;
  assert.equal(snapshot.converting.basis, 'session');
  const report = `/api/v1/organizations/${target.orgId}/reports/attribution?days=7`;
  const before = (await target.dashboard(report)).body;
  assert.equal(before.trackedConversions, 1);
  await target.track(batch({ visitor, key: visitorKey }));
  await target.track(batch({ visitor: kept, key: keptKey }));
  // What test tracking collected before it was retired: another environment of the same website.
  const retired = { environment: 'development', environmentId: target.tracking.development };
  for (const name of ['analyticsSessions', 'analyticsPageViews']) {
    const copy = await db[name].findOne({ visitorId, sessionId: digest(converted.session) });
    await db[name].insertOne({ ...copy, ...retired, _id: randomUUID() });
  }
  const visitorsKey = await db.analyticsDeletionKeys.findOne({ visitorId });
  await db.analyticsDeletionKeys.insertOne({
    ...visitorsKey,
    ...retired,
    _id: digest(developmentKey),
  });

  // Only the key's digest is kept, scoped to the visitor and environment, expiring with the
  // visitor's latest visit.
  const stored = await db.analyticsDeletionKeys.find({ visitorId }).toArray();
  assert.equal(stored.length, 2);
  assert.ok(!JSON.stringify(stored).includes(visitorKey), 'the key itself is never stored');
  const production = stored.find(({ environment }) => environment === 'production');
  assert.equal(production._id, digest(visitorKey));
  const [latest] = await db.analyticsSessions
    .find({ visitorId, environment: 'production' })
    .sort({ expiresAt: -1 })
    .limit(1)
    .toArray();
  assert.equal(production.expiresAt.getTime(), latest.expiresAt.getTime());

  // A key is not a visitor reference: ingest won't take one as an identity.
  await target.track(batch({ visitor: visitorKey }));
  assert.equal(await db.analyticsSessions.countDocuments({ visitorId: digest(visitorKey) }), 0);

  // A guessed key, the visitor reference itself, another site, or another environment's key
  // deletes nothing.
  const forget = (keys, options) => target.track({ v: 2, keys }, { kind: 'forget', ...options });
  const own = `https://${target.hostname}`;
  const guessed = await forget([deletionKey()]);
  assert.deepEqual([guessed.status, guessed.headers['access-control-allow-origin']], [204, own]);
  assert.equal((await target.track({ v: 2, visitor }, { kind: 'forget' })).status, 400);
  const elsewhere = await forget([visitorKey], { origin: 'https://elsewhere.example.test' });
  assert.equal(elsewhere.headers['access-control-allow-origin'], undefined, 'it learns nothing');
  await forget([developmentKey]);
  assert.equal(await db.analyticsSessions.countDocuments({ visitorId }), 3);

  const forgotten = await forget([visitorKey]);
  assert.equal(forgotten.status, 204);
  const count = (collection, filter) => db[collection].countDocuments(filter);
  assert.equal(await count('analyticsSessions', { visitorId, environment: 'production' }), 0);
  assert.equal(await count('analyticsPageViews', { visitorId, environment: 'production' }), 0);
  assert.equal(await count('analyticsDeletionKeys', { visitorId, environment: 'production' }), 0);
  assert.equal(await count('analyticsSessions', { visitorId, environment: 'development' }), 1);
  assert.equal(await count('analyticsDeletionKeys', { visitorId, environment: 'development' }), 1);
  assert.equal(await count('analyticsSessions', { visitorId: keptId }), 1);
  assert.equal(await count('analyticsDeletionKeys', { visitorId: keptId }), 1);

  // Used once: it deletes nothing more. What arrives late for the visitor is refused.
  await target.track(batch({ visitor, key: visitorKey }));
  assert.equal((await forget([visitorKey])).status, 204);
  assert.equal(await count('analyticsSessions', { visitorId, environment: 'production' }), 0);
  assert.equal(await count('analyticsSessions', { visitorId: keptId }), 1);

  // The response, its conversion, its attribution snapshot and the report's counts stay.
  assert.equal(await db.submissions.countDocuments({ _id: submitted.body.id }), 1);
  assert.deepEqual(
    (await db.conversions.findOne({ submissionId: submitted.body.id })).attribution,
    snapshot,
  );
  assert.deepEqual((await target.dashboard(report)).body, before);
});

test('the website’s Analytics panel shows tracking IDs, status, use and recent events without identifiers', async (context) => {
  const { db, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const before = await target.dashboard(`${target.websitePath}/analytics`, {
    cookie: target.member,
  });
  assert.equal(before.status, 200);
  assert.equal(before.body.enabled, true);
  assert.equal(before.body.arrivalContext, false, 'retired');
  assert.deepEqual(before.body.problems, []);
  assert.equal(before.body.scriptUrl, `${publicOrigin}/assets/analytics/v1.js`);
  const production = before.body.environments.find(
    ({ environment }) => environment === 'production',
  );
  assert.equal(production.trackingId, target.tracking.production);
  assert.equal(production.installed, false);
  assert.equal(production.usage.limit, 10_000);

  const visit = batch({ start: { landingPath: '/', referrer: 'l.instagram.com' } });
  await target.track(visit);
  await target.track(batch(), { origin: 'https://elsewhere.example.test' });
  const after = await target.dashboard(`${target.websitePath}/analytics`);
  const live = after.body.environments.find(({ environment }) => environment === 'production');
  assert.equal(live.installed, true);
  assert.equal(live.usage.accepted, 1);
  assert.equal(live.usage.rejected.origin, 1);
  assert.deepEqual(
    live.recent.map(({ kind, path, channel }) => [kind, path, channel]),
    [['page', '/pricing', 'social']],
  );
  const text = JSON.stringify(after.body);
  for (const reference of [visit.visitor, visit.session]) {
    assert.ok(!text.includes(reference) && !text.includes(digest(reference)));
  }
  assert.equal(
    (await target.dashboard(`${target.websitePath}/analytics`, { cookie: target.outsider })).status,
    404,
  );
  assert.ok(await db.analyticsUsage.countDocuments({ orgId: target.orgId }));
});

test('the Analytics panel says exactly why analytics, or part of it, isn’t working', async (context) => {
  const problems = async (environment, options) => {
    const { workspace, website } = await startApiFixture(context, environment);
    const target = await website(await workspace(), options);
    const panel = await target.dashboard(`${target.websitePath}/analytics`);
    assert.equal(panel.status, 200);
    return panel.body;
  };
  // Switched on for the deployment, a website is on by default.
  const ready = await problems({});
  assert.equal(ready.enabled, true);
  assert.deepEqual(ready.problems, []);

  // A setting that an earlier release had is ignored, not refused.
  const off = await problems({ VISIT_ANALYTICS: 'off', ANALYTICS_ARRIVAL_CONTEXT: 'on' });
  assert.equal(off.enabled, false);
  assert.equal(off.scriptUrl, null);
  assert.deepEqual(off.problems, ['switched_off']);

  const noHost = await problems({ PUBLIC_ORIGIN: undefined });
  assert.equal(noHost.enabled, false);
  assert.deepEqual(noHost.problems, ['no_public_host']);

  assert.deepEqual((await problems({}, { verified: false })).problems, ['no_verified_domain']);
});

test('owners switch a website’s analytics; ingest and attribution follow', async (context) => {
  const { db, send, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const settings = (body, cookie) =>
    target.dashboard(`${target.websitePath}/analytics`, { method: 'PUT', body, cookie });

  assert.equal(
    (await settings({ enabled: false, arrivalContext: true }, target.member)).status,
    403,
  );
  const off = await settings({ enabled: false, arrivalContext: true });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body.settings, { enabled: false, arrivalContext: true });
  assert.equal(off.body.enabled, false);
  assert.ok(off.body.problems.includes('website_analytics_off'));
  const ignored = batch();
  await target.track(ignored);
  assert.equal(
    await db.analyticsPageViews.countDocuments({ sessionId: digest(ignored.session) }),
    0,
  );
  assert.equal((await usageOf(db, target.tracking.production)).rejected.disabled, 1);

  // Analytics back on: a consented visit links, and how someone arrived without one never does,
  // whatever an earlier dashboard still sends.
  const again = await settings({ enabled: true, arrivalContext: true });
  assert.equal(again.body.arrivalContext, false);
  assert.deepEqual(again.body.problems, []);
  const visit = batch({ start: { landingPath: '/', referrer: 'www.bing.com' } });
  await target.track(visit);
  const key = (await target.create('production')).body;
  const answers = { [target.emailKey]: 'api@example.test' };
  const withContext = await target.submit(key.secret, {
    body: { answers, attribution: { context: { utm: { source: 'newsletter' } } } },
  });
  assert.deepEqual(
    (await db.conversions.findOne({ submissionId: withContext.body.id })).attribution,
    { first: null, converting: null },
  );
  const withSession = await target.submit(key.secret, {
    body: { answers, attribution: { session: formReference(visit.session) } },
  });
  const linked = (await db.conversions.findOne({ submissionId: withSession.body.id })).attribution;
  assert.equal(linked.converting.channel, 'search');
  // The hosted page seals no context either.
  const page = await send(`/f/${target.publicId}?utm_source=whatsapp`, { method: 'GET' });
  const token = /name="_token" value="([^"]+)"/.exec(page.body)?.[1];
  const claims = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
  assert.equal(claims.c, undefined);

  const audit = await db.auditEvents
    .find({ orgId: target.orgId, action: 'website.analytics_changed' })
    .toArray();
  assert.deepEqual(
    audit.map(({ details }) => details),
    [
      { enabled: false, arrivalContext: true },
      { enabled: true, arrivalContext: true },
    ],
  );
  await db.websites.updateOne({ _id: target.websiteId }, { $set: { status: 'archived' } });
  assert.equal((await settings({ enabled: true, arrivalContext: true })).status, 409);
});

test('the deployment switches win over a website’s own', async (context) => {
  const { workspace, website } = await startApiFixture(context, {
    VISIT_ANALYTICS: 'off',
  });
  const target = await website(await workspace());
  const panel = (await target.dashboard(`${target.websitePath}/analytics`)).body;
  assert.deepEqual(panel.settings, { enabled: true, arrivalContext: true });
  assert.equal(panel.enabled, false);
});

test('each workspace’s analytics retention sets the expiry of what it receives', async (context) => {
  const { db, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const saved = await target.dashboard(
    `/api/v1/organizations/${target.orgId}/privacy/analytics-retention`,
    {
      method: 'PUT',
      body: { pageViewDays: 7, sessionDays: 60, revision: 1 },
    },
  );
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const visit = batch();
  const before = Date.now();
  await target.track(visit);
  const day = 86_400_000;
  const view = await db.analyticsPageViews.findOne({ sessionId: digest(visit.session) });
  const session = await db.analyticsSessions.findOne({ sessionId: digest(visit.session) });
  const near = (date, days) => Math.abs(date.getTime() - (before + days * day)) < 60_000;
  assert.ok(near(view.expiresAt, 7), 'page views expire after the workspace’s 7 days');
  assert.ok(near(session.expiresAt, 60), 'visits expire after the workspace’s 60 days');
});

test('the script takes consent as a word or as a consent tool’s categories', () => {
  const { body } = trackerAsset(publicOrigin);
  assert.match(body, /typeof value==='object'\?value\.analytics:value/);
  assert.match(body, /choice==='granted'\|\|choice===true/);
  assert.match(body, /choice==='denied'\|\|choice===false/);
});
