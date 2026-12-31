import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EmailHealth } from '../dist/modules/messaging/index.js';
import { MailDeliveryError, Mailer, MailWaits } from '../dist/platform/mail/mail.js';
import { MailCapacity } from '../dist/platform/mail/mail-capacity.js';
import { MailRecord } from '../dist/platform/mail/mail-record.js';
import { inTheEvening, startEmail } from './email-fixture.mjs';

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

test('each kind of email has its place in one provider account, sign-in first', async (context) => {
  inTheEvening(context);
  const kit = await startEmail(context);
  const { app, confirm, active, address, respond, work, mail, actionOf, control, setLimits } = kit;
  const { by } = kit;
  await active([confirm()]);
  const account = { 'reserve-daily': 4, 'sign-in-daily': 2, 'notifications-daily': 2 };
  await setLimits({ 'provider-daily': 12, ...account });
  const capacity = app.get(MailCapacity);
  const now = new Date();
  const count = async (stream, times) => {
    for (let index = 0; index < times; index += 1) {
      await capacity.count(stream, now);
    }
  };
  const today = async () => (await control.overview()).usage.today;
  const left = async (stream) => (await capacity.room(stream, now)).daily;
  assert.deepEqual(await today(), { used: 0, limit: 6 });
  await count('notifications', 2);
  assert.equal(await left('notifications'), 0, 'they have used what is theirs');
  assert.deepEqual(await today(), { used: 0, limit: 6 }, 'which was never anyone else’s');
  await count('account', 5);
  // One more than the reserve: it comes out of the last in line.
  assert.deepEqual(await today(), { used: 0, limit: 5 });
  // Sent from the same account by something else.
  await capacity.observe({ daily: 9 }, now);
  assert.deepEqual(await today(), { used: 0, limit: 3 });
  assert.equal(await left('security'), 3);
  const ids = await Promise.all(Array.from({ length: 5 }, () => respond(address())));
  await work();
  assert.equal(mail.accepted.length, 3);
  const reasons = (await Promise.all(ids.map(actionOf))).map(({ reason }) => reason);
  assert.equal(reasons.filter((reason) => reason === 'email_capacity').length, 2);
  assert.equal(await left('security'), 0);

  // With an account of its own there is nobody to leave room for.
  await setLimits({ 'separate-account': 1, daily: 10 });
  assert.deepEqual(await today(), { used: 3, limit: 10 });
  await setLimits({ 'separate-account': 0, 'provider-daily': 1_000, daily: null });

  // Sign-in email finds the quota used up: nothing else asks for more, and it is noticed.
  const record = app.get(MailRecord);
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

  // The month counts as the day does, and many at once can’t pass either.
  await kit.db.mailUsage.deleteMany({});
  const month = { 'reserve-monthly': 10, 'sign-in-monthly': 5, 'notifications-monthly': 10 };
  await setLimits({ 'provider-monthly': 30, ...month });
  const taken = await Promise.all(Array.from({ length: 25 }, () => capacity.take('security', now)));
  assert.equal(taken.filter((until) => until === null).length, 25);
  const more = await Promise.all(Array.from({ length: 8 }, () => capacity.take('security', now)));
  assert.equal(more.filter((until) => until === null).length, 0, 'sign-in keeps its five');
  assert.ok(more[0].getUTCDate() === 1, 'until the next month');
});

test('Nithly’s own email keeps to the account, and learns from what the provider says', async (context) => {
  const kit = await startEmail(context, {
    AUTH_MAIL_TRANSPORT: 'resend',
    RESEND_API_KEY: 'synthetic',
    AUTH_EMAIL_FROM: 'team@mail.example.test',
  });
  const { app, mail, setLimits, db } = kit;
  const mailer = app.get(Mailer);
  const capacity = app.get(MailCapacity);
  const send = (stream) =>
    mailer.send(stream, { to: 'someone@example.test', subject: 'x', text: 'x' });
  const account = { 'reserve-daily': 4, 'sign-in-daily': 2, 'notifications-daily': 3 };
  await setLimits({ 'provider-daily': 10, ...account });
  // It reports how much of the account is used, by anyone.
  mail.state.answer = ({ reply }) => reply(200, { id: 'one' }, { 'x-resend-daily-quota': '8' });
  await send('security');
  assert.equal((await capacity.used(new Date())).daily.outside, 7);
  mail.state.answer = null;
  const { calls } = mail.state;
  await assert.rejects(send('notifications'), MailWaits);
  await assert.rejects(send('security'), MailWaits);
  assert.equal(mail.state.calls, calls, 'nothing was asked of the provider');
  await send('account');
  await send('account');
  await send('account');
  assert.equal(mail.state.calls, calls + 3, 'sign-in email is never held back');
  const [sent] = mail.accepted;
  assert.equal(
    sent.tags.find(({ name }) => name === 'deployment').value,
    (await db.platformState.findOne({})).databaseId,
  );

  // A place that wasn’t used is given back; the quota being used up is taken at its word.
  await db.mailUsage.deleteMany({});
  mail.state.answer = ({ reply }) => reply(422, { name: 'validation_error' });
  await assert.rejects(send('security'), MailDeliveryError);
  assert.equal((await capacity.used(new Date())).daily.security, 0);
  mail.state.answer = ({ reply }) => reply(429, { name: 'daily_quota_exceeded' });
  await assert.rejects(send('account'), MailDeliveryError);
  mail.state.answer = null;
  await assert.rejects(send('security'), MailWaits);
});

test('reports about another deployment’s emails change nothing here', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, address, respond, work, mail, messageOf, report, db } = kit;
  await active([confirm()]);
  const response = await respond(address());
  await work();
  const [sent] = mail.accepted;
  const foreign = {
    ...sent,
    tags: sent.tags.map((tag) =>
      tag.name === 'deployment' ? { ...tag, value: 'another-deployment' } : tag,
    ),
  };
  const before = await db.emailSuppressions.countDocuments({});
  assert.equal((await report('email.complained', foreign)).status, 200);
  assert.equal((await messageOf(response)).status, 'sent');
  assert.equal(await db.emailSuppressions.countDocuments({}), before);
  await report('email.complained', sent);
  assert.equal((await messageOf(response)).status, 'complained');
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
