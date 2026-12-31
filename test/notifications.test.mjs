import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { formDefinition, retentionDefaults } from '@nithly/contracts';
import { MongoClient } from 'mongodb';
import { createApp } from '../dist/app.js';
import { issueAttempt } from '../dist/modules/submissions/attempt-token.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf, roomForEmail } from './database.mjs';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import {
  Notifications,
  deliveryId,
  notifyJobKey,
} from '../dist/modules/notifications/notifications.service.js';
import { PersonalData } from '../dist/modules/personal-data/personal-data.service.js';
import { SubmissionService } from '../dist/modules/submissions/submissions.service.js';
import { workspaceFixture } from './workspace-fixture.mjs';

const secret = randomBytes(32).toString('hex');
const appOrigin = 'http://127.0.0.1:5173';

/**
 * The API with Resend as its provider and the provider replaced by a stub, so nothing is sent:
 * `provider.respond` decides each answer and `provider.sent` keeps what was asked for.
 */
const start = async (context, overrides = {}) => {
  assert.ok(process.env.MONGODB_URI);
  const provider = { sent: [], respond: () => Response.json({ id: `msg_${randomUUID()}` }) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== 'https://api.resend.com/emails') {
      return realFetch(input, init);
    }
    const request = { headers: init.headers, body: JSON.parse(init.body) };
    provider.sent.push(request);
    return provider.respond(request);
  };
  context.after(() => {
    globalThis.fetch = realFetch;
  });
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: appOrigin,
      PUBLIC_ORIGIN: 'http://forms.nithly.localhost:3001',
      FORMS_SECRET: secret,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      AUTH_MAIL_TRANSPORT: 'resend',
      RESEND_API_KEY: 're_synthetic_test_key',
      AUTH_EMAIL_FROM: 'Nithly <notifications@example.test>',
      JOB_RUNNER: 'off',
      NOTIFICATION_EMAIL: 'on',
      ...overrides,
    }),
  );
  context.after(() => app.close());
  const db = databaseOf(app);
  if (!overrides.MONGODB_DATABASE) {
    await roomForEmail(db);
  }
  const runner = app.get(JobRunner);
  /** Runs the response's notification job once, now. */
  const runJob = async (submissionId) => {
    const key = notifyJobKey(submissionId);
    await db.jobs.updateOne({ key, status: 'pending' }, { $set: { nextRunAt: new Date(0) } });
    await runner.runOnce({ keys: [key] });
    return db.jobs.findOne({ key });
  };
  return {
    app,
    db,
    provider,
    runJob,
    service: app.get(SubmissionService),
    notifications: app.get(Notifications),
  };
};

const fieldId = () => `fld_${randomBytes(12).toString('base64url')}`;

