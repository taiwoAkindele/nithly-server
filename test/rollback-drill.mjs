/**
 * Earlier releases on a database this version has upgraded: what a rollback, or a deployment
 * under way, really does. Not part of the test suite:
 *
 *   MONGODB_URI=<disposable replica set on this machine> \
 *     node test/rollback-drill.mjs <a built checkout of an earlier release> [another...]
 *
 * This version deletes a response, takes an opt-out, sends a confirmation and leaves one waiting.
 * Then each earlier release runs on the same database, with its own code, while this one goes on.
 * It deletes, unsubscribes and collects in ways a restore would undo, so it must do nothing at
 * all: no form, no sign-up, no job, no email, no change to a customer's record. The provider is a
 * stand-in: no email leaves this machine.
 *
 * Releases from before recovery mode existed don't know the mark that stops these. Only a
 * database user of its own for the newer release keeps them out (docs/deployment.md).
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';
import { LedgerRepository } from '../dist/platform/safety/ledger.repository.js';

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
}
const print = (text) => process.stdout.write(`${text}\n`);
const confirmations = 'confirmations@mail.example.test';
const by = { by: 'drill', reference: 'DRILL-2' };
const sent = [];
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input) !== 'https://api.resend.com/emails') {
    return real(input, init);
  }
  sent.push(JSON.parse(init.body).from);
  return Response.json({ id: randomUUID() });
};
const confirmed = () => sent.filter((from) => from.includes(confirmations)).length;

const settings = (database) => ({
  MONGODB_DATABASE: database,
  LEDGER_MONGODB_URI: uri,
  LEDGER_MONGODB_DATABASE: `${database}_ledger`,
  LEDGER_SECRET: 'ef'.repeat(32),
  LEDGER_OPT_OUTS: 'on',
  AUTH_MAIL_TRANSPORT: 'resend',
  RESEND_API_KEY: 'synthetic',
  AUTH_EMAIL_FROM: 'Nithly <account@mail.example.test>',
  CUSTOMER_EMAIL_TRANSPORT: 'resend',
  CUSTOMER_EMAIL_FROM: confirmations,
  CUSTOMER_RESEND_API_KEY: 'synthetic',
  CUSTOMER_RESEND_WEBHOOK_SECRET: `whsec_${'c3ludGhldGlj'.repeat(3)}`,
  CUSTOMER_EMAIL_SECRET: 'ab'.repeat(32),
  CUSTOMER_EMAIL_PER_SECOND: '1000',
});

/** A workspace of its own, made and run by the code of one checkout. */
const run = async (directory, database) => {
  const from = (path) => import(pathToFileURL(resolve(directory, path)).href);
  const { startAutomation } = await from('test/automation-fixture.mjs');
  const messaging = await from('dist/modules/messaging/index.js');
  const { JobRunner } = await from('dist/platform/jobs/job-runner.js');
  const closers = [];
  const kit = await startAutomation(
    { after: (close) => closers.unshift(close) },
    settings(database),
  );
  const action = {
    id: randomUUID(),
    type: 'email.confirmation',
    subject: 'We have your message',
    message: 'Thank you.',
    link: null,
    replyToId: null,
  };
  const actionsOf = async (response, orgId = kit.orgId) =>
    (await kit.db.workflowRuns.findOne({ orgId, subjectId: response }))?.actions.map(
      ({ type, status, reason }) => [type, status, reason ?? null],
    );
  return {
    ...kit,
    actionsOf,
    control: kit.app.get(messaging.EmailControl),
    turnOn: async () => kit.active([action, kit.addTags(await kit.tag())]),
    /** Whatever is due, for any workspace, as a server does. */
    everything: async () => {
      for (let round = 0; round < 6; round += 1) {
        await kit.db.jobs.updateMany({ status: 'pending' }, { $set: { nextRunAt: new Date() } });
        await kit.app.get(JobRunner).runOnce({});
      }
    },
    close: async () => {
      for (const close of closers) {
        await close();
      }
    },
  };
};
const someone = () => `person-${randomUUID()}@example.test`;

