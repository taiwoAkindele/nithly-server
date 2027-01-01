/**
 * What analytics stores and how fast, and whether a flood of it slows anything else down. Measured
 * on this machine; not part of the test suite:
 *
 *   pnpm build && MONGODB_URI=<disposable replica set on this machine> \
 *     node test/analytics-capacity.mjs storage
 *   ... node test/analytics-capacity.mjs load [messages a second, or as fast as they are taken]
 *
 * It fills a throwaway database with synthetic visits and removes it afterwards, so it accepts
 * only a MongoDB on this machine. Each part takes about a minute. Results: docs/performance.md.
 */
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { MongoClient } from 'mongodb';
import { deletionKey, digest, message, ref } from './visits.mjs';

/** Another thread, as many phones would be: messages to some websites as fast as they are taken. */
const flood = async ({ port, host, sites, agent, connections, until, perSecond }) => {
  const send = (site) =>
    new Promise((resolve) => {
      const body = JSON.stringify(message());
      const outgoing = request(
        {
          ...{ host: '127.0.0.1', port, method: 'POST' },
          path: `/api/v1/public/analytics/${site.trackingId}/events`,
          headers: {
            ...{ Host: host, Origin: site.origin, 'User-Agent': agent },
            'Content-Type': 'text/plain;charset=UTF-8',
            'Content-Length': Buffer.byteLength(body),
            'X-Forwarded-For': `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join('.')}`,
          },
        },
        (response) => response.resume().on('end', resolve),
      );
      outgoing.on('error', resolve);
      outgoing.end(body);
    });
  await Promise.all(
    Array.from({ length: connections }, async (_, index) => {
      const every = perSecond ? (connections / perSecond) * 1_000 : 0;
      let next = Date.now() + Math.random() * every;
      while (Date.now() < until) {
        await sleep(Math.max(0, next - Date.now()));
        next += every;
        await send(sites[index % sites.length]);
      }
    }),
  );
};

