import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { appOrigin } from './api-fixture.mjs';
import { none, promo, start } from './consent-fixture.mjs';
import { deletionKey, formReference, message, ref } from './visits.mjs';

/**
 * Visits that a browser kept while it had no connection, as they reach the server: hours later,
 * more than once, and after another visit of the same browser. Synthetic data only.
 */
const minute = 60_000;
const hour = 60 * minute;
const arrived = { landingPath: '/first', utm: promo };
const page = (n, t, path) => ({ id: ref(), kind: 'page', path, n, t });
/** As the script sends whatever doesn't register a visit. */
const withoutKey = (about) => ({ ...message(about), deletionKey: undefined });
const near = (date, ago) =>
  assert.ok(Math.abs(Date.now() - ago - date.getTime()) < minute, date.toISOString());

test('a visit that arrives 19 hours late counts once, at its own time, with its campaign', async (context) => {
  const { db, orgId, site, visitOf } = await start(context);
  const [visitor, session, key] = [ref(), ref(), deletionKey()];
  const sent = 19 * hour;
  const registration = message({
    ...{ visitor, session, key, start: arrived, sent },
    events: [page(1, 0, '/first')],
  });
  const later = withoutKey({
    ...{ visitor, session, start: arrived, sent },
    events: [page(2, minute, '/second')],
  });
  // Each arrived before, and the browser never heard: it sends them again.
  for (const batch of [registration, registration, later, later]) {
    assert.equal((await site.track(JSON.stringify(batch))).status, 204);
  }
  const visit = await visitOf(session);
  assert.equal(visit.pageViews, 2);
  assert.deepEqual([visit.utm.campaign, visit.landingPath], ['promo', '/first']);
  near(visit.startedAt, sent);
  const views = await db.analyticsPageViews.find({ orgId }).sort({ n: 1 }).toArray();
  assert.deepEqual(
    views.map(({ path }) => path),
    ['/first', '/second'],
  );
  near(views[1].at, sent - minute);
  const [usage] = await db.analyticsUsage.find({ orgId }).toArray();
  assert.equal(usage.accepted, 2, 'what came twice isn’t taken from the day’s limit');
});

test('a page may know that its message arrived, whatever became of it', async (context) => {
  const { site } = await start(context);
  const good = message();
  for (const [batch, options] of [
    [good],
    [withoutKey({ events: [page(2, 0, '/a')] })],
    [{ v: 2 }],
    [message(), { origin: 'https://another.example.test' }],
  ]) {
    const { status, headers } = await site.track(JSON.stringify(batch), options);
    assert.equal(status, 204);
    assert.equal(headers['cross-origin-resource-policy'], 'cross-origin');
  }
  const off = await start(context, { VISIT_ANALYTICS: 'off' });
  const refused = await off.site.track(JSON.stringify(message()));
  assert.equal(refused.status, 404);
  assert.equal(refused.headers['cross-origin-resource-policy'], 'cross-origin');
});

test('only the script’s messages have that answer, and it tells a page nothing else', async (context) => {
  const { site, send, withdraw, forget } = await start(context);
  const event = withoutKey({ events: [page(2, 0, '/a')] });
  const { headers, body } = await site.track(JSON.stringify(event));
  assert.ok(!body);
  for (const name of ['access-control-allow-origin', 'access-control-allow-credentials']) {
    assert.equal(headers[name], undefined, 'no page can read whether it was accepted');
  }
  // Everything that holds data, or shows it, keeps the stricter rule.
  const own = { Origin: `https://${site.hostname}` };
  const dashboard = { method: 'GET', host: new URL(appOrigin).host };
  for (const [what, answer] of Object.entries({
    withdrawal: await withdraw(ref()),
    deletion: await forget(deletionKey()),
    form: await send(`/f/${site.publicId}`, { method: 'GET' }),
    response: await send(`/api/v1/public/forms/${site.publicId}/submissions`, {
      body: {},
      headers: own,
    }),
    integration: await site.submit('not a key'),
    unknown: await send('/api/v1/public/analytics', { method: 'GET' }),
    workspace: await site.dashboard(site.websitePath),
    signedOut: await send(site.websitePath, dashboard),
  })) {
    assert.equal(answer.headers['cross-origin-resource-policy'], 'same-origin', what);
  }
  // Two scripts that websites load, and the messages of one of them. Another needs a reason.
  const source = new URL('../src/', import.meta.url);
  const files = (await readdir(source, { recursive: true })).filter((name) => name.endsWith('.ts'));
  const open = [];
  for (const file of files) {
    const text = await readFile(new URL(file.replaceAll('\\', '/'), source), 'utf8');
    open.push(...[...text.matchAll(/cross-?origin-?resource-?policy/giu)].map(() => file));
  }
  assert.deepEqual(open.map((file) => file.split(/[\\/]/u).at(-1)).sort(), [
    'analytics.controller.ts',
    'hosted-forms.service.ts',
    'tracker.ts',
  ]);
});

