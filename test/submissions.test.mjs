import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import {
  formDefinition,
  intakeBodyLimitBytes,
  largestSubmissionBytes,
  retentionDefaults,
} from '@nithly/contracts';
import { checkAnswers } from '../dist/modules/submissions/answers.js';
import { createApp } from '../dist/app.js';
import { issueAttempt, readAttempt } from '../dist/modules/submissions/attempt-token.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { SubmissionService, classify } from '../dist/modules/submissions/submissions.service.js';
import { notifyJobKey } from '../dist/modules/notifications/notifications.service.js';
import { workspaceFixture } from './workspace-fixture.mjs';

const secret = randomBytes(32).toString('hex');

const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: 'http://127.0.0.1:5173',
      PUBLIC_ORIGIN: 'http://forms.nithly.localhost:3001',
      FORMS_SECRET: secret,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      JOB_RUNNER: 'off',
    }),
  );
  context.after(() => app.close());
  return { db: databaseOf(app), service: app.get(SubmissionService) };
};

const fieldId = () => `fld_${randomBytes(12).toString('base64url')}`;
const optionId = () => `opt_${randomBytes(12).toString('base64url')}`;

/** A synthetic form: a name, an email, a topic and a message. */
const definitionWith = (overrides = {}) => {
  const ids = { name: fieldId(), email: fieldId(), topic: fieldId(), message: fieldId() };
  const options = { sales: optionId(), support: optionId() };
  const definition = {
    title: 'Contact us',
    successMessage: 'Thanks, we’ll be in touch.',
    fields: [
      { id: ids.name, type: 'short_text', label: 'Name', required: true, maxLength: 120 },
      { id: ids.email, type: 'email', label: 'Email', required: true },
      {
        id: ids.topic,
        type: 'single_choice',
        label: 'Topic',
        required: false,
        options: [
          { id: options.sales, label: 'Sales' },
          { id: options.support, label: 'Support' },
        ],
      },
      { id: ids.message, type: 'long_text', label: 'Message', required: false, maxLength: 2000 },
    ],
    emailFieldId: ids.email,
    privacy: {
      purpose: 'To answer your enquiry.',
      lawfulBasis: 'legitimate_interests',
      notice: 'We use your details only to reply to you.',
      policyUrl: null,
      retentionDays: null,
      marketingConsent: null,
    },
    ...overrides,
  };
  return { definition: formDefinition.parse(definition), ids, options };
};

