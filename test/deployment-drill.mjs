/**
 * A deployment, against real server processes: forms keep being sent while the previous release is
 * replaced by this one. Not part of the test suite:
 *
 *   pnpm build && node test/deployment-drill.mjs <a built checkout of the release in use>
 *
 * It starts a MongoDB container of its own, with users and passwords, and removes it.
 *
 * 1. A new server with a wrong setting stops by itself, and the previous release goes on.
 * 2. A new server is killed in the middle of the migration, and the next one finishes it. Left out
 *    when the release in use has applied it already, as between releases without a migration.
 * 3. Traffic moves to the new server once it is ready, and the previous one is killed. A previous
 *    release from before migration 0017 has to stop by then, and refuses what is sent to it. A
 *    later one goes on beside this one, and refuses nothing.
 * 4. The previous release's database user is removed, and it can't start again.
 * 5. The database password is changed: a server with a new user takes over, the old user goes.
 *
 * Meanwhile clients send responses, through the API and the forms' own pages. Each keeps trying,
 * with the same key or page, until it is answered. In the end each must be there exactly once.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';

const database = 'nithly_deploy_drill';
const ledgerDatabase = `${database}_ledger`;
const print = (text) => process.stdout.write(`${text}\n`);
const secret = () => randomBytes(32).toString('hex');

/** In a process of its own, with the previous release's code: a workspace, a form and a key. */
const prepare = async (directory) => {
  const from = (path) => import(pathToFileURL(resolve(directory, path)).href);
  const { startApiFixture } = await from('test/api-fixture.mjs');
  const closers = [];
  const kit = await startApiFixture(
    { after: (close) => closers.unshift(close) },
    {
      MONGODB_DATABASE: database,
      FORMS_SECRET: process.env.FORMS_SECRET,
      AUTH_CODE_SECRET: process.env.AUTH_CODE_SECRET,
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => name.startsWith('LEDGER_')),
      ),
    },
  );
  const { orgId, publicId, emailKey, endpoint, create } = await kit.website(await kit.workspace());
  // One for each client: a key may send 300 responses in ten minutes.
  const keys = [];
  for (let index = 0; index < 4; index += 1) {
    const made = await create('production', `Drill ${index}`);
    assert.ok(made.status < 300, JSON.stringify(made.body));
    keys.push(made.body.secret);
  }
  const about = { orgId, publicId, emailKey, endpoint, keys };
  process.stdout.write(`RESULT ${JSON.stringify(about)}\n`);
  for (const close of closers) {
    await close();
  }
};

const freePort = () =>
  new Promise((done) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });

const drill = async (previous) => {
  const goesOn = existsSync(resolve(previous, 'dist/migrations/0017-deletion-requests.js'));
  const [migration, indexed] = goesOn
    ? ['0018-consented-visits', 'analytics_closed_visits']
    : ['0017-deletion-requests', 'contacts'];
  const here = fileURLToPath(new URL('..', import.meta.url));
  const container = `nithly-deploy-drill-${randomUUID().slice(0, 8)}`;
  const mongoPort = await freePort();
  const docker = (...command) => execFileSync('docker', command, { stdio: 'pipe' }).toString();
  const servers = new Set();
  let root;
  let sending = true;
  try {
    // Users count only with authentication on, which a replica set needs a key file for.
    docker(
      ...['run', '-d', '--rm', '--name', container, '-p', `127.0.0.1:${mongoPort}:27017`],
      ...['--memory', '1500m', '--tmpfs', '/data/db:rw,size=1g', '--entrypoint', 'bash'],
      ...['mongo:8.0', '-c'],
      'head -c 512 /dev/urandom | base64 -w 0 > /tmp/key && chmod 400 /tmp/key && ' +
        'exec mongod --replSet rs0 --keyFile /tmp/key --bind_ip_all ' +
        '--setParameter enableTestCommands=1',
    );
    const rootPassword = randomBytes(16).toString('hex');
    const shell = (script) => docker('exec', container, 'mongosh', '--quiet', '--eval', script);
    for (let attempt = 0; ; attempt += 1) {
      try {
        shell('rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]}).ok');
        break;
      } catch (error) {
        assert.ok(attempt < 30, `MongoDB didn’t start: ${error}`);
        await sleep(1_000);
      }
    }
    shell(
      'while (!db.hello().isWritablePrimary) { sleep(200); } ' +
        `db.getSiblingDB("admin").createUser({user:"root",pwd:"${rootPassword}",roles:["root"]})`,
    );
    const uriOf = (user, password) =>
      `mongodb://${user}:${password}@127.0.0.1:${mongoPort}/?replicaSet=rs0&directConnection=true&authSource=admin`;
    root = await new MongoClient(uriOf('root', rootPassword)).connect();
    const db = root.db(database);
    const addUser = async (user) => {
      const password = randomBytes(16).toString('hex');
      const roles = [database, ledgerDatabase].flatMap((name) => [
        { role: 'readWrite', db: name },
        { role: 'dbAdmin', db: name },
      ]);
      await root.db('admin').command({ createUser: user, pwd: password, roles });
      return uriOf(user, password);
    };
    const dropUser = (user) => root.db('admin').command({ dropUser: user });

    const common = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      LOG_LEVEL: 'info',
      APP_ORIGIN: 'http://127.0.0.1:5173',
      PUBLIC_ORIGIN: 'http://forms.nithly.localhost:3001',
      HOST: '127.0.0.1',
      TRUST_PROXY: 'loopback',
      JOB_RUNNER: 'on',
      JOB_POLL_MS: '200',
      MONGODB_DATABASE: database,
      FORMS_SECRET: secret(),
      AUTH_CODE_SECRET: secret(),
    };
    const start = async (directory, environment) => {
      const port = await freePort();
      const child = spawn(process.execPath, [resolve(directory, 'dist/main.js')], {
        env: { ...common, ...environment, PORT: String(port) },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const events = [];
      let rest = '';
      child.stdout.on('data', (chunk) => {
        const lines = (rest + chunk).split('\n');
        rest = lines.pop();
        events.push(...lines.filter(Boolean).map((line) => JSON.parse(line)));
      });
      const server = { child, port, events, code: undefined };
      server.gone = new Promise((done) =>
        child.once('exit', (code) => {
          server.code = code ?? 'killed';
          servers.delete(server);
          done();
        }),
      );
      servers.add(server);
      return server;
    };
    /** At once, as when a machine fails: harder than a host's own shutdown. */
    const kill = async (server) => {
      server.child.kill('SIGKILL');
      await server.gone;
    };
    const send = (port, path, { method = 'POST', body, headers } = {}) =>
      new Promise((done, failed) => {
        const outgoing = request(
          { host: '127.0.0.1', port, path, method, headers, timeout: 15_000 },
          (response) => {
            const chunks = [];
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () =>
              done({ status: response.statusCode, text: Buffer.concat(chunks).toString() }),
            );
            response.on('error', failed);
          },
        );
        outgoing.on('timeout', () => outgoing.destroy(new Error('timeout')));
        outgoing.on('error', failed);
        outgoing.end(body);
      });
    const isReady = ({ port }) =>
      send(port, '/api/v1/health/ready', { method: 'GET', headers: { Host: '127.0.0.1:5173' } })
        .then(({ status }) => status === 200)
        .catch(() => false);
    const until = async (what, check, seconds = 120) => {
      const end = Date.now() + seconds * 1_000;
      while (!(await check())) {
        assert.ok(Date.now() < end, `Not within ${seconds} seconds: ${what}`);
        await sleep(50);
      }
    };
    const ready = (server) =>
      until('the server is ready', async () => {
        assert.equal(server.code, undefined, JSON.stringify(server.events.slice(-3)));
        return isReady(server);
      });

    const ledgerSecret = secret();
    const ledgerAt = (uri) => ({
      LEDGER_MONGODB_URI: uri,
      LEDGER_MONGODB_DATABASE: ledgerDatabase,
      LEDGER_SECRET: ledgerSecret,
      LEDGER_OPT_OUTS: 'off',
    });
    const first = await addUser('release_before');
    const old = { MONGODB_URI: first, ...(goesOn && ledgerAt(first)) };
    const output = execFileSync(
      process.execPath,
      [fileURLToPath(import.meta.url), '--prepare', previous],
      { env: { ...process.env, ...common, ...old }, stdio: 'pipe' },
    ).toString();
    const form = JSON.parse(/^RESULT (.*)$/m.exec(output)?.[1] ?? 'null');
    assert.ok(form, output);
    const before = await start(previous, old);
    await ready(before);

    /* ------------------------------------------------ what clients do meanwhile */

    /** Where the host's own proxy sends requests now. */
    let target = before;
    const sent = [];
    const answers = [];
    const attempt = async (entry, make) => {
      while (true) {
        const { port } = target;
        entry.attempts += 1;
        const answer = await make(port).catch(() => ({ status: 0, text: '' }));
        answers.push({ at: Date.now(), status: answer.status });
        if (answer.status >= 200 && answer.status < 400) {
          return answer;
        }
        assert.ok([0, 503].includes(answer.status), `${answer.status} ${answer.text}`);
        await sleep(300);
      }
    };
    const from = () => `10.${randomBytes(3).join('.')}`;
    const viaApi = (key) => async () => {
      const email = `api-${randomUUID()}@example.test`;
      const entry = { email, attempts: 0 };
      sent.push(entry);
      const body = JSON.stringify({ answers: { [form.emailKey]: email } });
      const headers = {
        Host: 'forms.nithly.localhost:3001',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Idempotency-Key': randomUUID(),
        Authorization: `Bearer ${key}`,
        'X-Forwarded-For': from(),
      };
      const { text } = await attempt(entry, (port) => send(port, form.endpoint, { body, headers }));
      const answer = JSON.parse(text);
      entry.id = answer.submissionId ?? answer.id;
      assert.ok(entry.id, text);
    };
    const viaPage = async () => {
      const email = `page-${randomUUID()}@example.test`;
      const base = {
        Host: 'forms.nithly.localhost:3001',
        'X-Forwarded-For': from(),
        'User-Agent': 'Mozilla/5.0 (Synthetic Test Browser)',
      };
      const path = `/f/${form.publicId}`;
      const page = await attempt({ attempts: 0 }, (port) =>
        send(port, path, { method: 'GET', headers: base }),
      );
      const token = /name="_token" value="([^"]+)"/.exec(page.text)?.[1];
      assert.ok(token, page.text.slice(0, 300));
      await sleep(400);
      const entry = { email, attempts: 0 };
      sent.push(entry);
      const body = new URLSearchParams({
        _token: token,
        _channel: 'hosted',
        [form.emailKey]: email,
      }).toString();
      const headers = {
        ...base,
        Origin: 'http://forms.nithly.localhost:3001',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      };
      await attempt(entry, (port) => send(port, path, { body, headers }));
      entry.answered = true;
    };
    const client = async (once) => {
      while (sending) {
        await once();
        await sleep(300);
      }
    };
    let failure;
    const clients = Promise.all([...form.keys.map(viaApi), viaPage, viaPage].map(client));
    clients.catch((error) => {
      failure = error;
      sending = false;
    });
    /** A drill without traffic proves nothing. */
    const flowing = async (what) => {
      const already = answers.length;
      await sleep(2_000);
      if (failure) {
        throw failure;
      }
      assert.ok(answers.length > already, `nothing was sent ${what}`);
    };
    const refusedFrom = () => answers.filter(({ status }) => status === 503 || status === 0);
    await flowing('before');
    assert.equal(refusedFrom().length, 0);

    /* ------------------------------------------------ the deployment */

    const second = await addUser('release_two');
    const next = {
      MONGODB_URI: second,
      ...ledgerAt(second),
      BACKUP_MAX_AGE_DAYS: '35',
      ANALYTICS: 'off',
      VISIT_ANALYTICS: 'on',
    };
    const known = await db.collection('schema_migrations').findOne({ _id: migration });
    const migrates = known === null;
    const mistaken = await start(here, { ...next, LEDGER_RETENTION_DAYS: '40' });
    await mistaken.gone;
    assert.equal(mistaken.code, 1);
    const history = () => db.collection('schema_migrations').findOne({ _id: migration });
    assert.deepEqual(await history(), known);
    assert.equal(refusedFrom().length, 0);
    print('1. With a wrong setting the new server stopped, and nothing changed for anyone.');

    const slow = (mode) =>
      root.db('admin').command({
        configureFailPoint: 'failCommand',
        mode,
        ...(mode !== 'off' && {
          data: {
            failCommands: ['createIndexes'],
            namespace: `${database}.${indexed}`,
            blockConnection: true,
            blockTimeMS: 20_000,
          },
        }),
      });
    if (migrates) {
      await slow('alwaysOn');
      const interrupted = await start(here, next);
      const started = (entry) =>
        entry.event === 'migration_started' && entry.migration === migration;
      await until('the migration began', () => {
        assert.equal(interrupted.code, undefined, JSON.stringify(interrupted.events.slice(-3)));
        return interrupted.events.some(started);
      });
      await sleep(1_500);
      await kill(interrupted);
      await slow('off');
      assert.equal((await history()).status, 'running');
    }
    assert.equal(refusedFrom().length, 0, 'the previous release went on');
    const again = Date.now();
    const after = await start(here, next);
    await ready(after);
    const readyAt = Date.now();
    // A host needs a while to notice.
    if (goesOn) {
      await sleep(15_000);
      assert.equal(refusedFrom().length, 0, 'the previous release goes on beside this one');
    } else {
      // The previous release finds out within ten seconds that it must stop, and from then on
      // refuses everything: this is the outage people see.
      await until('the previous release stopped', () => refusedFrom().length > 0, 30);
      await sleep(5_000);
    }
    const noticedMs = goesOn ? 0 : refusedFrom()[0].at - readyAt;
    target = after;
    assert.equal((await history()).status, 'applied');
    assert.equal((await history()).attempts, migrates ? 2 : known.attempts);
    const waited = Math.round((Date.now() - again) / 1_000);
    print(
      migrates
        ? `2. Killed in the middle of the migration; the next server finished it in ${waited} s.`
        : '2. Left out: the release in use has applied every migration already.',
    );

    await sleep(1_500);
    await kill(before);
    await flowing('after the switch');
    const refused = refusedFrom();
    const windowMs = refused.length === 0 ? 0 : refused.at(-1).at - refused[0].at;
    print(
      goesOn
        ? `3. Both releases ran side by side until traffic moved. Requests refused: ${refused.length}.`
        : `3. The previous release refused from ${noticedMs} ms after the new one was ready until traffic moved: ${refused.length} requests, in ${windowMs} ms.`,
    );
    assert.ok(refused.every(({ status }) => status === 503 || status === 0));
    assert.ok(windowMs < 10_000, 'refusals went on after traffic had moved');

    await dropUser('release_before');
    const returned = await start(previous, old);
    await returned.gone;
    assert.equal(returned.code, 1);
    print('4. The previous release can’t start any more: its database user is gone.');

    const settled = answers.length;
    const third = await addUser('release_two_next');
    const rotated = await start(here, { ...next, MONGODB_URI: third, ...ledgerAt(third) });
    await ready(rotated);
    target = rotated;
    await sleep(1_000);
    await kill(after);
    await dropUser('release_two');
    await flowing('after the password changed');
    const during = answers.slice(settled).filter(({ status }) => status === 503 || status === 0);
    print(`5. The password was changed. ${during.length} requests were refused.`);
    const stale = await start(here, next);
    await stale.gone;
    assert.equal(stale.code, 1);

    /* ------------------------------------------------ what became of it */

    sending = false;
    await clients;
    const emails = sent.map(({ email }) => email);
    const { orgId } = form;
    const kept = await db.collection('submissions').find({ orgId }).toArray();
    assert.deepEqual(kept.map(({ email }) => email).sort(), [...emails].sort());
    for (const { id, email } of sent.filter((entry) => entry.id)) {
      assert.equal(kept.find((one) => one._id === id)?.email, email);
    }
    const conversions = await db.collection('conversions').distinct('submissionId', { orgId });
    const accepted = kept.filter(({ status }) => status !== 'spam');
    assert.equal(await db.collection('conversions').countDocuments({ orgId }), conversions.length);
    assert.ok(accepted.every(({ _id }) => conversions.includes(_id)));
    await until(
      'everyone is a contact',
      async () => (await db.collection('contacts').countDocuments({ orgId })) >= accepted.length,
    );
    assert.equal(await db.collection('contacts').countDocuments({ orgId }), accepted.length);
    const repeated = sent.filter(({ attempts }) => attempts > 1).length;
    print(
      `${sent.length} responses, ${repeated} of them sent more than once: each is there exactly once, with one conversion and one contact (${kept.length - accepted.length} spam).`,
    );
    const state = await db.collection('platform_state').findOne({});
    assert.equal(state.stopped, undefined);
    assert.equal(state.minimumRelease, 2);
  } finally {
    sending = false;
    for (const { child } of servers) {
      child.kill('SIGKILL');
    }
    await root?.close();
    try {
      docker('rm', '-f', container);
    } catch {
      // It never started.
    }
  }
};

const [first, second] = process.argv.slice(2);
if (first === '--prepare') {
  await prepare(second);
} else {
  assert.ok(first, 'Name the directory of the release in use, built.');
  await drill(first);
}