test('a late visit counts towards the limit of the day it arrives, and is refused like any other', async (context) => {
  const { db, orgId, site, visitOf } = await start(context, { ANALYTICS_DAILY_EVENTS: '100' });
  const late = (sent) => message({ start: arrived, sent, events: [page(1, 0, '/first')] });
  const readable = async (batch) => {
    const { status, headers } = await site.track(JSON.stringify(batch));
    assert.equal(status, 204);
    return headers['access-control-allow-origin'] !== undefined;
  };
  const first = late(19 * hour);
  assert.equal(await readable(first), true);
  await db.analyticsUsage.updateOne({ orgId }, { $set: { accepted: 99 } });
  assert.equal(await readable(late(6 * hour)), true);
  const over = late(6 * hour);
  assert.equal(await readable(over), false, 'arrived, and not confirmed: the script knows');
  assert.equal(await visitOf(over.session), null);
  const [usage, ...others] = await db.analyticsUsage.find({ orgId }).toArray();
  assert.deepEqual([usage.accepted, usage.rejected.quota, others], [100, 1, []]);
  near(usage.missedFrom, 0);
  // What is there already stays as it was.
  await readable(first);
  assert.equal((await visitOf(first.session)).pageViews, 1);
  assert.equal(await db.analyticsPageViews.countDocuments({ orgId }), 2);
});

test('a visit is never dated more than a day back, and a message kept for over 20 hours is refused', async (context) => {
  const { db, orgId, site, visitOf } = await start(context);
  const registered = (sent, at = Date.now()) =>
    message({ start: arrived, sent, at, events: [page(1, 0, '/first')] });
  const kept = registered(0, Date.now() - 20 * hour - 5 * minute);
  await site.track(JSON.stringify(kept));
  assert.equal(await visitOf(kept.session), null);
  // Made now, about long ago: the script drops those after 20 hours, another sender may not.
  const yesterday = registered(23 * hour);
  await site.track(JSON.stringify(yesterday));
  near((await visitOf(yesterday.session)).startedAt, 23 * hour);
  const impossible = registered(25 * hour);
  await site.track(JSON.stringify(impossible));
  const { startedAt, unsure } = await visitOf(impossible.session);
  near(startedAt, 0);
  assert.equal(unsure, true);
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 2);
});

test('a form accepted before its visit is registered keeps no source; the next one has it', async (context) => {
  const { db, orgId, site, visitOf, api } = await start(context);
  const [visitor, session, key, attempt] = [ref(), ref(), deletionKey(), randomUUID()];
  const sent = 3 * hour;
  assert.deepEqual(await api(formReference(session, sent), attempt), none);
  const registration = { visitor, session, key, start: arrived, sent, events: [page(1, 0, '/a')] };
  await site.track(JSON.stringify(message(registration)));
  const visit = await visitOf(session);
  assert.deepEqual([visit.acceptedResponses, visit.converted], [0, false]);
  // Sent again with a reference that works by now, it is the same response, as it was stored.
  assert.deepEqual(await api(formReference(session, sent), attempt), none);
  assert.equal((await visitOf(session)).acceptedResponses, 0);
  assert.equal(await db.conversions.countDocuments({ orgId }), 1);

  const { first, converting } = await api(formReference(session, sent));
  assert.deepEqual([first.utm.campaign, converting.utm.campaign], ['promo', 'promo']);
  const after = await visitOf(session);
  assert.deepEqual([after.acceptedResponses, after.converted], [1, true]);
  assert.equal(await db.conversions.countDocuments({ orgId, status: 'counted' }), 2);
});

test('the visit before follows the one that registers the visitor, without the key', async (context) => {
  const { db, orgId, site, visitOf, api } = await start(context);
  const [visitor, former, current, key] = [ref(), ref(), ref(), deletionKey()];
  const before = withoutKey({
    ...{ visitor, session: former, start: arrived, sent: 3 * hour },
    events: [page(1, 0, '/first')],
  });
  // Too early: nobody could have it deleted yet.
  await site.track(JSON.stringify(before));
  assert.equal(await visitOf(former), null);
  await site.track(message({ visitor, session: current, key, start: { landingPath: '/back' } }));
  await site.track(JSON.stringify(before));
  await site.track(JSON.stringify(before));
  const visit = await visitOf(former);
  assert.deepEqual([visit.pageViews, visit.utm.campaign], [1, 'promo']);
  near(visit.startedAt, 3 * hour);
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 2);
  assert.equal(await db.analyticsDeletionKeys.countDocuments({ orgId }), 1);
  // A response belongs to the visit it was sent in, and makes one conversion.
  const { converting } = await api(formReference(current));
  assert.notEqual(converting?.utm?.campaign, 'promo');
  assert.equal(await db.conversions.countDocuments({ orgId }), 1);
  assert.equal((await visitOf(former)).acceptedResponses, 0);
});

test('after a withdrawal or deletion, neither visit comes back', async (context) => {
  const { db, orgId, site, visitOf, withdraw, forget } = await start(context);
  for (const how of ['withdraw', 'forget']) {
    const [visitor, former, current, key] = [ref(), ref(), ref(), deletionKey()];
    const before = withoutKey({
      ...{ visitor, session: former, start: arrived, sent: 3 * hour },
      events: [page(1, 0, '/first')],
    });
    await site.track(message({ visitor, session: current, key }));
    // The script names every visit that was still waiting.
    await withdraw([former, current]);
    if (how === 'forget') {
      await forget(key);
    }
    await site.track(JSON.stringify(before));
    await site.track(JSON.stringify(message({ visitor, session: current, key })));
    assert.equal(await visitOf(former), null, how);
    assert.equal((await visitOf(current))?.pageViews ?? 1, 1, how);
  }
  assert.equal(await db.analyticsSessions.countDocuments({ orgId }), 1);
});
