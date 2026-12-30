import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { EmailContinuity } from '../dist/modules/messaging/email-continuity.js';
import { EmailHealth } from '../dist/modules/messaging/index.js';
import { MailDeliveryError, Mailer } from '../dist/platform/mail/mail.js';
import { MailRecord } from '../dist/platform/mail/mail-record.js';
import { startEmail } from './email-fixture.mjs';

const said = ({ status, reason }) => [status, reason];
const hour = 3_600_000;
const none = async () => 0;

test('limits change while the server runs, and hold for what comes next', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, address, respond, work, mail, actionOf, setLimits } = kit;
  await active([confirm()]);
  const outcomes = async (ids) =>
    (await Promise.all(ids.map(actionOf))).map(({ status, reason }) => reason ?? status).sort();
  const many = (count, email) =>
    Promise.all(Array.from({ length: count }, () => respond(email ?? address())));

  const email = address();
  const [first] = await many(1, email);
  await work();
  assert.equal((await actionOf(first)).status, 'done');
  const refused = await many(2, email);
  await work();
  assert.deepEqual(await outcomes(refused), ['recipient_recent', 'recipient_recent']);
  await setLimits({ 'recipient-form': 3, 'recipient-workspace': 3 });
  const allowed = await many(5, email);
  await work();
  assert.deepEqual(await outcomes(allowed), [
    'done',
    'done',
    'recipient_recent',
    'recipient_recent',
    'recipient_recent',
  ]);

  // A burst: eight came from this form in this window already.
  await setLimits({ 'burst-count': 10 });
  const burst = await many(6);
  await work();
  const waiting = (await outcomes(burst)).filter((outcome) => outcome === 'email_burst');
  assert.ok(waiting.length >= 4, String(waiting.length));
  await setLimits({ 'burst-count': null, 'start-hours': 1 });
  await kit.db.rateLimits.deleteMany({});
  const { calls } = mail.state;
  const late = await respond(address());
  await kit.db.submissions.updateOne(
    { _id: late },
    { $set: { receivedAt: new Date(Date.now() - 2 * hour) } },
  );
  await kit.db.workflowActivations.updateMany(
    { orgId: kit.orgId },
    { $set: { from: new Date(Date.now() - 3 * hour) } },
  );
  await kit.db.workflowVersions.updateMany(
    { orgId: kit.orgId },
    { $set: { publishedAt: new Date(Date.now() - 3 * hour) } },
  );
  await kit.settle(['automation.follow']);
  await work();
  assert.deepEqual(said(await actionOf(late)), ['failed', 'too_late']);
  assert.ok(mail.state.calls >= calls, 'others may go');
});

test('sign-in email comes first on a shared provider account', async (context) => {
  const kit = await startEmail(context);
  const { app, confirm, active, address, respond, work, mail, actionOf, control, setLimits } = kit;
  const { by } = kit;
  await active([confirm()]);
  await setLimits({ 'provider-daily': 10, 'reserve-daily': 4 });
  const record = app.get(MailRecord);
  const today = async () => (await control.overview()).usage.today;
  assert.deepEqual(await today(), { used: 0, limit: 6 });
  await record.accepted('notifications');
  await record.accepted('notifications');
  for (let index = 0; index < 5; index += 1) {
    await record.accepted('account');
  }
  // Two used by notifications, and one that sign-in needed beyond its reserve.
  assert.deepEqual(await today(), { used: 0, limit: 3 });
  const ids = await Promise.all(Array.from({ length: 5 }, () => respond(address())));
  await work();
  assert.equal(mail.accepted.length, 3);
  const reasons = (await Promise.all(ids.map(actionOf))).map(({ reason }) => reason);
  assert.equal(reasons.filter((reason) => reason === 'email_capacity').length, 2);

  // With an account of its own there is nobody to leave room for.
  await setLimits({ 'reserve-daily': 0, 'reserve-monthly': 0 });
  assert.deepEqual(await today(), { used: 3, limit: 10 });
  await setLimits({ 'reserve-daily': 1, 'provider-daily': 1_000 });

  // Sign-in email finds the quota used up: nothing else asks for more, and it is noticed.
  const refusal = (status, code) =>
    new MailDeliveryError({ transport: 'resend', reason: 'rejected', status, code });
  const health = async () =>
    (await kit.send('/api/v1/health/account-email', { method: 'GET' })).body;
  assert.deepEqual(await health(), { ok: true, problems: [] });
  await record.failed('account', refusal(429, 'daily_quota_exceeded'));
  assert.deepEqual(await record.problems('account'), ['quota']);
  const { calls } = mail.state;
  await work();
  assert.equal(mail.state.calls, calls);
  await control.changePlatform({ action: 'pause', reason: 'drill' }, by, none);
  const resume = { action: 'resume', found: 'drill_over' };
  await assert.rejects(control.changePlatform(resume, by, none), /Sign-in email/);
  await record.accepted('account');
  assert.deepEqual(await record.problems('account'), []);
  await control.changePlatform(resume, by, none);
  await work();
  assert.equal(mail.accepted.length, 5);
});