/** In a process of its own: an earlier release, started as a rollback would. */
const earlier = async (directory, database, { orgId, publicId, formId }) => {
  const from = (path) => import(pathToFileURL(resolve(directory, path)).href);
  const { startApiFixture, appOrigin, publicOrigin } = await from('test/api-fixture.mjs');
  const { JobRunner } = await from('dist/platform/jobs/job-runner.js');
  const closers = [];
  try {
    const kit = await startApiFixture(
      { after: (close) => closers.unshift(close) },
      { ...settings(database), JOB_RUNNER: 'on' },
    );
    const dashboard = { host: new URL(appOrigin).host, headers: { Origin: appOrigin } };
    const { db } = kit;
    const count = async () => ({
      submissions: await db.submissions.countDocuments({ orgId }),
      waiting: await db.jobs.countDocuments({ status: 'pending' }),
      audited: await db.auditEvents.countDocuments({}),
    });
    await db.jobs.updateMany({ status: 'pending' }, { $set: { nextRunAt: new Date() } });
    const before = await count();
    await kit.app.get(JobRunner).runOnce({});
    const answers = {
      form: await kit.send(`/f/${publicId}`, { method: 'GET' }),
      response: await kit.send(`/f/${publicId}`, {
        body: 'synthetic=1',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: publicOrigin },
      }),
      registration: await kit.send('/api/v1/auth/password/registration', {
        ...dashboard,
        body: { email: someone() },
      }),
      deletion: await kit.send(`/api/v1/organizations/${orgId}/forms/${formId}/submissions/x`, {
        ...dashboard,
        method: 'DELETE',
      }),
    };
    const found = {
      statuses: Object.fromEntries(
        Object.entries(answers).map(([name, { status }]) => [name, status]),
      ),
      changed: JSON.stringify(before) !== JSON.stringify(await count()),
      emails: sent.length,
    };
    process.stdout.write(`RESULT ${JSON.stringify(found)}\n`);
  } finally {
    for (const close of closers) {
      await close();
    }
  }
};

const [first, ...others] = process.argv.slice(2);
if (first === '--earlier') {
  const [directory, database, about] = others;
  await earlier(directory, database, JSON.parse(about));
} else {
  assert.ok(first, 'Name the directory of at least one earlier release, built.');
  const database = `nithly_rollback_${randomUUID().slice(0, 8)}`;
  const here = fileURLToPath(new URL('..', import.meta.url));
  let kit;
  try {
    kit = await run(here, database);
    await kit.control.changePlatform({ action: 'start' }, by, async () => 0);
    await kit.turnOn();
    const response = await kit.respond(someone());
    await kit.work();
    assert.deepEqual(
      (await kit.actionsOf(response)).map(([, status]) => status),
      ['done', 'done'],
    );
    print(`This version: ${confirmed()} confirmation sent, contact tagged.`);
    const deleted = await kit.respond(someone());
    const path = `/forms/${kit.site.formId}/submissions/${deleted}`;
    assert.equal((await kit.call('DELETE', path)).status, 200);
    const ledgerState = async () =>
      kit.app.get(LedgerRepository).deployments.findOne({ _id: 'deployment' });
    for (const directory of [first, ...others]) {
      const waiting = await kit.respond(someone());
      const about = { orgId: kit.orgId, publicId: kit.site.publicId, formId: kit.site.formId };
      const output = await new Promise((done, failed) => {
        execFile(
          process.execPath,
          [fileURLToPath(import.meta.url), '--earlier', directory, database].concat(
            JSON.stringify(about),
          ),
          { env: process.env, timeout: 120_000 },
          (error, stdout, stderr) =>
            error ? failed(new Error(`${stdout}\n${stderr}`)) : done(stdout),
        );
      });
      const result = JSON.parse(/^RESULT (.*)$/m.exec(output)?.[1] ?? 'null');
      print(`${directory}:\n  ${JSON.stringify(result)}`);
      assert.deepEqual(result, {
        statuses: { form: 503, response: 503, registration: 503, deletion: 503 },
        changed: false,
        emails: 0,
      });
      assert.equal((await ledgerState()).recovery, undefined, 'it stopped this version too');
      assert.equal(await kit.db.submissions.countDocuments({ _id: deleted }), 0);

      // This version goes on where it was, beside it or after it.
      const next = await kit.respond(someone());
      const before = confirmed();
      await kit.work();
      await kit.everything();
      assert.deepEqual(
        (await kit.actionsOf(next)).map(([, status]) => status),
        ['done', 'done'],
      );
      const left = await kit.actionsOf(waiting);
      print(`  then this version: ${confirmed() - before} sent; what waited: ${left.join(' | ')}`);
    }
    print('Earlier releases did nothing, and this version went on.');
  } finally {
    await kit?.close();
    const client = await new MongoClient(uri).connect();
    await client.db(database).dropDatabase();
    await client.db(`${database}_ledger`).dropDatabase();
    await client.close();
  }
}
