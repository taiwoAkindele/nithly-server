import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { CollectionCheck } from '../dist/modules/analytics/collection-check.js';
import { CountingRecord } from '../dist/modules/analytics/counting-record.js';
import { startApiFixture } from './api-fixture.mjs';

/** Before and after going back to an earlier release: is it really off, on every server? */

/** As a proxy before the deployment would: each request goes to the next of its servers. */
const through = (servers, answers = []) => {
  let next = 0;
  return async (address, { method, headers, body }) => {
    const url = new URL(address);
    const { port } = new URL(await servers[next % servers.length].app.getUrl());
    next += 1;
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          ...{ host: '127.0.0.1', port, method, path: url.pathname + url.search },
          headers: {
            ...{ ...headers, Host: url.host },
            ...(body && { 'Content-Length': Buffer.byteLength(body) }),
          },
        },
        (answer) => {
          const chunks = [];
          answer.on('data', (chunk) => chunks.push(chunk));
          answer.on('end', () => {
            answers.push([url.pathname.split('/').at(-1), answer.statusCode]);
            const text = answer.statusCode === 204 ? null : Buffer.concat(chunks).toString();
            resolve(new Response(text, { status: answer.statusCode, headers: answer.headers }));
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  };
};

test('the check tells a deployment that is off from one that isn’t, and leaves nothing behind', async (context) => {
  // Its own database: the servers of other tests say that they count, too.
  const shared = {
    FORMS_SECRET: 'cd'.repeat(32),
    MONGODB_DATABASE: `nithly_marketing_test_check_${randomUUID().slice(0, 8)}`,
  };
  const on = await startApiFixture(context, shared);
  const off = await startApiFixture(context, { ...shared, VISIT_ANALYTICS: 'off' });
  const client = new MongoClient(process.env.MONGODB_URI);
  context.after(async () => {
    await client.db(shared.MONGODB_DATABASE).dropDatabase();
    await client.close();
  });
  const site = await on.website(await on.workspace());
  const { orgId, websiteId } = site;
  const check = on.app.get(CollectionCheck);
  // Long enough for several rounds on a slow computer, and with pauses that keep a fast one well
  // under the 60 withdrawals a minute that one address may send.
  const quick = { orgId, websiteId, watchMs: 3_000, everyMs: 300 };
  const stored = async () => [
    await on.db.analyticsSessions.countDocuments({ websiteId }),
    await on.db.analyticsPageViews.countDocuments({ websiteId }),
    await on.db.analyticsDeletionKeys.countDocuments({ websiteId }),
  ];

  // First, with analytics on: this very message is one that is taken. It is deleted at once.
  const taken = await check.run({ ...quick, expect: 'on', send: through([on]) });
  assert.deepEqual([taken.confirmed, taken.problems], [true, []]);
  assert.deepEqual(taken.answers, { 204: 1 });
  assert.deepEqual(await stored(), [0, 0, 0]);
  const wrongly = await check.run({ ...quick, expect: 'on', send: through([off]) });
  assert.deepEqual(wrongly.problems, ['visit_not_taken', 'script_not_collecting']);

  // Off, and asked many times; it takes six minutes to hear from every server.
  const short = ['not_watched_long_enough'];
  const refused = await check.run({ ...quick, expect: 'off', send: through([off]) });
  assert.deepEqual([refused.confirmed, refused.problems], [false, short]);
  assert.ok(refused.rounds > 3);
  assert.deepEqual(refused.answers, { 404: refused.rounds });

  // One server of several still takes visits. It is found, whichever answers first.
  for (const servers of [
    [off, off, off, on, off, off, off],
    [on, off],
  ]) {
    const mixed = await check.run({ ...quick, expect: 'off', send: through(servers) });
    assert.equal(mixed.confirmed, false);
    assert.ok(
      ['visits_not_refused', 'script_collecting'].some((found) => mixed.problems.includes(found)),
      JSON.stringify(mixed),
    );
  }
  // Also one that no answer came from: it says itself that it counts.
  let asked = 0;
  const all = through([off]);
  const unseen = await check.run({
    ...{ ...quick, expect: 'off' },
    send: async (...request) => {
      asked += 1;
      if (asked === 5) {
        await on.app.get(CountingRecord).note(new Date());
      }
      return all(...request);
    },
  });
  assert.ok(unseen.problems.includes('a_server_still_counts'), JSON.stringify(unseen));
  assert.deepEqual(await stored(), [0, 0, 0]);
});

test('a 404 from somewhere else proves nothing', async (context) => {
  const { app, db, workspace, website } = await startApiFixture(context, {
    VISIT_ANALYTICS: 'off',
  });
  const site = await website(await workspace());
  const { orgId, websiteId } = site;
  const check = app.get(CollectionCheck);
  const quick = { orgId, websiteId, expect: 'off', watchMs: 50, everyMs: 20 };
  const wrongHost = await check.run({
    ...quick,
    send: async () => new Response('Not found', { status: 404 }),
  });
  assert.equal(wrongHost.confirmed, false);
  assert.ok(wrongHost.problems.includes('website_not_recognised'));
  assert.ok(wrongHost.problems.includes('script_collecting'));
  const unreachable = await check.run({
    ...quick,
    send: async () => {
      throw new Error('synthetic outage');
    },
  });
  assert.deepEqual(unreachable.answers, { 0: 1 });
  assert.ok(unreachable.problems.includes('visits_not_refused'));

  // It needs a website whose visits would be counted.
  await assert.rejects(check.run({ ...quick, websiteId: randomUUID() }), /no website/);
  await assert.rejects(check.run({ ...quick, orgId: randomUUID() }), /no website/);
  for (const change of [{ status: 'archived' }, { visitAnalytics: { enabled: false } }]) {
    const before = await db.websites.findOne({ _id: websiteId });
    await db.websites.updateOne({ _id: websiteId }, { $set: change });
    await assert.rejects(check.run(quick), /Choose a website/);
    await db.websites.replaceOne({ _id: websiteId }, before);
  }
});