const measure = async () => {
  const uri = process.env.MONGODB_URI ?? '';
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
    throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
  }
  const { browser, publicOrigin } = await import('./api-fixture.mjs');
  const { start } = await import('./consent-fixture.mjs');
  const { AnalyticsIngest } = await import('../dist/modules/analytics/ingest.service.js');
  const { hashPassword } = await import('../dist/modules/auth/password-credentials.js');

  const database = `nithly_analytics_capacity_${randomUUID().slice(0, 8)}`;
  const print = (text) => process.stdout.write(`${text}\n`);
  const closers = [];
  try {
    const kit = await start(
      { after: (close) => closers.push(close) },
      { MONGODB_DATABASE: database, ANALYTICS_DAILY_EVENTS: '100000000' },
    );
    const { app, db, site, secret, send } = kit;

    // 1. Through the real path: visits of four pages, six at once as a server takes them.
    const ingest = app.get(AnalyticsIngest);
    const storage = process.argv[2] === 'storage';
    const visits = storage ? 1_200 : 200;
    let begun = 0;
    const started = performance.now();
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        while (begun < visits) {
          begun += 1;
          const visit = {
            ...{ visitor: ref(), session: ref(), key: deletionKey() },
            start: {
              ...{ landingPath: '/offers/december', referrer: 'www.google.com' },
              utm: { source: 'whatsapp', medium: 'social', campaign: 'december-sale' },
              device: 'mobile',
            },
          };
          const from = {
            ...{ trackingId: site.tracking.production, origin: kit.own },
            ...{ client: randomUUID(), userAgent: browser },
          };
          const rest = [2, 3, 4].map((n) => ({ n, t: n * 1_000, path: `/products/item-${n}` }));
          const later = { ...message({ ...visit, events: rest }), deletionKey: undefined };
          await ingest.accept({ ...from, body: JSON.stringify(message(visit)) });
          await ingest.accept({ ...from, body: JSON.stringify(later) });
        }
      }),
    );
    const seconds = (performance.now() - started) / 1_000;
    const views = await db.analyticsPageViews.countDocuments({});
    print(`taken in: ${views} events of ${visits} visits, ${Math.round(views / seconds)} events/s`);

    // 2. The same records many times over, with references of their own, for sizes that say something.
    const copies = async (name, times, fresh) => {
      const rows = storage ? await db[name].find({}).toArray() : [];
      for (let round = 0; rows.length > 0 && round < times; round += 1) {
        await db[name].insertMany(
          rows.map((row) => ({ ...row, ...fresh(row) })),
          { ordered: false, writeConcern: { w: 1 } },
        );
      }
    };
    await copies('analyticsPageViews', 25, ({ at }) => ({
      ...{ _id: randomUUID(), eventId: ref(), sessionId: digest(ref()), visitorId: digest(ref()) },
      at: new Date(at.getTime() - Math.floor(Math.random() * 90 * 86_400_000)),
    }));
    await copies('analyticsSessions', 25, ({ startedAt }) => ({
      ...{ _id: randomUUID(), sessionId: digest(ref()), visitorId: digest(ref()) },
      ...{ handle: digest(ref()) },
      startedAt: new Date(startedAt.getTime() - Math.floor(Math.random() * 390 * 86_400_000)),
    }));
    await copies('analyticsDeletionKeys', 25, () => ({
      ...{ _id: digest(deletionKey()), visitorId: digest(ref()) },
    }));
    const client = new MongoClient(uri);
    await client.db('admin').command({ fsync: 1 });
    const sizes = {};
    for (const name of ['analytics_page_views', 'analytics_sessions', 'analytics_deletion_keys']) {
      const stats = await client.db(database).command({ collStats: name });
      const each = (bytes) => Math.round(bytes / stats.count);
      sizes[name] = each(stats.storageSize + stats.totalIndexSize);
      print(
        `${name}: ${stats.count} records; each ${each(stats.size)} bytes of data, ` +
          `${each(stats.storageSize)} on disk, ${each(stats.totalIndexSize)} of indexes`,
      );
    }
    // A website at the limit every day, with four pages to a visit and a visitor for each.
    const gigabytes = (bytes) => (bytes / 1024 ** 3).toFixed(2);
    const viewsKept = 10_000 * 90 * sizes.analytics_page_views;
    const visitsKept =
      (10_000 / 4) * 396 * (sizes.analytics_sessions + sizes.analytics_deletion_keys);
    print(
      `10,000 events every day: page views ${gigabytes(viewsKept)} GB, ` +
        `visits ${gigabytes(visitsKept)} GB, together ${gigabytes(viewsKept + visitsKept)} GB`,
    );

    if (storage) {
      await client.db(database).dropDatabase();
      await client.close();
      return;
    }

    // 3. What else the server does, alone and beside a flood from hundreds of addresses.
    const password = 'a synthetic passphrase for measuring';
    const credential = await hashPassword(password);
    /** Each signs in once: an account has a limit of its own. */
    const someone = async () => {
      const email = `signs-in-${randomUUID()}@example.test`;
      await db.users.insertOne({
        ...{ _id: randomUUID(), issuer: 'urn:nithly:password', subject: email, email },
        ...{ firstName: 'Synthetic', emailVerifiedAt: new Date(), password: credential },
      });
      return email;
    };
    const api = (path) => `/api/v1/organizations/${kit.orgId}${path}`;
    const visited = async (count) => {
      const made = [];
      for (let index = 0; index < count; index += 1) {
        const one = { session: ref(), key: deletionKey(), email: await someone() };
        await ingest.accept({
          ...{ trackingId: site.tracking.production, origin: kit.own, userAgent: browser },
          ...{
            client: randomUUID(),
            body: JSON.stringify(message({ session: one.session, key: one.key })),
          },
        });
        made.push(one);
      }
      return made;
    };
    const rounds = 10;
    const prepared = { alone: await visited(rounds), flooded: await visited(rounds) };
    const work = (about) => ({
      'form response': () => site.submit(secret),
      'sign-in': (index) =>
        send('/api/v1/auth/password/sign-in', {
          host: '127.0.0.1:5173',
          body: { email: about[index].email, password },
          headers: { Origin: 'http://127.0.0.1:5173' },
        }),
      'signed-in page': () => site.dashboard(api('/reports/conversions?days=30')),
      withdrawal: (index) => kit.withdraw(about[index].session),
      deletion: (index) => kit.forget(about[index].key),
    });
    const timed = async (about) => {
      const times = {};
      for (let index = 0; index < rounds; index += 1) {
        for (const [name, run] of Object.entries(work(about))) {
          const from = performance.now();
          const { status } = await run(index);
          if (status >= 300) {
            throw new Error(`${name}: ${status}`);
          }
          (times[name] ??= []).push(performance.now() - from);
        }
      }
      return times;
    };
    await timed(await visited(rounds)).catch((error) => {
      throw new Error(`warming up: ${error.message}`);
    });
    const alone = await timed(prepared.alone);
    const sites = [{ trackingId: site.tracking.production, origin: kit.own }];
    for (let count = 0; count < 2; count += 1) {
      const other = await kit.website(await kit.workspace());
      sites.push({
        trackingId: other.tracking.production,
        origin: `https://${other.hostname}`,
      });
    }
    const { port } = new URL(await app.getUrl());
    const until = Date.now() + 45_000;
    const worker = new Worker(new URL(import.meta.url), {
      workerData: {
        ...{ port, host: new URL(publicOrigin).host, sites, agent: browser },
        ...{ connections: 60, until, perSecond: Number(process.argv[3] ?? 0) },
      },
    });
    const before = await db.analyticsPageViews.countDocuments({});
    await sleep(2_000);
    const from = performance.now();
    const flooded = await timed(prepared.flooded);
    const lasted = (performance.now() - from) / 1_000;
    print(`beside the flood for ${lasted.toFixed(1)} s (must be under 43)`);
    await worker.terminate();
    const during = (await db.analyticsPageViews.countDocuments({})) - before;
    const left = app.get(AnalyticsIngest).leftOut;
    print(`flood: ${during} events stored, others left out (${left} since the last log line)`);
    const at = (times, share) =>
      Math.round([...times].sort((a, b) => a - b)[Math.floor((times.length - 1) * share)]);
    for (const name of Object.keys(alone)) {
      const [one, two] = [alone[name], flooded[name]];
      print(
        `${name}: median ${at(one, 0.5)} → ${at(two, 0.5)} ms, slowest ${at(one, 1)} → ${at(two, 1)} ms`,
      );
    }
    await client.db(database).dropDatabase();
    await client.close();
  } finally {
    for (const close of closers) {
      await close();
    }
  }
};

if (isMainThread) {
  await measure();
} else {
  await flood(workerData);
}