/** A workspace with an owner and a member, a verified website, and a live form. */
const fixture = async (db, { definitionOverrides, privacy, accepted = true } = {}) => {
  const now = new Date();
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const websiteId = randomUUID();
  const formId = randomUUID();
  const versionId = randomUUID();
  const publicId = randomBytes(16).toString('base64url');
  const { definition, ids, options } = definitionWith(definitionOverrides);
  await db.users.insertMany(
    [ownerId, memberId].map((id) => ({
      _id: id,
      issuer: 'synthetic',
      subject: id,
      email: `${id}@example.test`,
    })),
  );
  await db.memberships.insertMany([
    { _id: randomUUID(), orgId, userId: ownerId, role: 'owner' },
    { _id: randomUUID(), orgId, userId: memberId, role: 'member' },
  ]);
  await db.websites.insertOne({
    _id: websiteId,
    orgId,
    name: 'Synthetic site',
    status: 'active',
    createdBy: ownerId,
    createdAt: now,
    updatedAt: now,
    revision: 1,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  await db.websiteDomains.insertOne({
    _id: randomUUID(),
    orgId,
    websiteId,
    hostname: `${randomUUID()}.example.test`,
    primary: true,
    status: 'verified',
    createdAt: now,
    verifiedAt: now,
  });
  await db.forms.insertOne({
    _id: formId,
    orgId,
    websiteId,
    publicId,
    name: 'Contact',
    status: 'live',
    draft: definition,
    draftRevision: 1,
    revision: 1,
    currentVersionId: versionId,
    currentVersion: 1,
    createdBy: ownerId,
    createdAt: now,
    updatedAt: now,
  });
  await db.formVersions.insertOne({
    _id: versionId,
    orgId,
    websiteId,
    formId,
    version: 1,
    definition,
    publishedBy: ownerId,
    publishedAt: now,
  });
  await workspaceFixture(db, {
    orgId,
    ownerId,
    accepted,
    now,
    ...(privacy !== undefined && { privacy }),
  });
  return { orgId, ownerId, memberId, websiteId, formId, versionId, publicId, ids, options };
};

/** A token issued long enough ago that timing is not a signal. */
const tokenFor = (target, versionId = target.versionId, issuedAt = new Date(Date.now() - 60_000)) =>
  issueAttempt(secret, target.formId, versionId, issuedAt);

const answersFor = (target, overrides = {}) => ({
  [target.ids.name]: 'Ada Synthetic',
  [target.ids.email]: 'Ada.Synthetic@Example.TEST',
  [target.ids.topic]: target.options.support,
  [target.ids.message]: 'Hello\r\nthere',
  ...overrides,
});

const submit = (service, target, overrides = {}) =>
  service.submitPublic({
    channel: 'hosted',
    publicId: target.publicId,
    token: overrides.token ?? tokenFor(target),
    answers: overrides.answers ?? answersFor(target),
    client: overrides.client ?? randomUUID(),
    ...overrides,
  });

const counts = async (db, target) => ({
  submissions: await db.submissions.countDocuments({ formId: target.formId }),
  conversions: await db.conversions.countDocuments({ formId: target.formId }),
  jobs: await db.jobs.countDocuments({
    'payload.submissionId': { $exists: true },
    orgId: target.orgId,
  }),
});

const rejectsWith = (promise, code) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.getResponse?.().code, code);
    return true;
  });

test('a published form must fit the intake body limit, with stable unique identifiers', () => {
  const { definition } = definitionWith();
  const duplicate = structuredClone(definition);
  duplicate.fields[1].id = duplicate.fields[0].id;
  assert.equal(formDefinition.safeParse(duplicate).success, false);

  const sharedOption = structuredClone(definition);
  sharedOption.fields.push({
    id: fieldId(),
    type: 'multiple_choice',
    label: 'Also',
    required: false,
    options: [{ id: sharedOption.fields[2].options[0].id, label: 'Again' }],
  });
  assert.equal(formDefinition.safeParse(sharedOption).success, false);

  const wrongEmail = { ...definition, emailFieldId: definition.fields[0].id };
  assert.equal(formDefinition.safeParse(wrongEmail).success, false);

  const longFields = Array.from({ length: 30 }, () => ({
    id: fieldId(),
    type: 'long_text',
    label: 'Story',
    required: false,
    maxLength: 5000,
  }));
  assert.equal(
    formDefinition.safeParse({ ...definition, fields: longFields, emailFieldId: null }).success,
    false,
  );

  // The largest form that is accepted really does fit: every answer at its maximum length, in
  // four-byte characters (one code point each), URL-encoded, plus a token and the honeypot.
  const fitting = [];
  for (const field of longFields) {
    fitting.push(field);
    if (largestSubmissionBytes(fitting) > intakeBodyLimitBytes) {
      fitting.pop();
      break;
    }
  }
  const largest = { ...definition, fields: fitting, emailFieldId: null };
  assert.equal(formDefinition.safeParse(largest).success, true);
  const body = new URLSearchParams([
    ['token', 'x'.repeat(512)],
    ['_hp', ''],
    ...fitting.map((field) => [field.id, '😀'.repeat(field.maxLength)]),
  ]).toString();
  assert.ok(Buffer.byteLength(body) <= intakeBodyLimitBytes);
});

