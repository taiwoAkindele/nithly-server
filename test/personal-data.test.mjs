import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { formDefinition } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf, roomForEmail } from './database.mjs';
import { Erasure } from '../dist/platform/erasure/erasure.js';
import { JobQueue } from '../dist/platform/jobs/job-queue.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { collections } from './collection-manifest.mjs';
import { PersonalData } from '../dist/modules/personal-data/personal-data.service.js';
import { Responses } from '../dist/modules/responses/responses.service.js';
import {
  RetentionSweep,
  retentionBatch,
  retentionJobKey,
} from '../dist/modules/retention/retention.service.js';
import { SubmissionService } from '../dist/modules/submissions/submissions.service.js';
import { notifyJobKey } from '../dist/modules/notifications/notifications.service.js';

const origin = 'http://127.0.0.1:5173';
const day = 86_400_000;

const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      JOB_RUNNER: 'off',
      APP_ORIGIN: origin,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      AUTH_MAIL_TRANSPORT: 'mailpit',
      AUTH_MAILPIT_URL: 'http://127.0.0.1:9',
      AUTH_EMAIL_FROM: 'team@example.test',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const db = databaseOf(app);
  await roomForEmail(db);
  const sessionFor = async (userId) => {
    const token = randomBytes(32).toString('base64url');
    await db.sessions.insertOne({
      _id: tokenHash(token),
      userId,
      expiresAt: new Date(Date.now() + day),
    });
    return `nithly_session=${token}`;
  };
  const call = (path, cookie, { body, method = body ? 'POST' : 'GET' } = {}) =>
    fetch(`${url}${path.startsWith('/api/') ? path : `/api/v1${path}`}`, {
      method,
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  return {
    db,
    call,
    sessionFor,
    personal: app.get(PersonalData),
    responses: app.get(Responses),
    submissions: app.get(SubmissionService),
    jobs: app.get(JobQueue),
    runner: app.get(JobRunner),
    erasure: app.get(Erasure),
    retention: app.get(RetentionSweep),
  };
};

const fieldId = () => `fld_${randomBytes(12).toString('base64url')}`;

/** An owner, a member, one website and two live forms that both ask for an email. */
const fixture = async (db) => {
  const now = new Date();
  const ids = { name: fieldId(), email: fieldId(), budget: fieldId() };
  const definition = formDefinition.parse({
    title: 'Contact us',
    successMessage: 'Thanks.',
    fields: [
      { id: ids.name, type: 'short_text', label: 'Name', required: true, maxLength: 120 },
      { id: ids.email, type: 'email', label: 'Email', required: true },
      { id: ids.budget, type: 'number', label: 'Budget', required: false, integer: true },
    ],
    emailFieldId: ids.email,
    privacy: {
      policyUrl: null,
      retentionDays: null,
      marketingConsent: { purpose: 'News', wording: 'Send me news.' },
    },
  });
  const orgId = randomUUID();
  const people = { owner: randomUUID(), member: randomUUID() };
  await db.users.insertMany(
    Object.values(people).map((userId) => ({
      _id: userId,
      issuer: 'synthetic',
      subject: userId,
      email: `${userId}@example.test`,
    })),
  );
  await db.memberships.insertMany([
    { _id: randomUUID(), orgId, userId: people.owner, role: 'owner' },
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
  const forms = [];
  for (const name of ['Contact form', 'Quote form']) {
    const formId = randomUUID();
    const versionId = randomUUID();
    await db.forms.insertOne({
      _id: formId,
      orgId,
      websiteId,
      publicId: randomBytes(16).toString('base64url'),
      name,
      status: 'live',
      draft: definition,
      draftRevision: 1,
      revision: 1,
      currentVersionId: versionId,
      currentVersion: 1,
      notifyUserIds: [people.owner],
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
    forms.push({ formId, versionId });
  }
  return { orgId, websiteId, forms, ids, people };
};

/** A stored response with its conversion and, when consent was given, its consent record. */
const store = async (
  db,
  target,
  { form = target.forms[0], email = 'ada@example.test', consent = true, ...overrides } = {},
) => {
  const submission = {
    _id: randomUUID(),
    orgId: target.orgId,
    websiteId: target.websiteId,
    formId: form.formId,
    environment: 'production',
    source: 'hosted',
    versionId: form.versionId,
    version: 1,
    answers: { [target.ids.name]: 'Ada Synthetic', [target.ids.email]: email },
    email,
    status: 'accepted',
    signals: [],
    marketingConsent: consent ? 'given' : 'not_given',
    receivedAt: new Date(Date.now() - day),
    retainUntil: new Date(Date.now() + 300 * day),
    ...overrides,
  };
  await db.submissions.insertOne(submission);
  await db.conversions.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    websiteId: target.websiteId,
    formId: form.formId,
    submissionId: submission._id,
    type: 'form_submission',
    status: 'counted',
    occurredAt: submission.receivedAt,
    updatedAt: submission.receivedAt,
  });
  await db.submissionEvents.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    submissionId: submission._id,
    type: 'received',
    at: submission.receivedAt,
  });
  await db.submissionReceipts.insertOne({
    _id: randomUUID(),
    formId: form.formId,
    fingerprint: 'synthetic',
    submissionId: submission._id,
    status: 'accepted',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + day),
  });
  if (consent) {
    await db.consentRecords.insertOne({
      _id: randomUUID(),
      orgId: target.orgId,
      websiteId: target.websiteId,
      formId: form.formId,
      submissionId: submission._id,
      versionId: form.versionId,
      purpose: 'News',
      wording: 'Send me news.',
      wordingDigest: 'synthetic',
      email,
      status: 'given',
      history: [{ status: 'given', at: submission.receivedAt, channel: 'form' }],
      createdAt: submission.receivedAt,
      updatedAt: submission.receivedAt,
    });
  }
  return submission;
};

