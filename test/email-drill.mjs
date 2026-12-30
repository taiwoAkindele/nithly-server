/**
 * Two drills against real server processes and a real backup. Not part of the test suite:
 *
 *   pnpm build && MONGODB_URI=<disposable replica set on this machine> \
 *     MONGO_CONTAINER=<its Docker container> node test/email-drill.mjs
 *
 * 1. Servers are killed while the email provider is answering, and others take over.
 * 2. A backup is taken with mongodump, more happens, and the database is put back as
 *    docs/runbooks/customer-email.md says.
 *
 * After each, nobody may have been emailed twice. The provider is a stand-in on this machine: no
 * email leaves it. It works in a database of its own, which it removes.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { startAutomation } from './automation-fixture.mjs';

const uri = process.env.MONGODB_URI ?? '';
const container = process.env.MONGO_CONTAINER ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri) || !container) {
  throw new Error('Set MONGODB_URI and MONGO_CONTAINER to a disposable MongoDB on this machine.');
}
const database = `nithly_drill_${randomUUID().slice(0, 8)}`;
const print = (text) => process.stdout.write(`${text}\n`);
const file = (path) => fileURLToPath(new URL(path, import.meta.url));

/** Keeps the real provider's promise: one email per idempotency key. */
const sent = new Map();
let calls = 0;
let answerAfterMs = 0;
const provider = createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', async () => {
    calls += 1;
    const key = request.headers['idempotency-key'];
    const { to } = JSON.parse(Buffer.concat(chunks).toString());
    // Accepted now, answered later: a server killed in between never hears of it.
    const known = sent.get(key) ?? { id: randomUUID(), to: to[0], requests: 0 };
    known.requests += 1;
    sent.set(key, known);
    await sleep(answerAfterMs);
    response.setHeader('Content-Type', 'application/json').end(JSON.stringify({ id: known.id }));
  });
});
await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
const stand = `http://127.0.0.1:${provider.address().port}/`;
/** Loaded before the server: what it would send to the provider goes to the stand-in. */
const redirect = `data:text/javascript,${encodeURIComponent(
  `const real = globalThis.fetch;
   globalThis.fetch = (url, init) =>
     real(String(url) === 'https://api.resend.com/emails' ? '${stand}' : url, init);`,
)}`;

const settings = {
  LOG_LEVEL: 'warn',
  MONGODB_URI: uri,
  MONGODB_DATABASE: database,
  AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
  FORMS_SECRET: randomBytes(32).toString('hex'),
  CUSTOMER_EMAIL_TRANSPORT: 'resend',
  CUSTOMER_EMAIL_FROM: 'confirmations@mail.example.test',
  CUSTOMER_RESEND_API_KEY: 'synthetic',
  CUSTOMER_RESEND_WEBHOOK_SECRET: `whsec_${randomBytes(24).toString('base64')}`,
  CUSTOMER_EMAIL_SECRET: randomBytes(32).toString('hex'),
  CUSTOMER_EMAIL_DAILY_LIMIT: '1000',
  CUSTOMER_EMAIL_MONTHLY_LIMIT: '10000',
};
const environment = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  APP_ORIGIN: 'http://127.0.0.1:5173',
  PUBLIC_ORIGIN: 'http://forms.nithly.localhost:3001',
  HOST: '127.0.0.1',
  PORT: '0',
  ...settings,
};
const servers = new Set();
/** The real entry point, in a process of its own, running jobs. */
const startServer = () => {
  const child = spawn(process.execPath, ['--import', redirect, file('../dist/main.js')], {
    env: { ...environment, JOB_RUNNER: 'on', JOB_POLL_MS: '200' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  servers.add(child);
  return child;
};
/** Not a shutdown: the process is gone at once, as when a machine fails. */
const kill = async (child) => {
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
  servers.delete(child);
};
const support = (...options) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        file('../dist/scripts/email-sending.js'),
        ...options,
        '--apply',
        '--confirm',
        database,
      ].concat(['--operator', 'drill', '--reference', 'DRILL-1']),
      { env: environment },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }),
    );
  });
const until = async (what, check, seconds = 150) => {
  const end = Date.now() + seconds * 1000;
  while (!(await check())) {
    if (Date.now() > end) {
      throw new Error(`Not within ${seconds} seconds: ${what}`);
    }
    await sleep(200);
  }
};
/** Addresses emailed more than once, whichever emails they were. */
const twice = () => {
  const seen = new Map();
  for (const { to } of sent.values()) {
    seen.set(to, (seen.get(to) ?? 0) + 1);
  }
  return [...seen].filter(([, count]) => count > 1).map(([to]) => to);
};