test('answers are checked against the version and normalised', () => {
  const { definition, ids, options } = definitionWith();
  const valid = checkAnswers(definition, {
    [ids.name]: '  Ada  ',
    [ids.email]: 'Ada.Synthetic@Example.TEST',
    [ids.topic]: options.sales,
    [ids.message]: 'Line one\r\nLine two',
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.answers[ids.name], 'Ada');
  assert.equal(valid.answers[ids.email], 'Ada.Synthetic@example.test');
  assert.equal(valid.email, 'ada.synthetic@example.test');
  assert.equal(valid.answers[ids.message], 'Line one\nLine two');

  assert.deepEqual(checkAnswers(definition, { [ids.name]: 'Ada', other: 'x' }), {
    ok: false,
    unknownFields: true,
  });
  assert.deepEqual(
    checkAnswers(definition, { [ids.name]: '', [ids.email]: 'nope', [ids.topic]: optionId() })
      .errors,
    {
      [ids.name]: 'required',
      [ids.email]: 'invalid_email',
      [ids.topic]: 'invalid_option',
    },
  );
  assert.equal(
    checkAnswers(definition, { [ids.name]: 'a'.repeat(121), [ids.email]: 'a@example.test' }).errors[
      ids.name
    ],
    'too_long',
  );
  assert.equal(
    checkAnswers(definition, { [ids.name]: 'Ada\nNewline', [ids.email]: 'a@example.test' }).errors[
      ids.name
    ],
    'invalid_text',
  );
  assert.equal(
    checkAnswers(definition, { [ids.name]: 'Ada\u0000', [ids.email]: 'a@example.test' }).errors[
      ids.name
    ],
    'invalid_text',
  );

  const phone = fieldId();
  const count = fieldId();
  const picks = fieldId();
  const [a, b, c] = [optionId(), optionId(), optionId()];
  const rich = formDefinition.parse({
    ...definition,
    fields: [
      ...definition.fields,
      { id: phone, type: 'phone', label: 'Phone', required: false },
      {
        id: count,
        type: 'number',
        label: 'Seats',
        required: false,
        integer: true,
        min: 1,
        max: 50,
      },
      {
        id: picks,
        type: 'multiple_choice',
        label: 'Interests',
        required: false,
        maxSelected: 2,
        options: [
          { id: a, label: 'A' },
          { id: b, label: 'B' },
          { id: c, label: 'C' },
        ],
      },
    ],
  });
  const base = { [ids.name]: 'Ada', [ids.email]: 'a@example.test' };
  const ok = checkAnswers(rich, {
    ...base,
    [phone]: '+234 (0) 801-234-5678',
    [count]: '12',
    [picks]: [b, a, b],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.answers[count], 12);
  assert.deepEqual(ok.answers[picks], [a, b]);
  const bad = checkAnswers(rich, { ...base, [phone]: '12', [count]: '1.5', [picks]: [a, b, c] });
  assert.deepEqual(bad.errors, {
    [phone]: 'invalid_phone',
    [count]: 'invalid_number',
    [picks]: 'too_many',
  });
});

test('attempt tokens are signed, expire after 24 hours and are bound to their secret', () => {
  const now = new Date();
  const token = issueAttempt(secret, 'form', 'version', now);
  assert.equal(readAttempt(secret, token, now).ok, true);
  assert.equal(readAttempt(randomBytes(32).toString('hex'), token, now).reason, 'invalid');
  const [payload, mac] = token.split('.');
  const forged = Buffer.from(
    JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), v: 'other' }),
  ).toString('base64url');
  assert.equal(readAttempt(secret, `${forged}.${mac}`, now).reason, 'invalid');
  assert.equal(
    readAttempt(secret, token, new Date(now.getTime() + 24 * 3_600_000 + 1)).reason,
    'expired',
  );
  assert.equal(
    readAttempt(secret, issueAttempt(secret, 'f', 'v', new Date(now.getTime() + 600_000)), now)
      .reason,
    'invalid',
  );
  assert.equal(readAttempt(secret, 42, now).reason, 'invalid');
});

