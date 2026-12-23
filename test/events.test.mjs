import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { notifyJobKey } from '../dist/modules/notifications/notifications.service.js';
import { submissionAccepted } from '../dist/modules/submissions/submissions.service.js';
import { systemScope } from '../dist/platform/access/scopes.js';
import { Events } from '../dist/platform/jobs/events.js';
import { databaseOf } from './database.mjs';

test('an event queues one job per subscriber, with its workspace, once', async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      JOB_RUNNER: 'off',
      APP_ORIGIN: 'http://127.0.0.1:5173',
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
    }),
  );
  context.after(() => app.close());
  const db = databaseOf(app);
  const events = app.get(Events);

  // Team notifications subscribe as their module starts; the publisher doesn't know them.
  assert.deepEqual(events.subscribers(submissionAccepted), ['submission.notify']);

  // A second, synthetic subscriber: each gets its own job and retries on its own.
  const probe = `test.probe.${randomUUID().slice(0, 8)}`;
  events.subscribe(submissionAccepted, { job: probe, maxAttempts: 2 });
  events.subscribe(submissionAccepted, { job: probe });
  assert.deepEqual(events.subscribers(submissionAccepted), ['submission.notify', probe]);

  const orgId = randomUUID();
  const subjectId = randomUUID();
  const scope = systemScope(orgId, 'job');
  const event = { type: submissionAccepted, subjectId, payload: { submissionId: subjectId } };
  const keys = [notifyJobKey(subjectId), `${probe}:${subjectId}`];
  const jobs = () =>
    db.jobs
      .find({ key: { $in: keys } })
      .sort({ key: 1 })
      .toArray();

  await db.transaction((session) => events.publish(session, scope, event));
  await db.transaction((session) => events.publish(session, scope, event));
  let queued = await jobs();
  assert.equal(queued.length, 2);
  for (const job of queued) {
    assert.equal(job.orgId, orgId, 'each job carries its workspace');
    assert.equal(job.status, 'pending');
    assert.deepEqual(job.payload, { submissionId: subjectId });
  }
  assert.equal(queued.find(({ type }) => type === probe).maxAttempts, 2);

  // An event that no longer holds stops every subscriber's work; publishing it again revives it.
  await db.transaction((session) => events.retract(session, event, 'marked_spam'));
  queued = await jobs();
  assert.deepEqual(
    queued.map(({ status, lastReason }) => [status, lastReason]),
    [
      ['cancelled', 'marked_spam'],
      ['cancelled', 'marked_spam'],
    ],
  );
  await db.transaction((session) => events.republish(session, scope, event));
  assert.deepEqual(
    (await jobs()).map(({ status }) => status),
    ['pending', 'pending'],
  );

  // A publish inside a transaction that aborts leaves nothing behind.
  const lost = randomUUID();
  await assert.rejects(
    db.transaction(async (session) => {
      await events.publish(session, scope, { ...event, subjectId: lost });
      throw new Error('aborted');
    }),
    /aborted/,
  );
  assert.equal(await db.jobs.countDocuments({ key: { $regex: `:${lost}$` } }), 0);

  await db.jobs.deleteMany({ key: { $in: keys } });
});