const closers = [];
try {
  const kit = await startAutomation({ after: (close) => closers.push(close) }, settings);
  const { db, orgId } = kit;
  const allowed = await support('--workspace', orgId, '--action', 'allow');
  assert.equal(allowed.code, 0, allowed.output);
  await kit.active([
    {
      id: randomUUID(),
      type: 'email.confirmation',
      subject: 'We have your message',
      message: 'Thank you.',
      link: null,
      replyToId: null,
    },
  ]);
  const respond = async (count) => {
    const ids = [];
    for (let index = 0; index < count; index += 1) {
      ids.push(await kit.respond(`person-${randomUUID()}@example.test`));
    }
    return ids;
  };
  const results = async (ids) => {
    const runs = await db.workflowRuns.find({ orgId, subjectId: { $in: ids } }).toArray();
    return runs.map(({ status, actions: [action] }) =>
      [status, action.status, action.reason].filter(Boolean).join(' '),
    );
  };
  const settled = async (ids) => {
    const found = await results(ids);
    return found.length === ids.length && found.every((result) => !result.startsWith('waiting'));
  };
  const count = (list) =>
    Object.entries(Object.groupBy(list, (item) => item))
      .map(([item, { length }]) => `${length} ${item}`)
      .join(', ');

  print('1. Servers killed while the provider answers');
  answerAfterMs = 1_500;
  const first = [startServer(), startServer()];
  const people = await respond(20);
  await until('emails under way', () => sent.size >= 6);
  await Promise.all(first.map(kill));
  const known = await db.emailMessages.countDocuments({ orgId, status: 'sent' });
  print(`   killed: the provider had ${sent.size}, the database knew of ${known}`);
  assert.ok(known < sent.size, 'nothing was under way: the drill proved nothing');
  answerAfterMs = 0;
  let server = startServer();
  await until('every response settled', () => settled(people));
  const repeats = [...sent.values()].filter(({ requests }) => requests > 1).length;
  print(`   after another took over: ${count(await results(people))}`);
  print(
    `   ${sent.size} emails for ${people.length} people; ${repeats} asked for again, none sent`,
  );
  assert.equal(sent.size, people.length);
  assert.deepEqual(twice(), []);
  assert.ok(repeats > 0);

  print('2. A backup restored');
  // One form's burst limit would otherwise make the later ones wait ten minutes.
  await db.rateLimits.deleteMany({});
  await kill(server);
  // Accepted before the backup, and emailed only after it: what a restore would send again.
  const caught = await respond(6);
  const docker = (...command) =>
    execFileSync('docker', ['exec', container, ...command], {
      stdio: 'pipe',
    });
  const archive = `/tmp/${database}.gz`;
  docker('mongodump', `--db=${database}`, `--archive=${archive}`, '--gzip', '--quiet');
  server = startServer();
  await until('those emailed', () => settled(caught));
  const lost = await respond(4);
  await until('later ones emailed', () => settled(lost));
  const before = { emails: sent.size, calls };
  print(`   after the backup, ${before.emails - people.length} more were emailed`);

  await kill(server);
  const client = await new MongoClient(uri).connect();
  await client.db(database).dropDatabase();
  await client.close();
  docker('mongorestore', `--archive=${archive}`, '--gzip', '--quiet');
  docker('rm', archive);
  print(
    `   restored: ${count(await results(caught)) || 'nothing begun'} for the 6 caught in between`,
  );

  const paused = await support('--action', 'restored');
  assert.equal(paused.code, 0, paused.output);
  server = startServer();
  await until('what came before settled', () => settled(caught));
  print(`   reconciled: ${count(await results(caught))}`);
  assert.deepEqual({ emails: sent.size, calls }, before, 'the provider was asked for something');
  const now = await respond(3);
  await sleep(3_000);
  assert.equal(sent.size, before.emails, 'emails left while they were paused');
  const resumed = await support('--action', 'resume');
  assert.equal(resumed.code, 0, resumed.output);
  await db.jobs.updateMany({ orgId, status: 'pending' }, { $set: { nextRunAt: new Date() } });
  await until('new responses emailed', () => settled(now));
  print(`   resumed: ${count(await results(now))} for 3 new responses`);
  assert.equal(sent.size, before.emails + now.length);
  assert.deepEqual(twice(), []);
  print('Nobody was emailed twice.');
} finally {
  await Promise.all([...servers].map(kill));
  for (const close of closers) {
    await close();
  }
  provider.closeAllConnections();
  provider.close();
  const client = await new MongoClient(uri).connect();
  await client.db(database).dropDatabase();
  await client.close();
}