test('spam needs a strong signal or two weak ones', () => {
  assert.equal(classify([]), 'accepted');
  assert.equal(classify(['too_fast']), 'accepted');
  assert.equal(classify(['burst']), 'accepted');
  assert.equal(classify(['too_fast', 'burst']), 'spam');
  assert.equal(classify(['honeypot']), 'spam');
});

test('an accepted submission is stored with its conversion, event and notification job', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db, {
    privacy: {
      controllerName: 'Synthetic Ltd',
      privacyEmail: 'privacy@example.test',
      privacyPolicyUrl: 'https://example.test/privacy',
      retention: { acceptedDays: 180, spamDays: 14, testDays: 7 },
    },
  });

  const outcome = await submit(service, target);
  assert.deepEqual(Object.keys(outcome).sort(), ['replayed', 'status', 'submissionId']);
  assert.equal(outcome.status, 'accepted');
  assert.equal(outcome.replayed, false);

  const stored = await db.submissions.findOne({ _id: outcome.submissionId });
  assert.equal(stored.orgId, target.orgId);
  assert.equal(stored.environment, 'production');
  assert.equal(stored.source, 'hosted');
  assert.equal(stored.versionId, target.versionId);
  assert.equal(stored.version, 1);
  assert.equal(stored.email, 'ada.synthetic@example.test');
  assert.equal(stored.answers[target.ids.message], 'Hello\nthere');
  assert.deepEqual(stored.signals, []);
  assert.equal(stored.marketingConsent, undefined);
  const kept = (stored.retainUntil - stored.receivedAt) / 86_400_000;
  assert.equal(kept, 180);

  const conversion = await db.conversions.findOne({ submissionId: outcome.submissionId });
  assert.equal(conversion.type, 'form_submission');
  assert.equal(conversion.status, 'counted');
  const job = await db.jobs.findOne({ key: notifyJobKey(outcome.submissionId) });
  assert.equal(job.status, 'pending');
  assert.deepEqual(job.payload, { submissionId: outcome.submissionId });
  const events = await db.submissionEvents.find({ submissionId: outcome.submissionId }).toArray();
  assert.deepEqual(
    events.map(({ type }) => type),
    ['received'],
  );
  assert.equal(JSON.stringify(events).includes('Ada'), false);
  const receipt = await db.submissionReceipts.findOne({ submissionId: outcome.submissionId });
  assert.equal(JSON.stringify(receipt).includes('Ada'), false);
  assert.equal(
    Math.round((receipt.expiresAt - receipt.createdAt) / 86_400_000),
    retentionDefaults.receiptDays,
  );
});

test('a retry of the same attempt is answered once; different answers conflict', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db);
  const token = tokenFor(target);
  const client = randomUUID();

  const outcomes = await Promise.all(
    Array.from({ length: 5 }, () => submit(service, target, { token, client })),
  );
  const ids = new Set(outcomes.map(({ submissionId }) => submissionId));
  assert.equal(ids.size, 1);
  assert.equal(outcomes.filter(({ replayed }) => !replayed).length, 1);
  assert.deepEqual(await counts(db, target), { submissions: 1, conversions: 1, jobs: 1 });

  // Whitespace that normalises away is the same answer.
  const again = await submit(service, target, {
    token,
    answers: answersFor(target, { [target.ids.name]: '  Ada Synthetic ' }),
  });
  assert.equal(again.replayed, true);
  await rejectsWith(
    submit(service, target, {
      token,
      answers: answersFor(target, { [target.ids.name]: 'Someone Else' }),
    }),
    'submission_conflict',
  );
  assert.deepEqual(await counts(db, target), { submissions: 1, conversions: 1, jobs: 1 });
});