test('sign-in email that doesn’t get through is counted and named, without any address', async (context) => {
  // Nothing listens there.
  const kit = await startEmail(context, {
    AUTH_MAIL_TRANSPORT: 'mailpit',
    AUTH_MAILPIT_URL: 'http://127.0.0.1:9',
    AUTH_EMAIL_FROM: 'team@example.test',
  });
  const mailer = kit.app.get(Mailer);
  const record = kit.app.get(MailRecord);
  const to = 'someone@example.test';
  const send = () => mailer.send('account', { to, subject: 'x', text: 'x' });
  for (let index = 0; index < 3; index += 1) {
    await assert.rejects(send(), MailDeliveryError);
  }
  assert.deepEqual(await record.problems('account'), ['failing']);
  assert.deepEqual(await record.problems('notifications'), []);
  const response = await kit.send('/api/v1/health/account-email', { method: 'GET' });
  assert.deepEqual([response.status, response.body.problems], [503, ['failing']]);
  const stored = JSON.stringify(await kit.db.mailDays.find({}).toArray());
  assert.doesNotMatch(stored + kit.logs.join(''), /someone@/);
  assert.equal(kit.logs.filter((line) => line.includes('mail_failed')).length, 3);
  // One address the provider refuses says nothing about the service.
  await record.accepted('account');
  const refused = {
    transport: 'resend',
    reason: 'rejected',
    status: 422,
    code: 'validation_error',
  };
  for (let index = 0; index < 4; index += 1) {
    await record.failed('account', new MailDeliveryError(refused));
  }
  assert.deepEqual(await record.problems('account'), []);
});

test('a database that may be a restored backup sends nothing until support says what it is', async (context) => {
  const kit = await startEmail(context);
  const { app, confirm, active, address, respond, work, mail, actionOf, control, by, db } = kit;
  const { orgId } = kit;
  const continuity = app.get(EmailContinuity);
  const settings = () => db.emailSettings.findOne({});
  await active([confirm()]);
  const first = await respond(address());
  await work();
  assert.equal((await actionOf(first)).status, 'done');
  const { watch } = await settings();

  const doubt = async (change, why) => {
    await db.emailSettings.updateOne({}, change);
    const { calls } = mail.state;
    // Even before anyone has looked: the check is part of letting an email go.
    const response = await respond(address());
    await work();
    assert.deepEqual(said(await actionOf(response)), ['waiting', 'email_paused'], why);
    assert.equal(mail.state.calls, calls, why);
    await continuity.look();
    assert.equal((await settings()).unverified.why, why);
    assert.equal((await control.workspace(orgId)).reason, 'database_unverified');
    const health = await kit.send('/api/v1/health/email', { method: 'GET' });
    assert.equal(health.status, 503);
    assert.ok(kit.logs.some((line) => line.includes('database_unverified') && line.includes(why)));
    // A test is an email too.
    const test = await kit.call('POST', '/workflow-email/test', {
      subject: 'Hello',
      message: 'Hello',
      link: null,
      replyToId: null,
    });
    assert.equal(test.status, 409);
    return response;
  };
  const health = app.get(EmailHealth);
  const nothing = { action: 'not-restored' };

  // A backup from two hours ago, put back while this server ran.
  const older = { $set: { 'watch.at': new Date(Date.now() - 2 * hour) } };
  const waiting = await doubt(older, 'earlier_data');
  assert.ok((await health.read()).problems.includes('unverified'));
  await assert.rejects(
    control.changePlatform({ action: 'resume', found: 'x' }, by, none),
    /isn’t paused/,
  );
  await control.changePlatform(nothing, by, none);
  await continuity.look();
  await work();
  assert.equal((await actionOf(waiting)).status, 'done', 'it was the same database: it goes on');

  await doubt({ $set: { 'watch.database': randomUUID() } }, 'other_database');
  await control.changePlatform(nothing, by, none);
  await continuity.look();

  // From before any server wrote it down.
  await doubt({ $unset: { watch: true } }, 'earlier_data');
  // It was restored: what waited is settled as unknown, and nobody is emailed about it.
  await control.changePlatform({ action: 'restored' }, by, none);
  const after = await settings();
  assert.equal(after.unverified, undefined);
  assert.equal(after.watch.database, watch.database);
  await continuity.look();
  const { calls } = mail.state;
  await work();
  assert.equal(mail.state.calls, calls);
  assert.equal(
    await db.workflowRuns.countDocuments({ orgId, 'actions.reason': 'database_restored' }),
    2,
  );
  await control.changePlatform({ action: 'resume', found: 'reconciled' }, by, none);
  await control.changePlatform({ action: 'all-checked' }, by, none);
  assert.equal((await control.workspace(orgId)).state, 'ready');
});