const rejects = (promise, status, code) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.getStatus(), status);
    if (code) {
      assert.equal(error.getResponse().code, code);
    }
    return true;
  });

const noPersonalData = (value) => {
  const text = JSON.stringify(value);
  assert.ok(!text.includes('example.test'), text);
  assert.ok(!text.includes('Synthetic'), text);
};

test('a person is found across forms and environments, only within the workspace', async (context) => {
  const { db, personal } = await start(context);
  const target = await fixture(db);
  const other = await fixture(db);
  const first = await store(db, target);
  const second = await store(db, target, {
    form: target.forms[1],
    consent: false,
    environment: 'development',
    source: 'test',
  });
  await store(db, target, { email: 'someone@example.test' });
  await store(db, other);

  const found = await personal.search(target.orgId, target.people.owner, 'ada@example.test');
  assert.equal(found.total, 2);
  assert.deepEqual(found.records.map(({ id }) => id).sort(), [first._id, second._id].sort());
  const contact = found.records.find(({ id }) => id === first._id);
  assert.equal(contact.form.name, 'Contact form');
  assert.equal(contact.website.name, 'Synthetic site');
  assert.equal(contact.consent, 'given');
  assert.equal(found.records.find(({ id }) => id === second._id).consent, 'not_given');
  await rejects(personal.search(target.orgId, target.people.member, 'ada@example.test'), 403);
});

test('a correction is checked against the question and recorded without the old value', async (context) => {
  const { db, personal, responses } = await start(context);
  const target = await fixture(db);
  const [form] = target.forms;
  const submission = await store(db, target);
  const correct = (fieldId, value, userId = target.people.owner) =>
    personal.correct(
      target.orgId,
      userId,
      form.formId,
      submission._id,
      { fieldId, value },
      randomUUID(),
    );

  const corrected = await correct(target.ids.name, 'Ada Corrected');
  assert.deepEqual(corrected.answers.find(({ fieldId }) => fieldId === target.ids.name).values, [
    'Ada Corrected',
  ]);
  assert.equal(corrected.corrections.length, 1);
  assert.equal(corrected.corrections[0].label, 'Name');
  const stored = await db.submissions.findOne({ _id: submission._id });
  assert.deepEqual(Object.keys(stored.corrections[0]).sort(), ['at', 'by', 'fieldId']);

  // The number question must hold a whole number; the email question an address.
  await assert.rejects(correct(target.ids.budget, '12.5'), (error) => {
    assert.equal(error.getStatus(), 422);
    assert.equal(error.getResponse().fields.value, 'Enter a whole number.');
    return true;
  });
  await rejects(correct(target.ids.name, ''), 422);
  await rejects(correct('fld_AAAAAAAAAAAAAAAA', 'x'), 422);

  // Correcting the email question moves the response, and its consent evidence, to the new address.
  await correct(target.ids.email, 'Ada.New@Example.TEST');
  const moved = await db.submissions.findOne({ _id: submission._id });
  assert.equal(moved.email, 'ada.new@example.test');
  assert.equal(
    (await db.consentRecords.findOne({ submissionId: submission._id })).email,
    'ada.new@example.test',
  );

  // The same value again changes nothing.
  await correct(target.ids.name, 'Ada Corrected');
  assert.equal((await db.submissions.findOne({ _id: submission._id })).corrections.length, 2);

  const events = await db.auditEvents
    .find({ orgId: target.orgId, action: 'submission.corrected' })
    .toArray();
  assert.equal(events.length, 2);
  noPersonalData(events);
  await rejects(correct(target.ids.name, 'Member', target.people.member), 403);

  const detail = await responses.detail(
    target.orgId,
    target.people.owner,
    form.formId,
    submission._id,
  );
  assert.deepEqual(
    detail.events.map(({ type }) => type),
    ['received', 'corrected', 'corrected'],
  );
});