test('a retry after the form closed gets the original outcome; a new attempt is refused', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db);
  const token = tokenFor(target);
  const first = await submit(service, target, { token });

  await db.forms.updateOne({ _id: target.formId }, { $set: { status: 'closed' } });
  const retry = await submit(service, target, { token });
  assert.equal(retry.submissionId, first.submissionId);
  assert.equal(retry.replayed, true);
  await rejectsWith(submit(service, target), 'form_closed');

  await db.forms.updateOne({ _id: target.formId }, { $set: { status: 'archived' } });
  assert.equal((await submit(service, target, { token })).replayed, true);
  assert.deepEqual(await counts(db, target), { submissions: 1, conversions: 1, jobs: 1 });
});

test('closed forms, archived websites and released domains take nothing', async (context) => {
  const { db, service } = await start(context);
  for (const [label, change] of [
    [
      'draft',
      (target) => db.forms.updateOne({ _id: target.formId }, { $set: { status: 'draft' } }),
    ],
    [
      'closed',
      (target) => db.forms.updateOne({ _id: target.formId }, { $set: { status: 'closed' } }),
    ],
    [
      'website archived',
      (target) =>
        db.websites.updateOne({ _id: target.websiteId }, { $set: { status: 'archived' } }),
    ],
    [
      'domain released',
      (target) =>
        db.websiteDomains.updateOne(
          { websiteId: target.websiteId },
          { $set: { status: 'released' } },
        ),
    ],
    [
      'domain unverified',
      (target) =>
        db.websiteDomains.updateOne(
          { websiteId: target.websiteId },
          { $set: { status: 'unverified' } },
        ),
    ],
    // The production gate: privacy and Nithly's approval, not only a verified domain.
    [
      'agreements not accepted',
      (target) =>
        db.privacySettings.updateOne(
          { orgId: target.orgId },
          { $unset: { agreementsAccepted: true } },
        ),
    ],
    [
      'under review',
      (target) =>
        db.organizations.updateOne(
          { _id: target.orgId },
          {
            $set: { collectionHold: { status: 'review', reason: 'support_flag', at: new Date() } },
          },
        ),
    ],
    [
      'suspended',
      (target) =>
        db.organizations.updateOne(
          { _id: target.orgId },
          { $set: { collectionHold: { status: 'suspended', reason: 'other', at: new Date() } } },
        ),
    ],
    ['no privacy settings', (target) => db.privacySettings.deleteOne({ orgId: target.orgId })],
    [
      'retention not confirmed',
      (target) =>
        db.privacySettings.updateOne({ orgId: target.orgId }, { $unset: { retention: true } }),
    ],
    [
      'no privacy contact',
      (target) =>
        db.privacySettings.updateOne({ orgId: target.orgId }, { $unset: { privacyEmail: true } }),
    ],
  ]) {
    const target = await fixture(db);
    await change(target);
    const token = tokenFor(target);
    await rejectsWith(submit(service, target, { token }), 'form_closed');
    assert.deepEqual(await counts(db, target), { submissions: 0, conversions: 0, jobs: 0 }, label);
    // A refused attempt leaves no receipt, so the same page can send once the form reopens.
    assert.equal(await db.submissionReceipts.countDocuments({ formId: target.formId }), 0, label);
  }

  const target = await fixture(db);
  await rejectsWith(submit(service, target, { publicId: 'unknown-form' }), 'not_found');
  const other = await fixture(db);
  await rejectsWith(submit(service, target, { token: tokenFor(other) }), 'not_found');
  await rejectsWith(submit(service, target, { token: 'not-a-token' }), 'bad_request');
  await rejectsWith(
    submit(service, target, {
      token: tokenFor(target, target.versionId, new Date(Date.now() - 25 * 3_600_000)),
    }),
    'attempt_expired',
  );
  await rejectsWith(
    submit(service, target, { answers: { ...answersFor(target), extra: 'x' } }),
    'bad_request',
  );
  await rejectsWith(
    submit(service, target, { answers: answersFor(target, { [target.ids.email]: 'nope' }) }),
    'validation_failed',
  );
  assert.deepEqual(await counts(db, target), { submissions: 0, conversions: 0, jobs: 0 });
});

