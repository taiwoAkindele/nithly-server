/**
 * Earlier releases on a database this version has upgraded: what a rollback, or a deployment
 * under way, really does. Not part of the test suite:
 *
 *   MONGODB_URI=<disposable replica set on this machine> \
 *     node test/rollback-drill.mjs <a built checkout of an earlier release> [another...]
 *
 * This version sends confirmations and leaves one waiting. Then each earlier release runs, with
 * its own code and tests' helpers, while this one goes on. It must sign people up, take responses
 * and tag contacts, and send no confirmation, even when support allows a workspace with its old
 * command. The provider is a stand-in: no email leaves this machine.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';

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

/** A workspace of its own, made and run by the code of one checkout. */
const run = async (directory, database) => {
  const from = (path) => import(pathToFileURL(resolve(directory, path)).href);
  const { startAutomation } = await from('test/automation-fixture.mjs');
  const { appOrigin } = await from('test/api-fixture.mjs');
  const messaging = await from('dist/modules/messaging/index.js');
  const { JobRunner } = await from('dist/platform/jobs/job-runner.js');
  const closers = [];
  const kit = await startAutomation(
    { after: (close) => closers.unshift(close) },
    {
      MONGODB_DATABASE: database,
      LEDGER_MONGODB_URI: uri,
      LEDGER_MONGODB_DATABASE: `${database}_ledger`,
      AUTH_MAIL_TRANSPORT: 'resend',
      RESEND_API_KEY: 'synthetic',
      AUTH_EMAIL_FROM: 'Nithly <account@mail.example.test>',
      CUSTOMER_EMAIL_TRANSPORT: 'resend',
      CUSTOMER_EMAIL_FROM: confirmations,
      CUSTOMER_RESEND_API_KEY: 'synthetic',
      CUSTOMER_RESEND_WEBHOOK_SECRET: `whsec_${'c3ludGhldGlj'.repeat(3)}`,
      CUSTOMER_EMAIL_SECRET: 'ab'.repeat(32),
      CUSTOMER_EMAIL_PER_SECOND: '1000',
    },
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
    register: async () => {
      const before = sent.length;
      const { status } = await kit.send('/api/v1/auth/password/registration', {
        host: new URL(appOrigin).host,
        headers: { Origin: appOrigin },
        body: { email: `person-${randomUUID()}@example.test` },
      });
      return { status, emails: sent.length - before };
    },
    close: async () => {
      for (const close of closers) {
        await close();
      }
    },
  };
};
const someone = () => `person-${randomUUID()}@example.test`;

/** In a process of its own: an earlier release. */
const earlier = async (directory, database, waiting) => {
  const kit = await run(directory, database);
  try {
    // What support would do with that release to let a workspace send.
    await kit.control.changeWorkspace(kit.orgId, { action: 'allow' }, by);
    await kit.turnOn();
    const response = await kit.respond(someone());
    await kit.work();
    // It also picks up what this version left waiting.
    await kit.everything();
    const found = {
      registration: await kit.register(),
      actions: await kit.actionsOf(response),
      left: await kit.actionsOf(waiting.response, waiting.orgId),
      confirmations: confirmed(),
    };
    process.stdout.write(`RESULT ${JSON.stringify(found)}\n`);
  } finally {
    await kit.close();
  }
};

const [first, ...others] = process.argv.slice(2);
if (first === '--earlier') {
  const [directory, database, waiting] = others;
  await earlier(directory, database, JSON.parse(waiting));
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
    for (const directory of [first, ...others]) {
      const waiting = { orgId: kit.orgId, response: await kit.respond(someone()) };
      const output = await new Promise((done, failed) => {
        execFile(
          process.execPath,
          [fileURLToPath(import.meta.url), '--earlier', directory, database].concat(
            JSON.stringify(waiting),
          ),
          { env: process.env, timeout: 120_000 },
          (error, stdout, stderr) =>
            error ? failed(new Error(`${stdout}\n${stderr}`)) : done(stdout),
        );
      });
      const result = JSON.parse(/^RESULT (.*)$/m.exec(output)?.[1] ?? 'null');
      print(`${directory}:\n  ${JSON.stringify(result)}`);
      assert.equal(result.confirmations, 0, 'an earlier release sent a confirmation');
      assert.deepEqual(result.registration, { status: 202, emails: 1 });
      const tagged = (actions) =>
        actions.some(([type, status]) => type === 'contact.add_tags' && status === 'done');
      assert.ok(tagged(result.actions), 'it no longer tags contacts');
      // Because of the pause that this version left for it, not by chance.
      assert.deepEqual(result.actions[0], ['email.confirmation', 'waiting', 'email_paused']);

      // This version goes on where it was, beside it or after it.
      const next = await kit.respond(someone());
      const before = confirmed();
      await kit.work();
      await kit.everything();
      assert.deepEqual(
        (await kit.actionsOf(next)).map(([, status]) => status),
        ['done', 'done'],
      );
      const left = await kit.actionsOf(waiting.response);
      print(`  then this version: ${confirmed() - before} sent; what waited: ${left.join(' | ')}`);
    }
    print('Earlier releases kept working and sent no confirmation.');
  } finally {
    await kit?.close();
    const client = await new MongoClient(uri).connect();
    await client.db(database).dropDatabase();
    await client.db(`${database}_ledger`).dropDatabase();
    await client.close();
  }
}