test('a restricted response is kept, but not exported, emailed about or corrected', async (context) => {
  const { db, personal, responses, jobs } = await start(context);
  const target = await fixture(db);
  const [form] = target.forms;
  const submission = await store(db, target);
  await store(db, target, { email: 'bola@example.test' });
  await jobs.enqueue(undefined, {
    key: notifyJobKey(submission._id),
    type: 'submission.notify',
    orgId: target.orgId,
    payload: { submissionId: submission._id },
  });
  const restrict = (on) =>
    personal.restrict(
      target.orgId,
      target.people.owner,
      form.formId,
      submission._id,
      on,
      randomUUID(),
    );

  assert.deepEqual(await restrict(true), { restricted: true, changed: true });
  assert.deepEqual(await restrict(true), { restricted: true, changed: false });
  assert.equal((await db.jobs.findOne({ key: notifyJobKey(submission._id) })).status, 'cancelled');

  const exported = await responses.createExport(target.orgId, target.people.owner, form.formId, {
    environment: 'production',
    status: 'accepted',
  });
  assert.equal(exported.rows, 1);
  const listed = await responses.list(target.orgId, target.people.owner, form.formId, {
    environment: 'production',
    status: 'accepted',
    page: 1,
    pageSize: 20,
  });
  assert.equal(listed.items.find(({ id }) => id === submission._id).restricted, true);
  await rejects(
    personal.correct(
      target.orgId,
      target.people.owner,
      form.formId,
      submission._id,
      { fieldId: target.ids.name, value: 'Changed' },
      randomUUID(),
    ),
    409,
    'response_restricted',
  );
  const detail = await responses.detail(
    target.orgId,
    target.people.owner,
    form.formId,
    submission._id,
  );
  assert.equal(detail.restricted.by.id, target.people.owner);

  assert.deepEqual(await restrict(false), { restricted: false, changed: true });
  assert.equal((await db.submissions.findOne({ _id: submission._id })).restrictedAt, undefined);
  await rejects(
    personal.restrict(
      target.orgId,
      target.people.member,
      form.formId,
      submission._id,
      true,
      randomUUID(),
    ),
    403,
  );
});

test('withdrawing consent keeps the evidence and records who recorded it', async (context) => {
  const { db, personal } = await start(context);
  const target = await fixture(db);
  const first = await store(db, target);
  const second = await store(db, target, { form: target.forms[1] });

  const one = await personal.withdrawConsent(
    target.orgId,
    target.people.owner,
    target.forms[0].formId,
    first._id,
    randomUUID(),
  );
  assert.deepEqual(one, { withdrawn: 1 });
  const record = await db.consentRecords.findOne({ submissionId: first._id });
  assert.equal(record.status, 'withdrawn');
  assert.equal(record.wording, 'Send me news.');
  assert.deepEqual(
    record.history.map(({ status, channel, recordedBy }) => [status, channel, recordedBy]),
    [
      ['given', 'form', undefined],
      ['withdrawn', 'dashboard', target.people.owner],
    ],
  );

  const all = await personal.withdrawAll(
    target.orgId,
    target.people.owner,
    'ada@example.test',
    randomUUID(),
  );
  assert.deepEqual(all, { withdrawn: 1 });
  assert.equal((await db.consentRecords.findOne({ submissionId: second._id })).status, 'withdrawn');
  assert.deepEqual(
    await personal.withdrawAll(target.orgId, target.people.owner, 'ada@example.test', randomUUID()),
    { withdrawn: 0 },
  );
  const events = await db.auditEvents
    .find({ orgId: target.orgId, action: 'consent.withdrawn' })
    .toArray();
  assert.equal(events.length, 2);
  noPersonalData(events);
});