test('a close or archive committed during a submission is honoured', async (context) => {
  const { db, service } = await start(context);
  for (const [label, collection, id, change] of [
    ['form', 'forms', 'formId', { $set: { status: 'closed' }, $inc: { revision: 1 } }],
    ['website', 'websites', 'websiteId', { $set: { status: 'archived' }, $inc: { revision: 1 } }],
    [
      'suspended at the same moment',
      'organizations',
      'orgId',
      {
        $set: { collectionHold: { status: 'suspended', reason: 'reported_abuse', at: new Date() } },
        $inc: { intakeSequence: 1 },
      },
    ],
  ]) {
    const target = await fixture(db);
    const session = db.client.startSession();
    session.startTransaction();
    await db[collection].updateOne({ _id: target[id] }, change, { session });
    // The submission conflicts with the uncommitted change and waits for it.
    const pending = submit(service, target);
    await sleep(300);
    await session.commitTransaction();
    await session.endSession();
    await rejectsWith(pending, 'form_closed');
    assert.deepEqual(await counts(db, target), { submissions: 0, conversions: 0, jobs: 0 }, label);
  }
});

test('a replaced version is accepted for attempts begun before it was replaced', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db);
  const before = tokenFor(target, target.versionId, new Date(Date.now() - 120_000));
  const retiredAt = new Date(Date.now() - 60_000);
  const nextId = randomUUID();
  const { definition } = definitionWith();
  await db.formVersions.insertOne({
    _id: nextId,
    orgId: target.orgId,
    websiteId: target.websiteId,
    formId: target.formId,
    version: 2,
    definition,
    publishedBy: target.ownerId,
    publishedAt: retiredAt,
  });
  await db.formVersions.updateOne({ _id: target.versionId }, { $set: { retiredAt } });
  await db.forms.updateOne(
    { _id: target.formId },
    { $set: { currentVersionId: nextId, currentVersion: 2 } },
  );

  const old = await submit(service, target, { token: before });
  assert.equal((await db.submissions.findOne({ _id: old.submissionId })).version, 1);
  const after = tokenFor(target, target.versionId, new Date(Date.now() - 30_000));
  await rejectsWith(submit(service, target, { token: after }), 'form_changed');
  // Answers are checked against the version shown: version 2's fields are unknown to version 1.
  const current = tokenFor(target, nextId);
  await rejectsWith(submit(service, target, { token: current }), 'bad_request');
});

test('spam is kept briefly, counts nothing and notifies no one; speed alone is not spam', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db);

  const trapped = await submit(service, target, { honeypot: 'https://spam.example' });
  assert.equal(trapped.status, 'spam');
  const spam = await db.submissions.findOne({ _id: trapped.submissionId });
  assert.deepEqual(spam.signals, ['honeypot']);
  assert.equal((spam.retainUntil - spam.receivedAt) / 86_400_000, retentionDefaults.spamDays);
  assert.equal(await db.conversions.countDocuments({ submissionId: trapped.submissionId }), 0);
  assert.equal(await db.jobs.countDocuments({ key: notifyJobKey(trapped.submissionId) }), 0);

  const quick = await submit(service, target, {
    token: tokenFor(target, target.versionId, new Date()),
  });
  assert.equal(quick.status, 'accepted');
  assert.deepEqual((await db.submissions.findOne({ _id: quick.submissionId })).signals, [
    'too_fast',
  ]);

  // One client sending many: a burst is weak, refused only past the hard limit.
  const client = randomUUID();
  const signalsOf = async ({ submissionId }) =>
    (await db.submissions.findOne({ _id: submissionId })).signals;
  for (let index = 0; index < 5; index += 1) {
    assert.deepEqual(await signalsOf(await submit(service, target, { client })), []);
  }
  const sixth = await submit(service, target, { client });
  assert.equal(sixth.status, 'accepted');
  assert.deepEqual(await signalsOf(sixth), ['burst']);
  // Two weak signals together: a burst, and finished too fast.
  const burst = await submit(service, target, {
    client,
    token: tokenFor(target, target.versionId, new Date()),
  });
  assert.equal(burst.status, 'spam');
  assert.deepEqual(await signalsOf(burst), ['too_fast', 'burst']);
  for (let index = 8; index <= 20; index += 1) {
    await submit(service, target, { client });
  }
  await rejectsWith(submit(service, target, { client }), 'rate_limited');
});

