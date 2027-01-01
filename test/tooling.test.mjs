import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { workspaceFixture } from './workspace-fixture.mjs';

/**
 * Support and maintenance scripts, run as they are in production (separate processes) against a
 * database of this test's own. A dry run must change nothing at all: no records, no jobs claimed
 * or scheduled, no email. The database's hash before and after proves it.
 */
const run = promisify(execFile);
const script = (name) => fileURLToPath(new URL(`../dist/scripts/${name}.js`, import.meta.url));

const setup = async (context) => {
  assert.ok(process.env.MONGODB_URI, 'Set MONGODB_URI to an isolated test replica set.');
  const name = `nithly_tooling_${randomUUID().slice(0, 8)}`;
  const env = {
    PATH: process.env.PATH,
    APP_ORIGIN: 'http://127.0.0.1:5173',
    MONGODB_URI: process.env.MONGODB_URI,
    MONGODB_DATABASE: name,
    // Even if asked to, tools never run jobs or send mail.
    JOB_RUNNER: 'on',
    NOTIFICATION_EMAIL: 'on',
    AUTH_MAIL_TRANSPORT: 'mailpit',
    AUTH_MAILPIT_URL: 'http://127.0.0.1:9',
    AUTH_CODE_SECRET: 'd'.repeat(64),
    AUTH_EMAIL_FROM: 'team@example.test',
  };
  // The application creates and migrates the database, as a deployment would.
  const app = await createApp(readConfig({ ...env, LOG_LEVEL: 'silent', JOB_RUNNER: 'off' }));
  const db = databaseOf(app);
  const orgId = randomUUID();
  const ownerId = randomUUID();
  await workspaceFixture(db, { orgId, ownerId });
  const websiteId = randomUUID();
  await db.websites.insertOne({
    ...{ _id: websiteId, orgId, name: 'Synthetic website', status: 'active', revision: 1 },
    ...{ operationId: randomUUID(), createdAt: new Date(), updatedAt: new Date() },
  });
  await db.analyticsPageViews.insertOne({
    ...{ _id: randomUUID(), orgId, websiteId, path: '/reset/synthetic-secret' },
    ...{ environmentId: randomUUID(), sessionId: randomUUID(), eventId: randomUUID() },
    ...{ environment: 'production', at: new Date(), kind: 'page' },
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  // A due job: a tool that started the job runner would claim it.
  await db.jobs.insertOne({
    _id: randomUUID(),
    key: `tooling-probe:${orgId}`,
    type: 'submission.notify',
    orgId,
    payload: { submissionId: randomUUID() },
    status: 'pending',
    attempts: 0,
    maxAttempts: 5,
    nextRunAt: new Date(0),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  // A delivery whose response is gone: what clean-deliveries looks for.
  await db.notificationDeliveries.insertOne({
    _id: randomUUID(),
    orgId,
    formId: randomUUID(),
    submissionId: randomUUID(),
    userId: ownerId,
    test: false,
    status: 'sent',
    attempts: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await app.close();

  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const raw = client.db(name);
  context.after(async () => {
    await raw.dropDatabase();
    await client.db(`${name}_ledger`).dropDatabase();
    await client.close();
  });
  const hash = async () => (await raw.command({ dbHash: 1 })).md5;
  const tool = async (name, args, extra = {}, input = '') => {
    const running = run(process.execPath, [script(name), ...args], {
      env: { ...env, ...extra },
      timeout: 30_000,
    });
    running.child.stdin.end(input);
    const result = await running.then(
      (done) => ({ code: 0, ...done }),
      (failed) => ({ code: failed.code, stdout: failed.stdout, stderr: failed.stderr }),
    );
    return result;
  };
  return { name, raw, orgId, websiteId, hash, tool };
};

test('every dry run names its target and changes nothing', async (context) => {
  const { name, orgId, websiteId, hash, tool } = await setup(context);
  const before = await hash();
  const scripts = [
    ['clean-deliveries', ['--operator', 'staff-1']],
    ['migrate-collection', ['--operator', 'staff-1']],
    [
      'approve-collection',
      [
        '--workspace',
        orgId,
        '--action',
        'flag',
        '--reason',
        'support_flag',
        '--reference',
        'T-1',
        '--operator',
        'staff-1',
      ],
    ],
    [
      'recover-domain',
      [
        '--hostname',
        'shop.example.test',
        '--website',
        randomUUID(),
        '--reference',
        'T-1',
        '--operator',
        'staff-1',
      ],
    ],
    ['analytics-limit', ['--workspace', orgId, '--events', '5000']],
    [
      'analytics-paths',
      ['--workspace', orgId, '--website', websiteId, '--operator', 'staff-1', '--reference', 'T-1'],
    ],
    ['email-sending', []],
    ['email-sending', ['--workspace', orgId]],
    [
      'email-sending',
      ['--action', 'pause', '--reason', 'drill', '--operator', 'staff-1', '--reference', 'T-1'],
    ],
    ['jobs', []],
    ['jobs', ['--retry-failed', 'submission.notify']],
    ['db', ['status']],
    ['db', ['migrate']],
  ];
  // Together: none of them may change anything, so none can hide what another one did.
  const results = await Promise.all(
    scripts.map(async ([script, args]) => ({ script, args, ...(await tool(script, args)) })),
  );
  assert.equal(await hash(), before, 'a dry run changed the database');
  for (const { script, args, code, stdout, stderr } of results) {
    const label = `${script} ${args.join(' ')}`;
    // A refusal (exit 2) is a valid outcome for recover-domain: it found nothing to move.
    assert.ok(code === 0 || (script === 'recover-domain' && code === 2), `${label}: ${stderr}`);
    assert.ok(stderr.includes(`database  ${name} on `), `${label} names its target`);
    assert.ok(/dry run|read-only/.test(stderr), `${label} says it changes nothing`);
    if (code === 0 && script !== 'db') {
      assert.doesNotThrow(() => JSON.parse(stdout), `${label} reports JSON`);
    }
  }
  const clean = JSON.parse((await tool('clean-deliveries', ['--operator', 'staff-1'])).stdout);
  assert.equal(clean.orphanedDeliveries, 1);
  assert.equal(clean.removed, 0);
});

test('the synthetic fixtures take only reserved addresses, and apply once', async (context) => {
  const { name, raw, hash, tool } = await setup(context);
  const people = {
    E2E_OWNER_EMAIL: 'owner@verify.example.test',
    E2E_MEMBER_EMAIL: 'member@verify.example.test',
    E2E_PASSWORD: 'synthetic verification passphrase',
  };
  const apply = ['--apply', '--confirm', name];
  const before = await hash();

  // A real-looking address is refused before anything is read.
  for (const address of ['ada@gmail.com', 'owner@example.test.co']) {
    const refused = await tool('provision-synthetic', apply, {
      ...people,
      E2E_OWNER_EMAIL: address,
    });
    assert.equal(refused.code, 2, address);
    assert.match(refused.stderr, /reserved for testing/);
  }
  const planned = await tool('provision-synthetic', [], people);
  assert.equal(planned.code, 0, planned.stderr);
  assert.deepEqual(JSON.parse(planned.stdout), {
    workspaceName: 'Nithly verification (synthetic)',
    owner: 'create',
    member: 'create',
    workspace: 'create',
    membership: 'create',
    workspaceId: null,
  });
  assert.equal(await hash(), before);

  const first = await tool('provision-synthetic', apply, people);
  assert.equal(first.code, 0, first.stderr);
  const { workspaceId } = JSON.parse(first.stdout);
  const again = await tool('provision-synthetic', apply, people);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).workspaceId, workspaceId, 'the same workspace');

  const users = await raw
    .collection('users')
    .find({ email: { $in: [people.E2E_OWNER_EMAIL, people.E2E_MEMBER_EMAIL] } })
    .toArray();
  assert.equal(users.length, 2);
  assert.ok(users.every(({ emailVerifiedAt, password }) => emailVerifiedAt && password?.digest));
  assert.equal(
    await raw
      .collection('organizations')
      .countDocuments({ name: 'Nithly verification (synthetic)' }),
    1,
  );
  const roles = await raw
    .collection('memberships')
    .find({ orgId: workspaceId }, { projection: { _id: 0, role: 1 } })
    .toArray();
  assert.deepEqual(roles.map(({ role }) => role).sort(), ['member', 'owner']);
  const settings = await raw.collection('privacy_settings').findOne({ orgId: workspaceId });
  assert.equal(settings.controllerName, undefined);
  assert.equal(settings.privacyEmail, undefined);
  assert.equal(settings.privacyPolicyUrl, 'https://privacy.example.test/synthetic-verification');
  assert.ok(settings.retention, 'retention confirmed, with the defaults');
  // Legal agreements are completed at business onboarding: nothing records them here.
  assert.equal(settings.agreementsAccepted, undefined);
  assert.deepEqual(JSON.parse((await tool('provision-synthetic', [], people)).stdout), {
    workspaceName: 'Nithly verification (synthetic)',
    owner: 'exists',
    member: 'exists',
    workspace: 'exists',
    membership: 'exists',
    workspaceId,
  });
  // Nothing was sent or run: the due job still waits.
  assert.equal(await raw.collection('jobs').countDocuments({ status: 'pending' }), 1);
});

test('applying needs the database name confirmed', async (context) => {
  const { name, raw, hash, tool } = await setup(context);
  const before = await hash();
  for (const confirm of [[], ['--confirm', 'another_database']]) {
    const { code, stderr } = await tool('clean-deliveries', [
      '--operator',
      'staff-1',
      '--apply',
      ...confirm,
    ]);
    assert.equal(code, 2);
    assert.ok(stderr.includes(`--confirm ${name}`), stderr);
    assert.equal(await hash(), before);
  }
  const applied = await tool('clean-deliveries', [
    '--operator',
    'staff-1',
    '--apply',
    '--confirm',
    name,
  ]);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).removed, 1);
  assert.equal(await raw.collection('notification_deliveries').countDocuments(), 0);
  // The job runner never started: the due job is still waiting.
  assert.equal(await raw.collection('jobs').countDocuments({ status: 'pending' }), 1);
});

test('the analytics limit is set and removed per workspace, only when confirmed', async (context) => {
  const { name, raw, orgId, websiteId, tool } = await setup(context);
  const limitOf = async () =>
    (await raw.collection('organizations').findOne({ _id: orgId })).analyticsDailyEvents;
  assert.equal((await tool('analytics-limit', ['--workspace', orgId, '--events', '99'])).code, 2);
  const set = await tool('analytics-limit', [
    '--workspace',
    orgId,
    '--events',
    '250000',
    '--apply',
    '--confirm',
    name,
  ]);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(JSON.parse(set.stdout).after, 250000);
  assert.equal(await limitOf(), 250000);
  const reset = await tool('analytics-limit', [
    '--workspace',
    orgId,
    '--default',
    '--apply',
    '--confirm',
    name,
  ]);
  assert.equal(reset.code, 0, reset.stderr);
  assert.equal(await limitOf(), undefined);

  // One website's own comes before its workspace's, and says so when it is taken away.
  const own = ['--workspace', orgId, '--website', websiteId, '--apply', '--confirm', name];
  const website = await tool('analytics-limit', [...own, '--events', '50000']);
  assert.equal(website.code, 0, website.stderr);
  assert.deepEqual(
    [JSON.parse(website.stdout).before, JSON.parse(website.stdout).after],
    ['default (10000)', 50_000],
  );
  const stored = () => raw.collection('websites').findOne({ _id: websiteId });
  assert.equal((await stored()).analyticsDailyEvents, 50_000);
  assert.equal(await limitOf(), undefined, 'the workspace’s is another number');
  assert.equal((await tool('analytics-limit', [...own, '--default'])).code, 0);
  assert.equal((await stored()).analyticsDailyEvents, undefined);
  const elsewhere = own.with(3, randomUUID());
  assert.equal((await tool('analytics-limit', [...elsewhere, '--events', '500'])).code, 2);
});

test('cleaning recorded addresses needs the database, workspace and website named, and shows none', async (context) => {
  const { name, raw, orgId, websiteId, hash, tool } = await setup(context);
  const before = await hash();
  const staff = ['--operator', 'staff-1', '--reference', 'T-1'];
  const both = ['--workspace', orgId, '--website', websiteId, ...staff];
  for (const args of [
    ['--workspace', orgId, ...staff, '--apply', '--confirm', name],
    ['--website', websiteId, ...staff, '--apply', '--confirm', name],
    [...both, '--apply'],
    [...both, '--apply', '--confirm', 'another_database'],
    [...both.with(3, randomUUID()), '--apply', '--confirm', name],
    [...both.with(1, randomUUID()), '--apply', '--confirm', name],
  ]) {
    assert.equal((await tool('analytics-paths', args)).code, 2, args.join(' '));
  }
  assert.equal(await hash(), before, 'nothing was changed');
  const cleaned = await tool('analytics-paths', [...both, '--apply', '--confirm', name]);
  assert.equal(cleaned.code, 0, cleaned.stderr);
  const { found, remaining } = JSON.parse(cleaned.stdout);
  assert.deepEqual([found.events, remaining], [{ read: 1, changed: 1 }, 0]);
  assert.ok(!`${cleaned.stdout}${cleaned.stderr}`.includes('synthetic-secret'));
  const { path } = await raw.collection('analytics_page_views').findOne({ websiteId });
  assert.equal(path, '/reset/:id');
});

test('the check that analytics is on or off reads only, and is exact about what it asks', async (context) => {
  const { orgId, websiteId, hash, tool } = await setup(context);
  const before = await hash();
  const both = ['--workspace', orgId, '--website', websiteId];
  for (const args of [
    both,
    [...both, '--expect', 'maybe'],
    ['--workspace', orgId, '--expect', 'off'],
    ['--website', websiteId, '--expect', 'off'],
    // Another workspace's website, and one that doesn't exist.
    [...both.with(1, randomUUID()), '--expect', 'off'],
    [...both.with(3, randomUUID()), '--expect', 'off'],
  ]) {
    const { code, stdout } = await tool('analytics-check', args);
    assert.deepEqual([code, stdout], [2, ''], args.join(' '));
  }
  assert.equal(await hash(), before, 'nothing was changed');
});

test('recovery is run step by step, each step confirmed, named and recorded', async (context) => {
  const { name, raw, tool } = await setup(context);
  const ledger = { LEDGER_MONGODB_URI: process.env.MONGODB_URI };
  const environment = { ...ledger, LEDGER_MONGODB_DATABASE: `${name}_ledger` };

  const by = ['--operator', 'staff-1', '--reference', 'T-2'];
  const recovery = async (args, code = 0) => {
    const result = await tool('recovery', args, environment);
    assert.equal(result.code, code, `${args.join(' ')}: ${result.stderr}`);
    return code === 0 ? JSON.parse(result.stdout) : result.stderr;
  };
  const step = (action, code) =>
    recovery(['--action', action, ...by, '--apply', '--confirm', name], code);
  const lock = async () => (await raw.collection('platform_state').findOne({}))?.stopped;

  await Promise.all([
    recovery(['--action', 'begin'], 2),
    recovery(['--action', 'erase', ...by], 2),
    recovery(['--action', 'begin', ...by, '--apply'], 2),
    recovery(['--incident-at', 'yesterday'], 2),
  ]);
  const planned = await recovery(['--action', 'begin', ...by]);
  assert.equal(planned.applied, false);
  assert.equal((await raw.collection('platform_state').findOne({}))?.stopped, undefined);

  await step('begin');
  assert.equal((await lock()).why, 'announced');
  assert.match(await step('finish', 2), /Reconcile first/);
  await step('not-restored');
  assert.equal(await lock(), undefined);
  const { history } = await raw.collection('platform_state').findOne({});
  assert.deepEqual(
    history.map(({ action, by: who, reference }) => [action, who, reference]),
    [
      ['begin', 'staff-1', 'T-2'],
      ['not-restored', 'staff-1', 'T-2'],
    ],
  );
});

test('email from businesses is controlled without a deployment, and every change says whose it was', async (context) => {
  const { name, raw, orgId, tool } = await setup(context);
  const secret = { CUSTOMER_EMAIL_SECRET: 'ab'.repeat(32) };
  const by = ['--operator', 'staff-1', '--reference', 'T-1'];
  const apply = [...by, '--apply', '--confirm', name];
  const change = async (args, input) => {
    const result = await tool('email-sending', [...args, ...apply], secret, input);
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  const workspace = ['--workspace', orgId, '--action'];
  // Nobody and no reason, a wrong limit, and a workspace that isn't there.
  const refused = [
    [...workspace, 'allow'],
    [...workspace, 'hold', ...by],
    [...workspace, 'limit', '--daily', '0', ...by],
    // Lifting a stop says what was found; limits have names and bounds.
    [...workspace, 'release', ...by],
    ['--action', 'resume', ...by],
    ['--action', 'limits', ...by],
    ['--action', 'limits', '--set', 'speed=9', ...by],
    ['--action', 'limits', '--set', 'daily=many', ...by],
    ['--action', 'limits', '--set', 'finish-hours=24', ...apply],
    ['--action', 'limits', '--set', 'reserve-daily=100', ...apply],
    ['--action', 'pause', '--reason', 'drill', '--workflow', randomUUID(), ...by],
    ['--action', 'erase-everything', ...by],
    ['--workspace', randomUUID(), '--action', 'allow', ...apply],
  ];
  const refusals = await Promise.all(refused.map((args) => tool('email-sending', args, secret)));
  assert.deepEqual(
    refusals.map(({ code }) => code),
    refused.map(() => 2),
  );
  await change([...workspace, 'allow']);
  const limited = await change([...workspace, 'limit', '--daily', '25']);
  assert.equal(limited.now.dailyLimit, 25);
  const held = await change([...workspace, 'hold', '--reason', 'abuse_report']);
  assert.equal(held.now.hold.reason, 'abuse_report');
  await change([...workspace, 'release', '--found', 'list_fixed']);
  const workflow = ['--workflow', randomUUID()];
  const one = await change([...workspace, 'hold', '--reason', 'abuse_report', ...workflow]);
  assert.equal(one.now.state, 'off');
  assert.equal(one.now.workflowsHeld[0].workflowId, workflow[1]);
  await change([...workspace, 'release', '--found', 'list_fixed', ...workflow]);
  await change(['--action', 'pause', '--reason', 'provider_incident']);
  const limits = ['--set', 'daily=80', '--set', 'burst-count=12', '--set', 'per-second=default'];
  const set = await change(['--action', 'limits', ...limits]);
  assert.deepEqual([set.now.limits.daily, set.now.limits['burst-count']], [80, 12]);
  await change(['--action', 'block-address'], 'Ada@example.test\n');
  const settings = await raw.collection('email_settings').findOne({ _id: 'customer-2' });
  assert.equal(settings.paused.reason, 'provider_incident');
  assert.equal(settings.dailyLimit, 80);
  assert.deepEqual(settings.limits, { 'burst-count': 12 });
  assert.equal(settings.history[1].value, 'daily=80 burst-count=12 per-second=default');
  assert.deepEqual(
    settings.history.map(({ action, by: who, reference }) => [action, who, reference]),
    ['pause', 'limits', 'block-address'].map((action) => [action, 'staff-1', 'T-1']),
  );
  assert.equal(await raw.collection('email_suppressions').countDocuments(), 1);
  const everything = JSON.stringify([
    settings,
    await raw.collection('email_suppressions').find().toArray(),
  ]);
  assert.doesNotMatch(everything, /ada@/i);
  await change(['--action', 'unblock-address'], 'ada@example.test');
  // The ledger has to hear of it, so what is left says that it no longer counts.
  const inForce = { lifted: { $exists: false } };
  assert.equal(await raw.collection('email_suppressions').countDocuments(inForce), 0);
  await change(['--action', 'resume', '--found', 'provider_recovered']);
  const audited = await raw
    .collection('audit_events')
    .find({ orgId, action: /^email\./ })
    .toArray();
  assert.deepEqual(audited.map(({ action }) => action).sort(), [
    'email.sending_changed',
    'email.sending_changed',
    'email.sending_held',
    'email.sending_held',
    'email.sending_released',
    'email.sending_released',
  ]);
});

test('tools refuse a database with pending migrations instead of migrating it', async (context) => {
  const { raw, hash, tool } = await setup(context);
  await raw.collection('schema_migrations').deleteMany({});
  const before = await hash();
  const { code, stderr } = await tool('migrate-collection', ['--operator', 'staff-1']);
  assert.equal(code, 1);
  assert.ok(stderr.includes('"reason":"schema_behind"'), stderr);
  assert.equal(await hash(), before);
  // The migration command shows what it would do, and then does it.
  const plan = JSON.parse((await tool('db', ['migrate'])).stdout);
  assert.deepEqual(
    plan.wouldApply.map(({ id }) => id),
    [
      '0001-baseline-indexes',
      '0003-api-key-indexes',
      '0004-conversion-report-indexes',
      '0005-analytics-indexes',
      '0006-analytics-deletion-keys',
      '0007-contact-indexes',
      '0008-consent-without-response',
      '0009-queue-contact-backfill',
      '0010-campaign-indexes',
      '0011-queue-contact-history',
      '0012-visit-outcomes',
      '0013-job-history-index',
      '0014-automation-indexes',
      '0015-mail-records',
      '0016-sending-safety',
      '0017-deletion-requests',
      '0018-consented-visits',
    ],
  );
  assert.equal(await hash(), before);
});
