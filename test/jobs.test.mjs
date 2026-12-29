import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { GiveUp, JobQueue, RetryLater } from '../dist/platform/jobs/job-queue.js';
import { JobHealth } from '../dist/platform/jobs/job-health.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';

/** An app whose runner doesn't poll: tests drive it with runOnce. */
const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: 'http://127.0.0.1:5173',
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      JOB_RUNNER: 'off',
    }),
  );
  context.after(() => app.close());
  const runner = app.get(JobRunner);
  Object.assign(runner.options, { backoffBaseMs: 10, backoffMaxMs: 20, shutdownMs: 200 });
  return { app, db: databaseOf(app), queue: app.get(JobQueue), runner };
};

/** Each test uses its own job type, so runners in other test files never take its jobs. */
const kind = () => `test.${randomUUID()}`;

const job = (type, key = randomUUID()) => ({ key, type, payload: { ref: 'synthetic' } });

const history = (db, jobId) =>
  db.jobAttempts.find({ jobId }, { sort: { startedAt: 1, attempt: 1 } }).toArray();

/** Moves a pending retry to now, so the next runOnce picks it up without waiting. */
const due = (db, key) => db.jobs.updateOne({ key }, { $set: { nextRunAt: new Date(0) } });

test('a job is queued once per key, and only when its transaction commits', async (context) => {
  const { db, queue } = await start(context);
  const type = kind();
  const key = randomUUID();

  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      db.transaction((session) => queue.enqueue(session, job(type, key))),
    ),
  );
  assert.equal(results.filter(({ created }) => created).length, 1);
  assert.equal(await db.jobs.countDocuments({ key }), 1);
  assert.deepEqual(await queue.enqueue(undefined, job(type, key)), { created: false });

  const rolledBack = randomUUID();
  await assert.rejects(
    db.transaction(async (session) => {
      await queue.enqueue(session, job(type, rolledBack));
      throw new Error('synthetic failure after enqueue');
    }),
  );
  assert.equal(await db.jobs.countDocuments({ key: rolledBack }), 0);
});

test('a successful job finishes once and keeps a history', async (context) => {
  const { db, queue, runner } = await start(context);
  const type = kind();
  const seen = [];
  runner.register(type, async (current, { attempt }) => {
    seen.push({ id: current._id, attempt, payload: current.payload });
  });
  const { key } = job(type);
  await queue.enqueue(undefined, { ...job(type, key), orgId: 'synthetic-org' });

  assert.equal(await runner.runOnce({ types: [type] }), 1);
  assert.equal(await runner.runOnce({ types: [type] }), 0);
  const stored = await queue.find(key);
  assert.equal(stored.status, 'succeeded');
  assert.equal(stored.lease, undefined);
  assert.ok(stored.purgeAt > new Date());
  assert.deepEqual(seen, [{ id: stored._id, attempt: 1, payload: { ref: 'synthetic' } }]);
  const attempts = await history(db, stored._id);
  assert.deepEqual(
    attempts.map(({ outcome, attempt, orgId }) => ({ outcome, attempt, orgId })),
    [{ outcome: 'succeeded', attempt: 1, orgId: 'synthetic-org' }],
  );
});

test('temporary failures back off and stop at the attempt limit; permanent ones stop at once', async (context) => {
  const { db, queue, runner } = await start(context);
  const type = kind();
  const canary = 'synthetic-canary-ada@example.test';
  runner.register(type, async (current) => {
    if (current.payload.mode === 'give-up') {
      throw new GiveUp('provider_rejected');
    }
    if (current.payload.mode === 'crash') {
      throw new Error(`unexpected failure for ${canary}`);
    }
    throw new RetryLater('timeout');
  });

  const retrying = randomUUID();
  await queue.enqueue(undefined, { ...job(type, retrying), maxAttempts: 3 });
  await runner.runOnce({ types: [type] });
  let stored = await queue.find(retrying);
  assert.equal(stored.status, 'pending');
  assert.equal(stored.attempts, 1);
  assert.equal(stored.lastReason, 'timeout');
  assert.ok(stored.nextRunAt > new Date(Date.now() - 1000));
  for (let round = 0; round < 2; round += 1) {
    await due(db, retrying);
    await runner.runOnce({ types: [type] });
  }
  stored = await queue.find(retrying);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.attempts, 3);
  assert.deepEqual(
    (await history(db, stored._id)).map(({ outcome }) => outcome),
    ['retry', 'retry', 'failed'],
  );

  const permanent = randomUUID();
  await queue.enqueue(undefined, { ...job(type, permanent), payload: { mode: 'give-up' } });
  await runner.runOnce({ types: [type] });
  stored = await queue.find(permanent);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.lastReason, 'provider_rejected');

  // An unexpected error is retried, and its message (which may hold personal data) isn't kept.
  const crashed = randomUUID();
  await queue.enqueue(undefined, { ...job(type, crashed), payload: { mode: 'crash' } });
  await runner.runOnce({ types: [type] });
  stored = await queue.find(crashed);
  assert.equal(stored.status, 'pending');
  assert.equal(stored.lastReason, 'error');
  const everything = JSON.stringify([stored, await history(db, stored._id)]);
  assert.ok(!everything.includes(canary));
});

