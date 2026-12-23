import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { describeError, Logger } from '../dist/platform/logging/logger.js';
import { startupFailure } from '../dist/platform/logging/startup.js';
import { ConfigError } from '../dist/config/config.js';
import { MigrationError } from '../dist/database/migrations.js';

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const run = promisify(execFile);
const secret = 'synthetic-secret-value-4417';

/** Starts the real entry point with only the given environment, and reads what it reported. */
const start = async (env, timeout = 30_000) => {
  const result = await run(process.execPath, [main], {
    env: { PATH: process.env.PATH, ...env },
    timeout,
  }).then(
    (done) => ({ code: 0, ...done }),
    (failed) => ({ code: failed.code, stdout: failed.stdout, stderr: failed.stderr }),
  );
  const output = `${result.stdout}${result.stderr}`;
  const lines = output
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    code: result.code,
    output,
    failure: lines.find(({ event }) => event === 'startup_failed'),
  };
};

test('invalid configuration stops startup, naming the variables only', async () => {
  const { code, output, failure } = await start({
    APP_ORIGIN: 'http://app.acme.example',
    MONGODB_URI: `mongodb://admin:${secret}@db.acme.example/`,
    MONGODB_DATABASE: 'acme',
    AUTH_CODE_SECRET: secret,
  });
  assert.equal(code, 1);
  assert.equal(failure.reason, 'config_invalid');
  assert.deepEqual(failure.keys, ['AUTH_CODE_SECRET']);
  assert.ok(!output.includes(secret) && !output.includes('admin'), output);
});

test('an unreachable database is reported without its address or credentials', async () => {
  // A closed port on this machine: refused at once.
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const { code, output, failure } = await start({
    APP_ORIGIN: 'http://127.0.0.1:5173',
    MONGODB_URI: `mongodb://admin:${secret}@127.0.0.1:${port}/?directConnection=true`,
    MONGODB_DATABASE: 'acme',
    JOB_RUNNER: 'off',
  });
  assert.equal(code, 1);
  assert.equal(failure.reason, 'database_unreachable');
  assert.equal(failure.errorClass, 'MongoServerSelectionError');
  for (const forbidden of [secret, 'admin', String(port), '127.0.0.1']) {
    assert.ok(!output.includes(forbidden), `${forbidden} in ${output}`);
  }
});

test('a port already in use is reported as a listener failure', async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  const name = `nithly_startup_${randomUUID().slice(0, 8)}`;
  context.after(async () => {
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.db(name).dropDatabase();
    await client.close();
  });
  const { code, failure } = await start({
    APP_ORIGIN: 'http://127.0.0.1:5173',
    MONGODB_URI: process.env.MONGODB_URI,
    MONGODB_DATABASE: name,
    HOST: '127.0.0.1',
    PORT: String(server.address().port),
    JOB_RUNNER: 'off',
  });
  assert.equal(code, 1);
  assert.equal(failure.reason, 'listen_failed');
  assert.equal(failure.errorCode, 'EADDRINUSE');
});

test('each kind of startup failure has its own reason, and no message', () => {
  const config = startupFailure(new ConfigError(['APP_ORIGIN'], 'APP_ORIGIN must use HTTPS.'));
  assert.equal(config.reason, 'config_invalid');
  const migration = startupFailure(
    new MigrationError('migration_failed', 'x', '0002-thing', [], {
      cause: Object.assign(new Error(`duplicate ${secret}`), { code: 11000 }),
    }),
  );
  assert.deepEqual(
    { reason: migration.reason, migration: migration.migration, errorCode: migration.errorCode },
    { reason: 'migration_failed', migration: '0002-thing', errorCode: 11000 },
  );
  const behind = startupFailure(new MigrationError('schema_behind', 'x', undefined, ['0003-a']));
  assert.deepEqual(behind.keys, ['0003-a']);
  const unknown = startupFailure(new RangeError(`bad value ${secret}`));
  assert.equal(unknown.reason, 'startup_failed');
  assert.equal(unknown.errorClass, 'RangeError');
  assert.ok(!JSON.stringify([config, migration, behind, unknown]).includes(secret));
});

test('the logger keeps only its own fields, and replaces anything that is not a code', () => {
  const lines = [];
  const logger = new Logger('debug', (line) => lines.push(JSON.parse(line)));
  logger.info({
    event: 'request',
    route: '/api/v1/organizations/:orgId',
    requestId: 'person@example.test',
    reason: 'a sentence with spaces',
    hint: `Call 0800 ${secret}`,
    email: 'person@example.test',
    body: { answer: secret },
    status: 200,
  });
  assert.deepEqual(Object.keys(lines[0]).sort(), [
    'event',
    'hint',
    'level',
    'reason',
    'requestId',
    'route',
    'status',
    'time',
  ]);
  assert.equal(lines[0].route, '/api/v1/organizations/:orgId');
  assert.equal(lines[0].requestId, '[redacted]');
  assert.equal(lines[0].reason, '[redacted]');
  assert.equal(lines[0].hint, '[redacted]');
  assert.ok(!JSON.stringify(lines).includes(secret));

  const quiet = [];
  new Logger('warn', (line) => quiet.push(line)).info({ event: 'ignored' });
  new Logger('silent', (line) => quiet.push(line)).error({ event: 'ignored' });
  assert.equal(quiet.length, 0);

  const { stack, errorClass } = describeError(new Error(`message with ${secret}`));
  assert.equal(errorClass, 'Error');
  assert.ok(!stack.join('\n').includes(secret));
});