test('every module that keeps something about a response takes part in erasing it', async (context) => {
  const { db, personal, jobs, runner, erasure } = await start(context);

  // What the participants cover is exactly what the manifest says erasure reaches.
  const covered = erasure.coverage().flatMap(({ collections: names }) => names);
  assert.equal(new Set(covered).size, covered.length, 'each collection has one participant');
  const reached = Object.entries(collections)
    .filter(
      ([, { response, person }]) =>
        response === 'erased' || response === 'anonymised' || person === 'erased',
    )
    .map(([name]) => name);
  assert.deepEqual([...covered].sort(), reached.sort());
  // A contact outlives its responses (see contacts.test.mjs), so only what is about the response.
  const aboutResponse = reached.filter((name) => collections[name].response);

  const target = await fixture(db);
  const [form] = target.forms;
  const submission = await store(db, target);
  const key = notifyJobKey(submission._id);
  await jobs.enqueue(undefined, {
    key,
    type: 'submission.notify',
    orgId: target.orgId,
    payload: { submissionId: submission._id },
  });
  await db.notificationDeliveries.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    formId: form.formId,
    submissionId: submission._id,
    userId: target.people.owner,
    test: false,
    status: 'pending',
    attempts: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.contactActivity.insertOne({
    _id: `response:${submission._id}`,
    orgId: target.orgId,
    contactId: randomUUID(),
    type: 'response',
    at: new Date(),
    submissionId: submission._id,
    formId: form.formId,
  });
  await db.visitOutcomes.insertOne({
    _id: submission._id,
    orgId: target.orgId,
    visitId: randomUUID(),
    counted: true,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  const runId = randomUUID();
  await db.workflowRuns.insertOne({
    _id: runId,
    orgId: target.orgId,
    subjectId: submission._id,
    formId: form.formId,
    actions: [],
    status: 'succeeded',
  });
  await db.emailMessages.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    responseId: submission._id,
    formId: form.formId,
    origin: { runId, actionId: randomUUID() },
    recipient: 'a'.repeat(64),
    status: 'accepted',
  });
  const about = (name) =>
    name === 'workflow_runs'
      ? { subjectId: submission._id }
      : name === 'email_messages'
        ? { responseId: submission._id }
        : ['submissions', 'visit_outcomes'].includes(name)
          ? { _id: submission._id }
          : { submissionId: submission._id };
  const traces = async () => {
    const found = {};
    for (const name of aboutResponse) {
      const documents = await db.collection(name).find(about(name)).toArray();
      found[name] =
        collections[name].response === 'erased'
          ? documents.length
          : documents.filter(
              ({ responseDeletedAt, fingerprint }) =>
                !(responseDeletedAt instanceof Date) && fingerprint !== 'erased',
            ).length;
    }
    return found;
  };
  // Every reached collection holds something about the response before, so the check is real.
  for (const [name, count] of Object.entries(await traces())) {
    assert.ok(count > 0, `${name} has a record to erase`);
  }

  await personal.deleteOne(
    target.orgId,
    target.people.owner,
    form.formId,
    submission._id,
    randomUUID(),
  );
  const none = Object.fromEntries(aboutResponse.map((name) => [name, 0]));
  assert.deepEqual(await traces(), none);
  assert.equal((await db.jobs.findOne({ key })).status, 'cancelled');

  // Even a job that was somehow left waiting finds nothing to tell, and recreates nothing.
  await db.jobs.updateOne({ key }, { $set: { status: 'pending', nextRunAt: new Date(0) } });
  await runner.runOnce({ keys: [key] });
  const job = await db.jobs.findOne({ key });
  assert.equal(job.status, 'cancelled');
  assert.equal(job.lastReason, 'submission_missing');
  assert.deepEqual(await traces(), none);
});

