/**
 * Capacity of workflows and the email they send, measured on this machine. Not part of the test
 * suite:
 *
 *   pnpm build && MONGODB_URI=<disposable replica set on this machine> node test/automation-capacity.mjs
 *
 * It fills a throwaway database with synthetic records and removes it afterwards, so it accepts
 * only a MongoDB on this machine. The email provider is a stand-in: no email leaves it. Results
 * and how to read them: docs/performance.md.
 */
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { EmailControl } from '../dist/modules/messaging/index.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { startAutomation, tagJob } from './automation-fixture.mjs';

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
}
const runs = Number(process.env.CAPACITY_RUNS ?? 100_000);
const responses = Number(process.env.CAPACITY_RESPONSES ?? 300);
const concurrency = Number(process.env.JOB_CONCURRENCY ?? 4);
/** How long the stand-in takes to answer when it is slow. The server gives up after 8 seconds. */
const slowMs = 5_000;
const database = `nithly_capacity_${randomUUID().slice(0, 8)}`;
const print = (text) => process.stdout.write(`${text}\n`);

let answerAfterMs = 0;
let sent = 0;
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input) !== 'https://api.resend.com/emails') {
    return real(input, init);
  }
  await new Promise((resolve) => setTimeout(resolve, answerAfterMs));
  sent += 1;
  return Response.json({ id: randomUUID() });
};