test('two runners never run the same job twice', async (context) => {
  const first = await start(context);
  const second = await start(context);
  const type = kind();
  let runs = 0;
  const handler = async () => {
    runs += 1;
    await sleep(100);
  };
  first.runner.register(type, handler);
  second.runner.register(type, handler);
  for (let index = 0; index < 6; index += 1) {
    await first.queue.enqueue(undefined, job(type));
  }
  await Promise.all([
    first.runner.runOnce({ types: [type] }),
    second.runner.runOnce({ types: [type] }),
  ]);
  assert.equal(runs, 6);
  assert.equal(await first.db.jobs.countDocuments({ type, status: 'succeeded' }), 6);
});

test('a job left by a stopped worker is taken over after its lease expires', async (context) => {
  const { db, queue, runner } = await start(context);
  const type = kind();
  let runs = 0;
  runner.register(type, async () => {
    runs += 1;
  });
  const { key } = job(type);
  await queue.enqueue(undefined, job(type, key));
  // As if a worker claimed it and then crashed.
  await db.jobs.updateOne(
    { key },
    {
      $set: {
        status: 'running',
        lease: { token: 'crashed-worker', until: new Date(Date.now() + 60_000) },
      },
      $inc: { attempts: 1 },
    },
  );
  assert.equal(await runner.runOnce({ types: [type] }), 0, 'an unexpired lease is respected');
  await db.jobs.updateOne({ key }, { $set: { 'lease.until': new Date(Date.now() - 1) } });
  assert.equal(await runner.runOnce({ types: [type] }), 1);
  const stored = await queue.find(key);
  assert.equal(stored.status, 'succeeded');
  assert.equal(stored.attempts, 2);
  assert.equal(runs, 1);
  assert.deepEqual(
    (await history(db, stored._id)).map(({ outcome, reason }) => [outcome, reason]),
    [
      ['lease_lost', 'lease_expired'],
      ['succeeded', undefined],
    ],
  );

  // A crash during the last allowed attempt ends the job instead of exceeding the limit.
  const exhausted = randomUUID();
  await queue.enqueue(undefined, { ...job(type, exhausted), maxAttempts: 2 });
  await db.jobs.updateOne(
    { key: exhausted },
    { $set: { status: 'running', attempts: 2, lease: { token: 'gone', until: new Date(0) } } },
  );
  await runner.runOnce({ types: [type] });
  const ended = await queue.find(exhausted);
  assert.equal(ended.status, 'failed');
  assert.equal(ended.lastReason, 'attempts_exhausted');
  assert.equal(runs, 1);
});

test('a worker that lost its lease cannot overwrite the new holder’s result', async (context) => {
  const { db, queue, runner } = await start(context);
  const type = kind();
  const { key } = job(type);
  runner.register(type, async () => {
    // Meanwhile another worker took the job over.
    await db.jobs.updateOne({ key }, { $set: { 'lease.token': 'another-worker' } });
  });
  await queue.enqueue(undefined, job(type, key));
  await runner.runOnce({ types: [type] });
  const stored = await queue.find(key);
  assert.equal(stored.status, 'running');
  assert.equal(stored.lease.token, 'another-worker');
  assert.deepEqual(
    (await history(db, stored._id)).map(({ outcome }) => outcome),
    ['lease_lost'],
  );
});

test('cancelling stops pending jobs at once and running jobs instead of retrying', async (context) => {
  const { db, queue, runner } = await start(context);
  const type = kind();
  const pending = randomUUID();
  const running = randomUUID();
  runner.register(type, async (current) => {
    if (current.payload.mode === 'not-needed') {
      return { cancelled: 'submission_spam' };
    }
    await queue.cancel(undefined, running, 'submission_spam');
    throw new RetryLater('timeout');
  });

  await queue.enqueue(undefined, job(type, pending));
  assert.equal(await queue.cancel(undefined, pending, 'submission_spam'), 'cancelled');
  assert.equal((await queue.find(pending)).status, 'cancelled');
  assert.equal(await queue.cancel(undefined, pending, 'submission_spam'), 'finished');

  await queue.enqueue(undefined, job(type, running));
  await runner.runOnce({ types: [type] });
  const stopped = await queue.find(running);
  assert.equal(stopped.status, 'cancelled');
  assert.deepEqual(
    (await history(db, stopped._id)).map(({ outcome }) => outcome),
    ['cancelled'],
  );

  const handled = randomUUID();
  await queue.enqueue(undefined, { ...job(type, handled), payload: { mode: 'not-needed' } });
  await runner.runOnce({ types: [type] });
  const skipped = await queue.find(handled);
  assert.equal(skipped.status, 'cancelled');
  assert.equal(skipped.lastReason, 'submission_spam');
});