/** Two owners and a member, a verified website, and a live form that notifies all three. */
const fixture = async (db, { consent = false } = {}) => {
  const now = new Date();
  const ids = { name: fieldId(), email: fieldId() };
  const definition = formDefinition.parse({
    title: 'Contact us',
    successMessage: 'Thanks.',
    fields: [
      { id: ids.name, type: 'short_text', label: 'Name', required: true, maxLength: 120 },
      { id: ids.email, type: 'email', label: 'Email', required: true },
    ],
    emailFieldId: ids.email,
    privacy: {
      policyUrl: null,
      retentionDays: null,
      marketingConsent: consent ? { purpose: 'News', wording: 'Send me news.' } : null,
    },
  });
  const orgId = randomUUID();
  const people = { owner: randomUUID(), partner: randomUUID(), member: randomUUID() };
  const email = (userId) => `${userId}@example.test`;
  await db.users.insertMany(
    Object.values(people).map((userId) => ({
      _id: userId,
      issuer: 'synthetic',
      subject: userId,
      email: email(userId),
    })),
  );
  await db.memberships.insertMany([
    { _id: randomUUID(), orgId, userId: people.owner, role: 'owner' },
    { _id: randomUUID(), orgId, userId: people.partner, role: 'owner' },
    { _id: randomUUID(), orgId, userId: people.member, role: 'member' },
  ]);
  const websiteId = randomUUID();
  await db.websites.insertOne({
    _id: websiteId,
    orgId,
    name: 'Synthetic site',
    status: 'active',
    createdBy: people.owner,
    createdAt: now,
    updatedAt: now,
    revision: 1,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  const domainId = randomUUID();
  await db.websiteDomains.insertOne({
    _id: domainId,
    orgId,
    websiteId,
    hostname: `${randomUUID()}.example.test`,
    primary: true,
    status: 'verified',
    createdAt: now,
    verifiedAt: now,
  });
  const formId = randomUUID();
  const versionId = randomUUID();
  const publicId = randomBytes(16).toString('base64url');
  await db.forms.insertOne({
    _id: formId,
    orgId,
    websiteId,
    publicId,
    name: 'Contact\nform',
    status: 'live',
    draft: definition,
    draftRevision: 1,
    revision: 1,
    currentVersionId: versionId,
    currentVersion: 1,
    // The member can't read responses; they are skipped when it comes to sending.
    notifyUserIds: [people.owner, people.partner, people.member],
    createdBy: people.owner,
    createdAt: now,
    updatedAt: now,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  await db.formVersions.insertOne({
    _id: versionId,
    orgId,
    websiteId,
    formId,
    version: 1,
    definition,
    publishedBy: people.owner,
    publishedAt: now,
  });
  await workspaceFixture(db, { orgId, ownerId: people.owner, now });
  return { orgId, websiteId, domainId, formId, versionId, publicId, ids, people, email };
};

const submit = (service, target, overrides = {}) =>
  service.submitPublic({
    channel: 'hosted',
    publicId: target.publicId,
    token: issueAttempt(secret, target.formId, target.versionId, new Date(Date.now() - 60_000)),
    answers: { [target.ids.name]: 'Ada Synthetic', [target.ids.email]: 'ada@example.test' },
    client: randomUUID(),
    ...overrides,
  });

const mailTo = (provider, target) =>
  provider.sent.filter(({ body }) =>
    Object.values(target.people).some((userId) => body.to.includes(target.email(userId))),
  );

const review = (service, target, submissionId, status, userId = target.people.owner) =>
  service.review({
    orgId: target.orgId,
    userId,
    formId: target.formId,
    submissionId,
    status,
    requestId: randomUUID(),
  });

test('each recipient gets their own short email, once, with the delivery as its key', async (context) => {
  const { db, provider, runJob, service } = await start(context);
  const target = await fixture(db);
  const { submissionId } = await submit(service, target);

  const job = await runJob(submissionId);
  assert.equal(job.status, 'succeeded');
  const sent = mailTo(provider, target);
  assert.equal(sent.length, 2);
  for (const { headers, body } of sent) {
    assert.equal(body.to.length, 1, 'recipients never see each other');
    assert.equal(body.subject, 'New response to Contact form');
    assert.doesNotMatch(body.text, /Ada|ada@example/, 'no answers in the email');
    assert.match(body.text, new RegExp(`${appOrigin}/organizations/${target.orgId}/forms/`));
    const owner = Object.values(target.people).find(
      (userId) => body.to[0] === target.email(userId),
    );
    assert.equal(headers['Idempotency-Key'], deliveryId(submissionId, owner));
  }
  assert.deepEqual(
    sent.map(({ body }) => body.to[0]).sort(),
    [target.email(target.people.owner), target.email(target.people.partner)].sort(),
  );

  const deliveries = await db.notificationDeliveries.find({ submissionId }).toArray();
  const byUser = Object.fromEntries(deliveries.map((item) => [item.userId, item]));
  assert.equal(byUser[target.people.owner].status, 'sent');
  assert.match(byUser[target.people.owner].providerMessageId, /^msg_/);
  assert.equal(byUser[target.people.member].status, 'skipped');
  assert.equal(byUser[target.people.member].reason, 'no_access');
  assert.ok(
    deliveries.every((item) => !('email' in item)),
    'no addresses are stored',
  );

  // Run again (a retried job, a second worker): nothing more is sent.
  await db.jobs.updateOne({ key: notifyJobKey(submissionId) }, { $set: { status: 'pending' } });
  await runJob(submissionId);
  assert.equal(mailTo(provider, target).length, 2);
});

test('failures are retried with the same key; uncertain and rejected outcomes are kept apart', async (context) => {
  const { db, provider, runJob, service } = await start(context);
  const target = await fixture(db);
  await db.forms.updateOne(
    { _id: target.formId },
    { $set: { notifyUserIds: [target.people.owner, target.people.partner] } },
  );
  const ownerAddress = target.email(target.people.owner);
  let ownerCalls = 0;
  provider.respond = ({ body }) => {
    if (body.to[0] === ownerAddress) {
      ownerCalls += 1;
      if (ownerCalls === 1) {
        // The connection dropped: it may or may not have been sent.
        throw Object.assign(new TypeError('fetch failed'), {
          cause: { code: 'ECONNRESET' },
        });
      }
      return Response.json({ id: 'msg_owner' });
    }
    return Response.json({ name: 'validation_error' }, { status: 422 });
  };
  const { submissionId } = await submit(service, target);

  let job = await runJob(submissionId);
  assert.equal(job.status, 'pending', 'retried later');
  const owner = () =>
    db.notificationDeliveries.findOne({ _id: deliveryId(submissionId, target.people.owner) });
  const partner = () =>
    db.notificationDeliveries.findOne({ _id: deliveryId(submissionId, target.people.partner) });
  assert.equal((await owner()).status, 'uncertain');
  assert.equal((await partner()).status, 'failed');
  assert.equal((await partner()).reason, 'validation_error');

  job = await runJob(submissionId);
  assert.equal(job.status, 'succeeded');
  assert.equal((await owner()).status, 'sent');
  assert.equal((await owner()).attempts, 2);
  const keys = mailTo(provider, target)
    .filter(({ body }) => body.to[0] === ownerAddress)
    .map(({ headers }) => headers['Idempotency-Key']);
  assert.equal(keys.length, 2);
  assert.equal(new Set(keys).size, 1, 'the retry reuses the key');
  // A rejected email is not sent again.
  assert.equal(
    mailTo(provider, target).filter(({ body }) => body.to[0] !== ownerAddress).length,
    1,
  );
});

test('with notification email off, nothing is sent and each email is recorded as skipped', async (context) => {
  const { db, provider, runJob, service, notifications } = await start(context, {
    NOTIFICATION_EMAIL: 'off',
  });
  const target = await fixture(db);
  const { submissionId } = await submit(service, target);
  const job = await runJob(submissionId);
  assert.equal(job.status, 'succeeded');
  assert.equal(mailTo(provider, target).length, 0);
  const owner = await db.notificationDeliveries.findOne({
    _id: deliveryId(submissionId, target.people.owner),
  });
  assert.equal(owner.status, 'skipped');
  assert.equal(owner.reason, 'email_disabled');
  const view = await notifications.get(target.orgId, target.people.owner, target.formId);
  assert.equal(view.emailEnabled, false);
  assert.ok(view.recent.some((item) => item.reason === 'email_disabled'));
});

test('without room in the provider’s account, news waits, and is dropped once it is old', async (context) => {
  // What the account has used counts for everyone: this test has a database of its own.
  const MONGODB_DATABASE = `nithly_marketing_test_news_${randomUUID().slice(0, 8)}`;
  const { db, provider, runJob, service } = await start(context, { MONGODB_DATABASE });
  context.after(async () => {
    const client = await new MongoClient(process.env.MONGODB_URI).connect();
    await client.db(MONGODB_DATABASE).dropDatabase();
    await client.close();
  });
  const target = await fixture(db);
  const { submissionId } = await submit(service, target);
  const _id = deliveryId(submissionId, target.people.owner);
  // The provider says the account is used up: nobody's address is at fault.
  const quota = () =>
    Response.json(
      { statusCode: 429, name: 'daily_quota_exceeded', message: 'Synthetic.' },
      { status: 429 },
    );
  provider.respond = quota;
  const waiting = await runJob(submissionId);
  assert.equal(waiting.status, 'pending');
  const delivery = await db.notificationDeliveries.findOne({ _id });
  assert.deepEqual(
    [delivery.status, delivery.reason, delivery.attempts],
    ['pending', 'no_capacity', 0],
  );

  await db.jobs.updateOne(
    { key: notifyJobKey(submissionId) },
    { $set: { createdAt: new Date(Date.now() - 24 * 60 * 60_000) } },
  );
  assert.equal((await runJob(submissionId)).status, 'succeeded');
  const dropped = await db.notificationDeliveries.findOne({ _id });
  assert.deepEqual([dropped.status, dropped.reason], ['skipped', 'no_capacity']);
});

test('a test response stored before test mode was retired tells nobody and can’t be reviewed', async (context) => {
  const { db, provider, runJob, service } = await start(context);
  const target = await fixture(db);
  const { submissionId } = await submit(service, target);
  await db.submissions.updateOne(
    { _id: submissionId },
    { $set: { source: 'test', environment: 'development' } },
  );
  const job = await runJob(submissionId);
  assert.equal(job.status, 'cancelled');
  assert.equal(job.lastReason, 'development_response');
  assert.equal(mailTo(provider, target).length, 0);
  await assert.rejects(review(service, target, submissionId, 'spam'), (error) => {
    assert.equal(error.getStatus(), 404);
    return true;
  });
});

test('marking spam voids the conversion and stops notifications; marking it back restores both once', async (context) => {
  const { db, provider, runJob, service } = await start(context);
  const target = await fixture(db);
  const { submissionId } = await submit(service, target);

  const spam = await review(service, target, submissionId, 'spam');
  assert.deepEqual(spam, { submissionId, status: 'spam', changed: true });
  assert.deepEqual(await review(service, target, submissionId, 'spam'), {
    ...spam,
    changed: false,
  });
  let conversion = await db.conversions.findOne({ submissionId });
  assert.equal(conversion.status, 'voided');
  assert.equal(conversion.voidReason, 'marked_spam');
  assert.equal((await db.jobs.findOne({ key: notifyJobKey(submissionId) })).status, 'cancelled');
  const marked = await db.submissions.findOne({ _id: submissionId });
  const spamDays = (marked.retainUntil - marked.reviewedAt) / 86_400_000;
  assert.equal(Math.round(spamDays), retentionDefaults.spamDays);
  await runJob(submissionId);
  assert.equal(mailTo(provider, target).length, 0);

  const restored = await review(service, target, submissionId, 'accepted');
  assert.equal(restored.changed, true);
  conversion = await db.conversions.findOne({ submissionId });
  assert.equal(conversion.status, 'counted');
  assert.equal(conversion.voidedAt, undefined);
  assert.deepEqual(
    conversion.history.map(({ status, reason }) => [status, reason]),
    [
      ['voided', 'marked_spam'],
      ['counted', 'marked_not_spam'],
    ],
  );
  assert.equal(await db.conversions.countDocuments({ submissionId }), 1);
  const accepted = await db.submissions.findOne({ _id: submissionId });
  assert.equal(
    Math.round((accepted.retainUntil - accepted.receivedAt) / 86_400_000),
    retentionDefaults.acceptedDays,
  );
  assert.equal((await runJob(submissionId)).status, 'succeeded');
  assert.equal(mailTo(provider, target).length, 2);

  // Spam and back again: the team was already told, so no one is told twice.
  await review(service, target, submissionId, 'spam');
  await review(service, target, submissionId, 'accepted');
  await runJob(submissionId);
  assert.equal(mailTo(provider, target).length, 2);
  assert.equal(await db.conversions.countDocuments({ submissionId }), 1);

  const events = await db.submissionEvents.find({ submissionId }).sort({ at: 1 }).toArray();
  assert.deepEqual(
    events.map(({ type }) => type),
    ['received', 'marked_spam', 'marked_not_spam', 'marked_spam', 'marked_not_spam'],
  );
  const audits = await db.auditEvents
    .find({ 'resource.id': submissionId })
    .project({ action: 1, details: 1 })
    .toArray();
  assert.equal(audits.length, 4);
  assert.ok(audits.every(({ details }) => Object.keys(details).join() === 'formId'));
});

test('spam marked while a job runs stops it before the next recipient', async (context) => {
  const { db, provider, runJob, service } = await start(context);
  const target = await fixture(db);
  await db.forms.updateOne(
    { _id: target.formId },
    { $set: { notifyUserIds: [target.people.owner, target.people.partner] } },
  );
  const { submissionId } = await submit(service, target);
  provider.respond = async () => {
    await db.submissions.updateOne({ _id: submissionId }, { $set: { status: 'spam' } });
    return Response.json({ id: 'msg_first' });
  };
  const job = await runJob(submissionId);
  assert.equal(job.status, 'cancelled');
  assert.equal(mailTo(provider, target).length, 1);
});

test('a response erased while its job runs stops it, and leaves no delivery behind', async (context) => {
  const { app, db, provider, runJob, service } = await start(context);
  const target = await fixture(db);
  await db.forms.updateOne(
    { _id: target.formId },
    { $set: { notifyUserIds: [target.people.owner, target.people.partner] } },
  );
  const { submissionId } = await submit(service, target);
  provider.respond = async () => {
    await app
      .get(PersonalData)
      .deleteOne(target.orgId, target.people.owner, target.formId, submissionId, randomUUID());
    return Response.json({ id: 'msg_first' });
  };
  const job = await runJob(submissionId);
  assert.equal(job.status, 'cancelled');
  assert.equal(job.lastReason, 'submission_missing');
  // The email already on its way is sent; nobody else is told, and nothing is recorded again.
  assert.equal(mailTo(provider, target).length, 1);
  assert.equal(await db.notificationDeliveries.countDocuments({ submissionId }), 0);
  assert.equal(await db.submissions.countDocuments({ _id: submissionId }), 0);
});

test('a response classed as spam on arrival gains its conversion and consent when marked genuine', async (context) => {
  const { db, provider, runJob, service } = await start(context);
  const target = await fixture(db, { consent: true });
  const { submissionId, status } = await submit(service, target, {
    honeypot: 'filled by a person after all',
    marketingConsent: 'yes',
  });
  assert.equal(status, 'spam');
  assert.equal(await db.conversions.countDocuments({ submissionId }), 0);
  assert.equal(await db.jobs.countDocuments({ key: notifyJobKey(submissionId) }), 0);

  await review(service, target, submissionId, 'accepted');
  const conversion = await db.conversions.findOne({ submissionId });
  assert.equal(conversion.status, 'counted');
  assert.equal(conversion.type, 'form_submission');
  assert.equal(conversion.formId, target.formId);
  const consent = await db.consentRecords.findOne({ submissionId });
  assert.equal(consent.wording, 'Send me news.');
  assert.equal((await runJob(submissionId)).status, 'succeeded');
  assert.equal(mailTo(provider, target).length, 2);
});

test('two reviews at once apply once', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db);
  const { submissionId } = await submit(service, target);
  const results = await Promise.all([
    review(service, target, submissionId, 'spam'),
    review(service, target, submissionId, 'spam', target.people.partner),
  ]);
  assert.deepEqual(results.map(({ changed }) => changed).sort(), [false, true]);
  const conversion = await db.conversions.findOne({ submissionId });
  assert.equal(conversion.history.length, 1);
});

test('recipients must be able to read responses, and changes need the current revision', async (context) => {
  const { db, notifications } = await start(context);
  const target = await fixture(db);
  const set = (userIds, revision = 1, userId = target.people.owner) =>
    notifications.set(target.orgId, userId, target.formId, { revision, userIds }, randomUUID());
  const code = (promise, expected) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.getResponse().code, expected);
      return true;
    });

  await code(set([target.people.member]), 'validation_failed');
  await code(set([randomUUID()]), 'validation_failed');
  await code(set([target.people.owner], 0), 'stale_form');
  await code(set([target.people.owner], 1, target.people.member), 'forbidden');

  const view = await set([target.people.partner, target.people.partner]);
  assert.deepEqual(view.recipients, [target.people.partner]);
  assert.equal(view.revision, 2);
  const member = view.people.find(({ id }) => id === target.people.member);
  assert.equal(member.canReceive, false);
  assert.equal(view.people.find(({ id }) => id === target.people.owner).canReceive, true);
  const audit = await db.auditEvents.findOne({
    action: 'form.notifications_changed',
    'resource.id': target.formId,
  });
  assert.deepEqual(audit.details, { recipients: 1 });
});