test('deleting a response erases it, keeps its conversion counted and stops its emails', async (context) => {
  const { db, personal, jobs, submissions } = await start(context);
  const target = await fixture(db);
  const [form] = target.forms;
  const submission = await store(db, target);
  const kept = await store(db, target, { email: 'bola@example.test' });
  await jobs.enqueue(undefined, {
    key: notifyJobKey(submission._id),
    type: 'submission.notify',
    orgId: target.orgId,
    payload: { submissionId: submission._id },
  });
  const delivery = {
    orgId: target.orgId,
    formId: form.formId,
    userId: target.people.owner,
    test: false,
    status: 'sent',
    attempts: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await db.notificationDeliveries.insertMany([
    { ...delivery, _id: randomUUID(), submissionId: submission._id },
    { ...delivery, _id: randomUUID(), submissionId: kept._id },
  ]);
  await rejects(
    personal.deleteOne(
      target.orgId,
      target.people.member,
      form.formId,
      submission._id,
      randomUUID(),
    ),
    403,
  );
  const other = await fixture(db);
  await rejects(
    personal.deleteOne(
      other.orgId,
      other.people.owner,
      other.forms[0].formId,
      submission._id,
      randomUUID(),
    ),
    404,
  );

  assert.deepEqual(
    await personal.deleteOne(
      target.orgId,
      target.people.owner,
      form.formId,
      submission._id,
      randomUUID(),
    ),
    { ok: true },
  );
  const scope = { submissionId: submission._id };
  assert.equal(await db.submissions.countDocuments({ _id: submission._id }), 0);
  assert.equal(await db.consentRecords.countDocuments(scope), 0);
  assert.equal(await db.submissionEvents.countDocuments(scope), 0);
  assert.ok(
    (await db.submissionReceipts.find(scope).toArray()).every(
      ({ fingerprint }) => fingerprint === 'erased',
    ),
    'a repeated request is still recognised, and nothing of the answers is kept',
  );
  assert.equal(await db.notificationDeliveries.countDocuments(scope), 0);
  assert.equal(await db.notificationDeliveries.countDocuments({ submissionId: kept._id }), 1);
  const conversion = await db.conversions.findOne(scope);
  assert.equal(conversion.status, 'counted');
  assert.ok(conversion.responseDeletedAt instanceof Date);
  assert.equal((await db.jobs.findOne({ key: notifyJobKey(submission._id) })).status, 'cancelled');
  assert.equal(await db.submissions.countDocuments({ _id: kept._id }), 1);
  const [event] = await db.auditEvents
    .find({ orgId: target.orgId, action: 'submission.deleted' })
    .toArray();
  const request = await db.deletionRequests.findOne({
    orgId: target.orgId,
    _id: event.details.request,
  });
  assert.equal(request.state, 'completed');
  assert.deepEqual(event.details, { formId: form.formId, request: request._id });

  // Deleted already, or reviewed at the same moment: one wins, the other finds nothing.
  const raced = await store(db, target, { email: 'cy@example.test' });
  const outcomes = await Promise.allSettled([
    personal.deleteOne(target.orgId, target.people.owner, form.formId, raced._id, randomUUID()),
    submissions.review({
      orgId: target.orgId,
      userId: target.people.owner,
      formId: form.formId,
      submissionId: raced._id,
      status: 'spam',
      requestId: randomUUID(),
    }),
  ]);
  assert.equal(outcomes[0].status, 'fulfilled');
  if (outcomes[1].status === 'rejected') {
    assert.equal(outcomes[1].reason.getStatus(), 404);
  }
  assert.equal(await db.submissions.countDocuments({ _id: raced._id }), 0);
});

test('deleting everything for an address needs it typed again, and has a limit', async (context) => {
  const { db, personal } = await start(context);
  const target = await fixture(db);
  await store(db, target);
  await store(db, target, { form: target.forms[1] });
  const kept = await store(db, target, { email: 'bola@example.test' });
  const remove = (email, confirm) =>
    personal.deleteAll(target.orgId, target.people.owner, { email, confirm }, randomUUID());

  await rejects(remove('ada@example.test', 'ada@example.com'), 422);
  assert.deepEqual(await remove('ada@example.test', 'ada@example.test'), {
    deleted: 2,
    contacts: 0,
  });
  assert.equal(
    await db.submissions.countDocuments({ orgId: target.orgId, email: 'ada@example.test' }),
    0,
  );
  assert.equal(await db.submissions.countDocuments({ _id: kept._id }), 1);
  const [event] = await db.auditEvents
    .find({ orgId: target.orgId, action: 'personal_data.deleted' })
    .toArray();
  const { request, ...details } = event.details;
  assert.deepEqual(details, { responses: 2, contacts: 0 });
  assert.equal((await db.deletionRequests.findOne({ _id: request })).state, 'completed');

  await db.submissions.insertMany(
    Array.from({ length: 501 }, () => ({
      _id: randomUUID(),
      orgId: target.orgId,
      websiteId: target.websiteId,
      formId: target.forms[0].formId,
      environment: 'production',
      source: 'hosted',
      versionId: target.forms[0].versionId,
      version: 1,
      answers: {},
      email: 'many@example.test',
      status: 'accepted',
      signals: [],
      receivedAt: new Date(),
      retainUntil: new Date(Date.now() + day),
    })),
  );
  await rejects(remove('many@example.test', 'many@example.test'), 422, 'too_many_records');
  assert.equal(
    await db.submissions.countDocuments({ orgId: target.orgId, email: 'many@example.test' }),
    501,
  );
});

test('a person’s copy is a single-use JSON download that keeps no address in the ticket', async (context) => {
  const { db, call, sessionFor } = await start(context);
  const target = await fixture(db);
  const confirmed = await store(db, target);
  await db.emailMessages.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    responseId: confirmed._id,
    formId: target.forms[0].formId,
    origin: { runId: randomUUID(), actionId: randomUUID() },
    recipient: 'a'.repeat(64),
    status: 'delivered',
    createdAt: new Date(),
    sentAt: new Date('2026-12-30T10:00:00Z'),
  });
  await store(db, target, { form: target.forms[1], consent: false, restrictedAt: new Date() });
  const owner = await sessionFor(target.people.owner);
  const member = await sessionFor(target.people.member);
  const exports = `/organizations/${target.orgId}/personal-data/exports`;

  assert.equal((await call(exports, member, { body: { email: 'ada@example.test' } })).status, 403);
  assert.equal(
    (await call(exports, owner, { body: { email: 'nobody@example.test' } })).status,
    404,
  );
  const created = await call(exports, owner, { body: { email: 'ADA@example.test' } });
  assert.equal(created.status, 201);
  const ticket = await created.json();
  assert.equal(ticket.rows, 2);
  const stored = await db.exportTickets.findOne({ _id: tokenHash(ticket.ticket) });
  assert.equal(stored.kind, 'person');
  assert.ok(!JSON.stringify(stored).includes('example.test'));

  const download = await call('/exports/download', owner, { body: { ticket: ticket.ticket } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.match(
    download.headers.get('content-disposition'),
    /^attachment; filename="personal-data-\d{4}-\d{2}-\d{2}\.json"$/,
  );
  const file = await download.json();
  assert.equal(file.responses.length, 2);
  const contact = file.responses.find(({ form }) => form === 'Contact form');
  assert.deepEqual(contact.answers.slice(0, 2), [
    { question: 'Name', answer: ['Ada Synthetic'] },
    { question: 'Email', answer: ['ada@example.test'] },
  ]);
  assert.equal(contact.marketingConsent.wording, 'Send me news.');
  assert.equal('privacyNotice' in contact, false);
  assert.deepEqual(contact.emails, [
    { type: 'confirmation', status: 'delivered', sentAt: '2026-12-30T10:00:00.000Z' },
  ]);
  // Restriction never limits the person's own copy.
  assert.equal(file.responses.find(({ form }) => form === 'Quote form').restricted, true);
  assert.equal(
    (await call('/exports/download', owner, { body: { ticket: ticket.ticket } })).status,
    404,
  );

  const [event] = await db.auditEvents
    .find({ orgId: target.orgId, action: 'personal_data.exported' })
    .toArray();
  assert.deepEqual(event.details, { responses: 2, consents: 1 });
});

test('expired responses are erased on schedule; restricted ones are held until lifted', async (context) => {
  const { db, retention, jobs } = await start(context);
  const target = await fixture(db);
  const past = new Date(Date.now() - day);
  const accepted = await store(db, target, { retainUntil: past });
  const spam = await store(db, target, { status: 'spam', retainUntil: past, consent: false });
  const test = await store(db, target, {
    environment: 'development',
    source: 'test',
    retainUntil: past,
    consent: false,
  });
  const restricted = await store(db, target, {
    retainUntil: past,
    restrictedAt: past,
    restrictedBy: target.people.owner,
  });
  const current = await store(db, target);
  await jobs.enqueue(undefined, {
    key: notifyJobKey(accepted._id),
    type: 'submission.notify',
    orgId: target.orgId,
    payload: { submissionId: accepted._id },
    runAt: new Date(Date.now() + day),
  });

  await db.notificationDeliveries.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    formId: target.forms[0].formId,
    submissionId: accepted._id,
    userId: target.people.owner,
    test: false,
    status: 'sent',
    attempts: 1,
    createdAt: past,
    updatedAt: past,
  });

  assert.deepEqual(await retention.sweep(new Date(), { orgId: target.orgId }), { erased: 3 });
  // Team email delivery records go with their response.
  assert.equal(await db.notificationDeliveries.countDocuments({ submissionId: accepted._id }), 0);
  const gone = [accepted._id, spam._id, test._id];
  const scope = { submissionId: { $in: gone } };
  assert.equal(await db.submissions.countDocuments({ _id: { $in: gone } }), 0);
  assert.equal(await db.consentRecords.countDocuments(scope), 0);
  assert.equal(await db.submissionEvents.countDocuments(scope), 0);
  assert.ok(
    (await db.submissionReceipts.find(scope).toArray()).every(
      ({ fingerprint }) => fingerprint === 'erased',
    ),
    'a repeated request is still recognised, and nothing of the answers is kept',
  );
  // Conversions stay counted, with nothing personal behind them.
  const conversions = await db.conversions.find(scope).toArray();
  assert.equal(conversions.length, 3);
  assert.ok(conversions.every((conversion) => conversion.responseDeletedAt instanceof Date));
  const job = await jobs.find(notifyJobKey(accepted._id));
  assert.equal(job.status, 'cancelled');
  assert.equal(job.lastReason, 'retention_expired');
  // Held: restricted; kept: not yet due.
  assert.equal(
    await db.submissions.countDocuments({ _id: { $in: [restricted._id, current._id] } }),
    2,
  );

  const audit = await db.auditEvents
    .find({ orgId: target.orgId, action: 'submissions.expired' })
    .toArray();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorUserId, 'retention');
  assert.deepEqual(audit[0].details, { responses: 3 });
  noPersonalData(audit);

  // Lifting the restriction lets the next sweep erase it.
  await db.submissions.updateOne(
    { _id: restricted._id },
    { $unset: { restrictedAt: true, restrictedBy: true } },
  );
  assert.deepEqual(await retention.sweep(new Date(), { orgId: target.orgId }), { erased: 1 });
  assert.equal(await db.submissions.countDocuments({ _id: restricted._id }), 0);
  assert.deepEqual(await retention.sweep(new Date(), { orgId: target.orgId }), { erased: 0 });
});