test('shutting down aborts unfinished work, which is retried later', async (context) => {
  const { queue, runner } = await start(context);
  const type = kind();
  let aborted = false;
  let started;
  const handlerStarted = new Promise((resolve) => {
    started = resolve;
  });
  runner.register(
    type,
    (_job, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted by shutdown'));
        });
        started();
      }),
  );
  const { key } = job(type);
  await queue.enqueue(undefined, job(type, key));
  const running = runner.runOnce({ types: [type] });
  await handlerStarted;
  await runner.stop();
  await running;
  assert.ok(aborted);
  const stored = await queue.find(key);
  assert.equal(stored.status, 'pending');
  assert.equal(stored.lastReason, 'aborted');
});

test('a job claimed while shutting down is handed back unstarted', async (context) => {
  const { db, queue, runner } = await start(context);
  const type = kind();
  let runs = 0;
  runner.register(type, async () => {
    runs += 1;
  });
  const { key } = job(type);
  await queue.enqueue(undefined, job(type, key));
  // The stop begins while the claim is still on its way to the database.
  const running = runner.runOnce({ types: [type] });
  await runner.stop();
  assert.equal(await running, 0);
  assert.equal(runs, 0);
  const stored = await queue.find(key);
  assert.equal(stored.status, 'pending');
  assert.equal(stored.attempts, 0, 'an unstarted claim is not an attempt');
  assert.equal(stored.lease, undefined);
  assert.deepEqual(await history(db, stored._id), []);

  // It runs normally on the next pass.
  assert.equal(await runner.runOnce({ types: [type] }), 1);
  assert.equal(runs, 1);
  assert.equal((await queue.find(key)).status, 'succeeded');
});

test('a busy worker takes the next job at once, and one slow job holds one slot', async (context) => {
  const { db, queue, runner } = await start(context);
  const [fast, slow] = [kind(), kind()];
  // Only this test's types: the polling runner claims whatever it has handlers for.
  runner.handlers.clear();
  runner.options.pollMs = 60_000;
  runner.options.concurrency = 2;
  let release;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  runner.register(slow, () => released);
  let done = 0;
  let finished;
  const all = new Promise((resolve) => {
    finished = resolve;
  });
  runner.register(fast, async () => {
    done += 1;
    if (done === 20) {
      finished();
    }
  });
  await queue.enqueue(undefined, { ...job(slow), runAt: new Date(0) });
  for (let index = 0; index < 20; index += 1) {
    await queue.enqueue(undefined, job(fast));
  }
  runner.start();
  // Without waiting for a poll, and with the slow job still running.
  await Promise.race([all, sleep(10_000).then(() => assert.fail(`only ${done} ran`))]);
  assert.equal(await db.jobs.countDocuments({ type: slow, status: 'running' }), 1);
  release();
  await runner.stop();
  assert.equal(await db.jobs.countDocuments({ type: slow, status: 'succeeded' }), 1);
});

test('each job type can set its own backoff', async (context) => {
  const { queue, runner } = await start(context);
  const type = kind();
  runner.register(
    type,
    async () => {
      throw new RetryLater('busy');
    },
    { backoffBaseMs: 100_000, backoffMaxMs: 150_000 },
  );
  const { key } = job(type);
  await queue.enqueue(undefined, job(type, key));
  await runner.runOnce({ types: [type] });
  const wait = (await queue.find(key)).nextRunAt.getTime() - Date.now();
  assert.ok(wait > 75_000 && wait <= 120_000, `waits ${wait} ms`);
});

test('health reports late, abandoned and failed work; failed jobs can be run again', async (context) => {
  const { app, db, queue, runner } = await start(context);
  const type = kind();
  let broken = true;
  runner.register(type, async () => {
    if (broken) {
      throw new GiveUp('misconfigured');
    }
  });
  const health = async () =>
    (await app.get(JobHealth).read()).find((row) => row.type === type) ?? null;

  const [failing, waiting, stuck] = [randomUUID(), randomUUID(), randomUUID()];
  await queue.enqueue(undefined, job(type, failing));
  await runner.runOnce({ types: [type] });
  await queue.enqueue(undefined, {
    ...job(type, waiting),
    runAt: new Date(Date.now() - 600_000),
  });
  await queue.enqueue(undefined, job(type, stuck));
  await db.jobs.updateOne(
    { key: stuck },
    { $set: { status: 'running', lease: { token: 'gone', until: new Date(0) } } },
  );
  // Scheduled for later isn't late.
  await queue.enqueue(undefined, { ...job(type), runAt: new Date(Date.now() + 600_000) });
  const seen = await health();
  assert.ok(seen.oldestDueSeconds >= 600);
  assert.deepEqual(
    { ...seen, oldestDueSeconds: 0 },
    { type, due: 1, oldestDueSeconds: 0, running: 1, abandoned: 1, failedLastDay: 1 },
  );

  broken = false;
  assert.equal(await queue.retryFailed(type, 100), 1);
  assert.equal((await queue.find(failing)).attempts, 0);
  await runner.runOnce({ types: [type] });
  assert.equal((await queue.find(failing)).status, 'succeeded');
  assert.equal((await health())?.failedLastDay ?? 0, 0);
});