const closers = [];
try {
  const kit = await startAutomation(
    { after: (close) => closers.push(close) },
    {
      MONGODB_DATABASE: database,
      LEDGER_MONGODB_URI: uri,
      LEDGER_MONGODB_DATABASE: `${database}_ledger`,
      JOB_CONCURRENCY: String(concurrency),
      JOB_POLL_MS: '2000',
      CUSTOMER_EMAIL_TRANSPORT: 'resend',
      CUSTOMER_EMAIL_FROM: 'confirmations@mail.example.test',
      CUSTOMER_RESEND_API_KEY: 'synthetic',
      CUSTOMER_RESEND_WEBHOOK_SECRET: `whsec_${'c3ludGhldGlj'.repeat(3)}`,
      CUSTOMER_EMAIL_SECRET: 'ab'.repeat(32),
      CUSTOMER_EMAIL_PER_SECOND: '100',
      CUSTOMER_EMAIL_DAILY_LIMIT: '100000',
      CUSTOMER_EMAIL_MONTHLY_LIMIT: '1000000',
      CUSTOMER_EMAIL_WORKSPACE_DAILY_LIMIT: '100000',
      CUSTOMER_EMAIL_NEW_WORKSPACE_DAILY_LIMIT: '100000',
    },
  );
  const { app, db, orgId } = kit;
  // More than the free plan allows: what is measured is this server.
  const by = { by: 'capacity', reference: 'CAPACITY-1' };
  const control = app.get(EmailControl);
  const set = { 'provider-daily': 1_000_000, 'provider-monthly': 1_000_000 };
  await control.changePlatform({ action: 'limits', set }, by, async () => 0);
  await control.changePlatform({ action: 'start' }, by, async () => 0);
  const runner = app.get(JobRunner);
  const timed = async (name, work, times = 20) => {
    const taken = [];
    let total;
    for (let run = 0; run < times; run += 1) {
      const from = performance.now();
      total = await work(run);
      taken.push(performance.now() - from);
    }
    taken.sort((one, other) => one - other);
    const at = (share) => taken[Math.floor(share * (taken.length - 1))].toFixed(0).padStart(5);
    print(
      `  ${name.padEnd(42)} median ${at(0.5)}  p95 ${at(0.95)}${total === undefined ? '' : `  found ${total}`}`,
    );
  };

  print('Sending a form, milliseconds:');
  await timed(
    'without a workflow',
    async (run) => void (await kit.respond(`a${run}@example.test`)),
    60,
  );
  const tagId = await kit.tag();
  await kit.active([kit.addTags(tagId)]);
  await timed(
    'with a workflow on',
    async (run) => void (await kit.respond(`b${run}@example.test`)),
    60,
  );
  await kit.work();

  // A long history: 20 workflows, 10 forms, a few in a hundred failed.
  const example = await db.workflowRuns.findOne({ orgId });
  const workflows = Array.from({ length: 20 }, () => randomUUID());
  const forms = Array.from({ length: 10 }, () => randomUUID());
  for (let from = 0; from < runs; from += 10_000) {
    await db.workflowRuns.insertMany(
      Array.from({ length: Math.min(10_000, runs - from) }, (_, offset) => {
        const index = from + offset;
        const createdAt = new Date(Date.now() - index * 60_000);
        const status = index % 40 === 0 ? 'failed' : 'succeeded';
        return {
          ...example,
          _id: randomUUID(),
          workflowId: workflows[index % workflows.length],
          formId: forms[index % forms.length],
          subjectId: randomUUID(),
          status,
          createdAt,
          occurredAt: createdAt,
          updatedAt: createdAt,
        };
      }),
      { ordered: false },
    );
  }
  const day = (offset) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
  const search = (query) => async () => {
    const { total, capped } = await kit.runs(query);
    return `${total}${capped ? '+' : ''}`;
  };
  print(`Execution history of ${runs}, milliseconds:`);
  await timed('first page', search({}));
  await timed('page 400 of 25', search({ page: 400 }));
  await timed('one workflow', search({ workflowId: workflows[3] }));
  await timed('one workflow, failed', search({ workflowId: workflows[0], status: 'failed' }));
  await timed('failed, any workflow', search({ status: 'failed' }));
  await timed('one form, one week', search({ formId: forms[2], from: day(7), to: day(0) }));
  await timed('one action, nothing found', search({ action: 'email.confirmation' }));
  await timed('one person’s address', search({ email: 'b1@example.test' }));
  await timed('list of workflows', async () => {
    const page = await kit.ok('GET', '/workflows');
    return page.total;
  });

  const burst = async (count, name) => {
    const ids = [];
    for (let index = 0; index < count; index += 1) {
      ids.push(await kit.respond(`${name}${index}@example.test`));
    }
    return ids;
  };
  /** Runs jobs until those of these types are done, and says how long that took. */
  const drain = async (types) => {
    const from = performance.now();
    while (
      (await db.jobs.countDocuments({
        orgId,
        type: { $in: types },
        status: { $in: ['pending', 'running'] },
      })) > 0
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return (performance.now() - from) / 1000;
  };
  const others = ['automation.follow', 'contacts.sync', tagJob];
  const clearLimits = () => db.rateLimits.deleteMany({});

  await clearLimits();
  await burst(responses, 'tagged');
  runner.start();
  const alone = await drain(others);
  await runner.stop();
  print(
    `${responses} responses followed, made contacts and tagged in ${alone.toFixed(1)} s, ` +
      `${concurrency} jobs at once (${(responses / alone).toFixed(0)} a second).`,
  );

  // The same again while the email provider is slow and emails are waiting for it.
  await kit.active([
    {
      id: randomUUID(),
      type: 'email.confirmation',
      fromName: null,
      subject: 'Received',
      message: 'Thank you.',
      link: null,
      replyToId: null,
    },
  ]);
  await clearLimits();
  await burst(responses, 'emailed');
  answerAfterMs = slowMs;
  runner.start();
  const beside = await drain(others);
  const during = sent;
  print(
    `The same while each email takes ${slowMs / 1000} s to hand over: ${beside.toFixed(1)} s ` +
      `(${(responses / beside).toFixed(0)} a second), with ${during} emails sent meanwhile.`,
  );
  await runner.stop();
  const failed = await db.jobs.countDocuments({ orgId, status: 'failed' });
  const tagged = await db.contacts.countDocuments({ orgId, tagIds: tagId });
  print(`${tagged} contacts tagged; ${failed} jobs failed.`);
} finally {
  for (const close of closers) {
    await close();
  }
  const client = new MongoClient(uri);
  await client.db(database).dropDatabase();
  await client.db(`${database}_ledger`).dropDatabase();
  await client.close();
}