test('marketing consent is optional and its evidence is kept', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db, {
    definitionOverrides: {
      privacy: {
        purpose: 'To answer your enquiry.',
        lawfulBasis: 'legitimate_interests',
        notice: 'We use your details only to reply to you.',
        policyUrl: null,
        retentionDays: 90,
        marketingConsent: {
          purpose: 'Product news',
          wording: 'Email me product news. I can unsubscribe at any time.',
        },
      },
    },
  });

  const declined = await submit(service, target);
  const declinedRecord = await db.submissions.findOne({ _id: declined.submissionId });
  assert.equal(declinedRecord.marketingConsent, 'not_given');
  assert.equal((declinedRecord.retainUntil - declinedRecord.receivedAt) / 86_400_000, 90);
  assert.equal(await db.consentRecords.countDocuments({ submissionId: declined.submissionId }), 0);

  const given = await submit(service, target, { marketingConsent: 'on' });
  const record = await db.consentRecords.findOne({ submissionId: given.submissionId });
  assert.equal(record.status, 'given');
  assert.equal(record.purpose, 'Product news');
  assert.equal(record.wording, 'Email me product news. I can unsubscribe at any time.');
  assert.equal(record.versionId, target.versionId);
  assert.equal(record.email, 'ada.synthetic@example.test');
  assert.equal(record.history.length, 1);
  assert.equal(record.history[0].channel, 'form');
  assert.match(record.wordingDigest, /^[a-f0-9]{64}$/);
});

test('test submissions answer the draft, keep a snapshot and never count', async (context) => {
  const { db, service } = await start(context);
  const target = await fixture(db);
  await db.forms.updateOne({ _id: target.formId }, { $set: { status: 'draft' } });
  const attemptId = randomUUID();
  const input = {
    orgId: target.orgId,
    userId: target.ownerId,
    formId: target.formId,
    attemptId,
    draftRevision: 1,
    answers: answersFor(target),
  };

  const outcome = await service.submitTest(input);
  const stored = await db.submissions.findOne({ _id: outcome.submissionId });
  assert.equal(stored.environment, 'development');
  assert.equal(stored.source, 'test');
  assert.equal(stored.versionId, undefined);
  assert.equal(stored.draftSnapshot.draftRevision, 1);
  assert.equal(stored.draftSnapshot.definition.fields.length, 4);
  assert.equal((stored.retainUntil - stored.receivedAt) / 86_400_000, retentionDefaults.testDays);
  assert.equal(await db.conversions.countDocuments({ submissionId: outcome.submissionId }), 0);
  assert.equal(await db.jobs.countDocuments({ key: notifyJobKey(outcome.submissionId) }), 1);

  assert.equal((await service.submitTest(input)).submissionId, outcome.submissionId);
  await rejectsWith(
    service.submitTest({ ...input, userId: target.memberId, attemptId: randomUUID() }),
    'forbidden',
  );
  await rejectsWith(
    service.submitTest({ ...input, userId: randomUUID(), attemptId: randomUUID() }),
    'not_found',
  );
  const stranger = await fixture(db);
  await rejectsWith(
    service.submitTest({
      ...input,
      orgId: stranger.orgId,
      userId: stranger.ownerId,
      attemptId: randomUUID(),
    }),
    'not_found',
  );

  await db.forms.updateOne({ _id: target.formId }, { $set: { 'draft.fields': [] } });
  await rejectsWith(
    service.submitTest({ ...input, attemptId: randomUUID(), draftRevision: 2 }),
    'stale_form',
  );
  await rejectsWith(service.submitTest({ ...input, attemptId: randomUUID() }), 'validation_failed');
});
