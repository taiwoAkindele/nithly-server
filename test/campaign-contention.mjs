/**
 * Campaign numbers under pressure, measured on this machine. Not part of the test suite:
 *
 *   pnpm build && MONGODB_URI=<disposable replica set on this machine> node test/campaign-contention.mjs
 *
 * Responses, spam reviews and campaign pages at once, with contacts being made behind them; then
 * catching up on reviews an older server made. It stops with an error if any number comes out
 * wrong. Like test/capacity.mjs, it works in a throwaway database that it removes, with synthetic
 * records only. Results: docs/performance.md.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { VisitUpkeep } from '../dist/modules/submissions/visit-upkeep.js';
import { startCampaigns } from './campaigns-fixture.mjs';

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
}
const responses = Number(process.env.CONTENTION_RESPONSES ?? 240);
const atOnce = Number(process.env.CONTENTION_AT_ONCE ?? 12);
const database = `nithly_capacity_${randomUUID().slice(0, 8)}`;
const print = (text) => process.stdout.write(`${text}\n`);

const closers = [];
const fixture = await startCampaigns(
  { after: (close) => closers.push(close) },
  { MONGODB_DATABASE: database },
);
const { db, orgId, ok, site } = fixture;

const taken = {};
const timed = async (kind, work) => {
  const from = performance.now();
  const answer = await work();
  (taken[kind] ??= []).push(performance.now() - from);
  return answer;
};
/** Works through a list, some at a time. */
const each = async (items, count, work) => {
  const waiting = [...items];
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (waiting.length > 0) {
        await work(waiting.shift());
      }
    }),
  );
};
const report = (kind) => {
  const times = taken[kind].sort((one, other) => one - other);
  const point = (share) => times[Math.floor(share * (times.length - 1))].toFixed(0).padStart(5);
  print(`  ${kind.padEnd(34)} median ${point(0.5)}  p95 ${point(0.95)}  of ${times.length}`);
};
/** Every visit's own number against its accepted responses, and the rate against both. */
const check = async (id) => {
  const accepted = await db.conversions
    .aggregate([
      { $match: { orgId, status: 'counted' } },
      {
        $lookup: {
          from: 'visit_outcomes',
          localField: 'submissionId',
          foreignField: '_id',
          as: 'link',
        },
      },
      { $group: { _id: { $first: '$link.visitId' }, count: { $sum: 1 } } },
    ])
    .toArray();
  const expected = new Map(accepted.map(({ _id, count }) => [_id, count]));
  const visits = await db.analyticsSessions.find({ orgId }).toArray();
  for (const visit of visits) {
    assert.equal(visit.acceptedResponses, expected.get(visit._id) ?? 0, 'a visit’s own number');
  }
  const { conversion, results } = await fixture.performance(id);
  assert.deepEqual(conversion, { measured: visits.length, converted: expected.size });
  assert.equal(
    results.conversions,
    accepted.reduce((sum, { count }) => sum + count, 0),
  );
  return conversion;
};
try {
  const id = await fixture.campaign();
  await ok('POST', `/campaigns/${id}/names`, { name: 'promo' });
  const visits = [];
  // The tracker's own limit is 60 batches a minute from one address.
  for (let index = 0; index < 50; index += 1) {
    visits.push(await fixture.visit({ source: 'whatsapp', medium: 'social', campaign: 'promo' }));
  }
  const review = (submissionId, action) =>
    timed('a spam review', () =>
      ok('POST', `/forms/${site.formId}/submissions/${submissionId}/${action}`),
    );
  const sent = [];
  let working = true;
  const pages = (async () => {
    while (working) {
      await timed('the campaign’s page', () => fixture.performance(id));
    }
  })();
  const contacts = (async () => {
    while (working) {
      await fixture.settle();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
  const from = performance.now();
  await each(
    Array.from({ length: responses }, (_, index) => index),
    atOnce,
    async (index) => {
      const submissionId = await timed('sending a response', () =>
        fixture.respond(`person${index}@example.test`, visits[index % visits.length]),
      );
      sent.push(submissionId);
      // Half are reviewed at once by two people; half of those are found genuine after all.
      if (index % 2 === 0) {
        await Promise.all([review(submissionId, 'spam'), review(submissionId, 'spam')]);
        if (index % 4 === 0) {
          await review(submissionId, 'not-spam');
        }
      }
    },
  );
  const seconds = (performance.now() - from) / 1000;
  working = false;
  await Promise.all([pages, contacts]);
  await fixture.settle();
  print(
    `${responses} responses, ${atOnce} at once, in ${seconds.toFixed(1)} s, on 50 visits. Milliseconds:`,
  );
  for (const kind of Object.keys(taken)) {
    report(kind);
  }
  const { converted, measured } = await check(id);
  print(`  Every number right: ${converted} of ${measured} visits converted.`);

  // What an older server leaves: the review, without its effect on the visit.
  await db.conversions.updateMany({ orgId, status: 'counted' }, { $set: { status: 'voided' } });
  const count = await db.conversions.countDocuments({ orgId, visitOutcome: 'counted' });
  const upkeep = fixture.app.get(VisitUpkeep);
  const started = performance.now();
  // Two servers catching up at the same time.
  await Promise.all([upkeep.reconcile({ orgId }), upkeep.reconcile({ orgId })]);
  const took = (performance.now() - started) / 1000;
  assert.equal((await check(id)).converted, 0);
  assert.equal(await upkeep.reconcile({ orgId }), 0, 'nothing is left to do');
  print(
    `  catching up on ${count} reviews: ${took.toFixed(1)} s, ${(count / took).toFixed(0)} a second`,
  );
} finally {
  await Promise.all(closers.map((close) => close()));
  const client = new MongoClient(uri);
  await client.db(database).dropDatabase();
  await client.close();
}
