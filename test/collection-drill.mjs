/**
 * The check that analytics is off before and after a rollback (`support:analytics-check`), against
 * real server processes of this release and the one before. Not part of the test suite:
 *
 *   MONGODB_URI=<disposable replica set on this machine> \
 *     node test/collection-drill.mjs <a built checkout of the release before>
 *
 * Each deployment has a database, two servers and one public address, which gives every new
 * connection to the next server, as a host does. Takes about seven minutes: the check listens for
 * six, because a server says only every five that it counts.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { connect, createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { startApiFixture } from './api-fixture.mjs';

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
}
const [before] = process.argv.slice(2);
assert.ok(before, 'Name the directory of the release before this one, built.');
const here = fileURLToPath(new URL('..', import.meta.url));
const print = (text) => process.stdout.write(`${text}\n`);
const listen = (server) =>
  new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done(server.address().port));
  });
const freePort = async () => {
  const server = createServer();
  const port = await listen(server);
  await new Promise((done) => server.close(done));
  return port;
};

/** `answering` get the visitors; `silent` run too, but no connection reaches them. */
const deployment = async ({ name, answering, silent = [], expect, problems }) => {
  const database = `nithly_check_drill_${randomUUID().slice(0, 8)}`;
  const children = [];
  const closers = [];
  const client = await new MongoClient(uri).connect();
  let proxy;
  try {
    let next = 0;
    const ports = [];
    proxy = createServer((incoming) => {
      const outgoing = connect(ports[next % ports.length], '127.0.0.1');
      next += 1;
      incoming.on('error', () => outgoing.destroy()).pipe(outgoing);
      outgoing.on('error', () => incoming.destroy()).pipe(incoming);
    });
    const publicPort = await listen(proxy);
    const settings = {
      ...{ MONGODB_DATABASE: database, PUBLIC_ORIGIN: `http://localhost:${publicPort}` },
      FORMS_SECRET: randomBytes(32).toString('hex'),
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
    };
    // A workspace with a verified website. This server is gone before the check begins.
    const kit = await startApiFixture(
      { after: (close) => closers.unshift(close) },
      { ...settings, VISIT_ANALYTICS: 'off' },
    );
    const { orgId, websiteId } = await kit.website(await kit.workspace());
    for (const close of closers.splice(0)) {
      await close();
    }
    const environment = {
      ...{ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LOG_LEVEL: 'warn' },
      ...{ APP_ORIGIN: 'http://127.0.0.1:5173', HOST: '127.0.0.1', TRUST_PROXY: 'loopback' },
      ...{ JOB_RUNNER: 'off', MONGODB_URI: uri, ...settings },
    };
    const start = async ([directory, visits]) => {
      const port = await freePort();
      const child = spawn(process.execPath, [resolve(directory, 'dist/main.js')], {
        env: { ...environment, PORT: String(port), VISIT_ANALYTICS: visits },
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      children.push(child);
      for (let waited = 0; ; waited += 1) {
        const ready = await new Promise((done) => {
          const probe = connect(port, '127.0.0.1', () => done(true) || probe.destroy());
          probe.on('error', () => done(false));
        });
        if (ready) {
          return port;
        }
        assert.ok(child.exitCode === null && waited < 300, `${name}: a server didn’t start`);
        await sleep(200);
      }
    };
    ports.push(...(await Promise.all(answering.map(start))));
    await Promise.all(silent.map(start));
    const { code, stdout, stderr } = await new Promise((done) => {
      execFile(
        process.execPath,
        [
          resolve(here, 'dist/scripts/analytics-check.js'),
          ...['--workspace', orgId, '--website', websiteId, '--expect', expect],
        ],
        { env: { ...environment, VISIT_ANALYTICS: 'off' }, timeout: 480_000 },
        (error, out, err) => done({ code: error ? error.code : 0, stdout: out, stderr: err }),
      );
    });
    const result = JSON.parse(stdout || 'null');
    assert.ok(result, `${name}: ${stderr}`);
    print(`${name}: ${JSON.stringify({ code, ...result, website: undefined })}`);
    assert.deepEqual([code, result.problems], [problems.length > 0 ? 1 : 0, problems], name);
    assert.equal(await client.db(database).collection('analytics_sessions').countDocuments(), 0);
  } finally {
    for (const child of children) {
      child.kill('SIGKILL');
    }
    for (const close of closers) {
      await close();
    }
    proxy?.close();
    await client.db(database).dropDatabase();
    await client.close();
  }
};

const off = 'off';
const outcomes = await Promise.allSettled(
  [
    {
      ...{ name: 'This release, on', expect: 'on', problems: [] },
      answering: [
        [here, 'on'],
        [here, 'on'],
      ],
    },
    {
      ...{ name: 'This release, off', expect: off, problems: [] },
      answering: [
        [here, off],
        [here, off],
      ],
    },
    {
      ...{ name: 'The release before, off', expect: off, problems: [] },
      answering: [
        [before, off],
        [before, off],
      ],
    },
    {
      ...{ name: 'Off, while an old server that no connection reaches still counts', expect: off },
      ...{ answering: [[here, off]], silent: [[before, 'on']] },
      problems: ['a_server_still_counts'],
    },
  ].map(deployment),
);
for (const { reason } of outcomes.filter(({ status }) => status === 'rejected')) {
  process.exitCode = 1;
  print(`FAILED ${reason?.stack ?? reason}`);
}
print(process.exitCode ? 'Failed.' : 'Passed.');