test('a server that starts on a database nobody looked after for a while asks first', async (context) => {
  const kit = await startEmail(context);
  const { app, db, setLimits } = kit;
  // As a new process: it has seen nothing yet.
  const fresh = new EmailContinuity(
    ...['repository', 'db', 'logger', 'config'].map((name) => app.get(EmailContinuity)[name]),
  );
  const looked = async (minutes) => {
    const at = new Date(Date.now() - minutes * 60_000);
    await db.emailSettings.updateOne(
      {},
      { $set: { 'watch.at': at }, $unset: { unverified: true } },
    );
    await fresh.look();
    return (await db.emailSettings.findOne({})).unverified?.why ?? null;
  };
  assert.equal(await looked(45), null);
  const next = () =>
    new EmailContinuity(
      ...['repository', 'db', 'logger', 'config'].map((name) => app.get(EmailContinuity)[name]),
    );
  const unattended = async (minutes) => {
    const at = new Date(Date.now() - minutes * 60_000);
    await db.emailSettings.updateOne(
      {},
      { $set: { 'watch.at': at }, $unset: { unverified: true } },
    );
    await next().look();
    return (await db.emailSettings.findOne({})).unverified?.why ?? null;
  };
  assert.equal(await unattended(75), 'unattended');
  await setLimits({ 'unattended-minutes': 120 });
  assert.equal(await unattended(75), null);
});

test('reports that stop arriving and emails nobody could confirm are noticed', async (context) => {
  const kit = await startEmail(context);
  const { app, confirm, active, address, respond, work, mail, report, postReport, db } = kit;
  const health = app.get(EmailHealth);
  const problems = async () => (await health.read()).problems;
  await active([confirm()]);
  await respond(address());
  await work();
  assert.ok((await db.emailSettings.findOne({})).unreportedSince);
  assert.ok(!(await problems()).includes('unreported'));
  await db.emailSettings.updateOne(
    {},
    { $set: { unreportedSince: new Date(Date.now() - 2 * hour) } },
  );
  assert.ok((await problems()).includes('unreported'));
  // A forged report is refused, logged once, and doesn't count as one arriving.
  await postReport('{}', { signature: 'v1,AAAA' });
  await postReport('{}', { signature: 'v1,AAAA' });
  assert.equal(kit.logs.filter((line) => line.includes('report_refused')).length, 1);
  assert.ok((await problems()).includes('unreported'));
  await report('email.delivered', mail.accepted[0]);
  assert.ok(!(await problems()).includes('unreported'));

  await db.emailMessages.updateOne(
    { orgId: kit.orgId },
    { $set: { status: 'unconfirmed', updatedAt: new Date() } },
  );
  assert.ok((await problems()).includes('unconfirmed'));
  const { body, status } = await kit.send('/api/v1/health/email', { method: 'GET' });
  assert.equal(status, 200, JSON.stringify(body));
});