test('the sweep works in bounded batches and is scheduled once per hour', async (context) => {
  const { db, retention, jobs } = await start(context);
  const target = await fixture(db);
  const past = new Date(Date.now() - day);
  const base = {
    orgId: target.orgId,
    websiteId: target.websiteId,
    formId: target.forms[0].formId,
    environment: 'production',
    source: 'hosted',
    versionId: target.forms[0].versionId,
    version: 1,
    answers: {},
    status: 'accepted',
    signals: [],
    receivedAt: past,
    retainUntil: past,
  };
  await db.submissions.insertMany(
    Array.from({ length: retentionBatch + 1 }, () => ({ ...base, _id: randomUUID() })),
  );
  assert.deepEqual(await retention.sweep(new Date(), { orgId: target.orgId }), {
    erased: retentionBatch + 1,
  });
  const audit = await db.auditEvents
    .find({ orgId: target.orgId, action: 'submissions.expired' })
    .toArray();
  assert.deepEqual(
    audit.map((event) => event.details.responses).sort((a, b) => a - b),
    [1, retentionBatch],
  );

  // One key per hour: scheduling the same hour twice queues one job.
  const hour = new Date('2099-01-01T10:15:00.000Z');
  assert.equal(retentionJobKey(hour), 'retention-sweep:2099-01-01T10:00:00.000Z');
  assert.deepEqual(await retention.schedule(hour), { created: true });
  assert.deepEqual(await retention.schedule(new Date('2099-01-01T10:59:00.000Z')), {
    created: false,
  });
  const queued = await jobs.find(retentionJobKey(hour));
  assert.equal(queued.type, 'retention.sweep');
  await db.jobs.deleteOne({ _id: queued._id });
});