test('a public response writes the verified domain, so a release at the same time conflicts', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db);
  await submit(service, target);
  const domain = await db.websiteDomains.findOne({ _id: target.domainId });
  assert.equal(domain.intakeSequence, 1);
});

test(
  'through Mailpit, each recipient receives a message addressed to them alone',
  { skip: !process.env.NITHLY_TEST_MAILPIT_URL && 'no Mailpit in this run' },
  async (context) => {
    const mailpit = process.env.NITHLY_TEST_MAILPIT_URL;
    const { db, runJob, service } = await start(context, {
      AUTH_MAIL_TRANSPORT: 'mailpit',
      AUTH_MAILPIT_URL: mailpit,
      RESEND_API_KEY: undefined,
    });
    const target = await fixture(db);
    const { submissionId } = await submit(service, target);
    assert.equal((await runJob(submissionId)).status, 'succeeded');
    for (const userId of [target.people.owner, target.people.partner]) {
      const address = target.email(userId);
      const search = new URL('/api/v1/search', mailpit);
      search.searchParams.set('query', `to:"${address}"`);
      const { messages } = await (await fetch(search)).json();
      assert.equal(messages.length, 1);
      assert.deepEqual(
        messages[0].To.map(({ Address }) => Address),
        [address],
      );
      assert.equal(messages[0].Subject, 'New response to Contact form');
    }
  },
);
