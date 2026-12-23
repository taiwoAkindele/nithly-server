import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { formDefinition } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { csvCell, Responses } from '../dist/modules/responses/responses.service.js';
import { SubmissionService } from '../dist/modules/submissions/submissions.service.js';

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
  /** A signed-in session written straight to the database, so no sign-in limit is spent. */
  const sessionFor = async (userId) => {
    const token = randomBytes(32).toString('base64url');
    await db.sessions.insertOne({
      _id: tokenHash(token),
      userId,
      expiresAt: new Date(Date.now() + day),
    });
    return `nithly_session=${token}`;
  };
  const call = (path, cookie, { body, method = body ? 'POST' : 'GET', headers = {} } = {}) =>
    fetch(`${url}${path.startsWith('/api/') ? path : `/api/v1${path}`}`, {
      method,
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
        ...headers,
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  /** Downloads by single-use code, sent in the body as the dashboard does. */
  const fetchFile = (ticket, cookie) =>
    call('/exports/download', cookie, { body: { ticket: ticket.ticket } });
  return {
    db,
    call,
    fetchFile,
    sessionFor,
    responses: app.get(Responses),
    submissions: app.get(SubmissionService),
  };
};

const fieldId = () => `fld_${randomBytes(12).toString('base64url')}`;
const optionId = () => `opt_${randomBytes(12).toString('base64url')}`;

const privacy = {
  purpose: 'To answer your enquiry.',
  lawfulBasis: 'legitimate_interests',
  notice: 'We use your details only to reply to you.',
  policyUrl: null,
  retentionDays: null,
  marketingConsent: { purpose: 'News', wording: 'Send me news.' },
};

/** An owner, a member, a verified website and a live form with two published versions. */
const fixture = async (db) => {
  const now = new Date();
  const ids = { name: fieldId(), email: fieldId(), topic: fieldId(), budget: fieldId() };
  const options = { sales: optionId(), support: optionId(), press: optionId() };
  const first = formDefinition.parse({
    title: 'Contact us',
    successMessage: 'Thanks.',
    fields: [
      { id: ids.name, type: 'short_text', label: 'Name', required: true, maxLength: 120 },
      { id: ids.email, type: 'email', label: 'Email', required: true },
      {
        id: ids.topic,
        type: 'single_choice',
        label: 'Topic',
        required: true,
        options: [
          { id: options.sales, label: 'Sales' },
          { id: options.press, label: 'Press' },
        ],
      },
    ],
    emailFieldId: ids.email,
    privacy,
  });
  // Version 2 renames a question, drops an option, adds another and adds a question.
  const second = formDefinition.parse({
    ...first,
    fields: [
      { ...first.fields[0], label: 'Full name' },
      first.fields[1],
      {
        ...first.fields[2],
        options: [
          { id: options.sales, label: 'Sales' },
          { id: options.support, label: 'Support' },
        ],
      },
      { id: ids.budget, type: 'number', label: '=Budget', required: false, integer: true },
    ],
  });
  const orgId = randomUUID();
  const people = { owner: randomUUID(), member: randomUUID() };
  await db.users.insertMany(
    Object.values(people).map((userId) => ({
      _id: userId,
      issuer: 'synthetic',
      subject: userId,
      email: `${userId}@example.test`,
      firstName: 'Synthetic',
      lastName: userId === people.owner ? 'Owner' : 'Member',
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
  const formId = randomUUID();
  const versions = { first: randomUUID(), second: randomUUID() };
  await db.forms.insertOne({
    _id: formId,
    orgId,
    websiteId,
    publicId: randomBytes(16).toString('base64url'),
    name: 'Contact form',
    status: 'live',
    draft: second,
    draftRevision: 2,
    revision: 1,
    currentVersionId: versions.second,
    currentVersion: 2,
    notifyUserIds: [people.owner],
    createdBy: people.owner,
    createdAt: now,
    updatedAt: now,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  await db.formVersions.insertMany([
    {
      _id: versions.first,
      orgId,
      websiteId,
      formId,
      version: 1,
      definition: first,
      publishedBy: people.owner,
      publishedAt: new Date(now.getTime() - 10 * day),
      retiredAt: new Date(now.getTime() - 5 * day),
    },
    {
      _id: versions.second,
      orgId,
      websiteId,
      formId,
      version: 2,
      definition: second,
      publishedBy: people.owner,
      publishedAt: new Date(now.getTime() - 5 * day),
    },
  ]);
  return { orgId, websiteId, formId, versions, ids, options, people };
};

/** A stored response, written directly: these tests read responses, they don't take them in. */
const response = (target, overrides = {}) => ({
  _id: randomUUID(),
  orgId: target.orgId,
  websiteId: target.websiteId,
  formId: target.formId,
  environment: 'production',
  source: 'hosted',
  versionId: target.versions.second,
  version: 2,
  answers: {
    [target.ids.name]: 'Ada Synthetic',
    [target.ids.email]: 'ada@example.test',
    [target.ids.topic]: target.options.support,
  },
  email: 'ada@example.test',
  status: 'accepted',
  signals: [],
  receivedAt: new Date(Date.now() - day),
  retainUntil: new Date(Date.now() + 300 * day),
  ...overrides,
});

const page = (responses, target, query = {}, userId = target.people.owner) =>
  responses.list(target.orgId, userId, target.formId, {
    environment: 'production',
    status: 'accepted',
    page: 1,
    pageSize: 20,
    ...query,
  });

const rejects = (promise, status, code) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.getStatus(), status);
    if (code) {
      assert.equal(error.getResponse().code, code);
    }
    return true;
  });

test('the list filters, pages and previews responses, newest first', async (context) => {
  const { db, responses } = await start(context);
  const target = await fixture(db);
  const now = Date.now();
  const recent = response(target, { receivedAt: new Date(now - 1 * day) });
  const older = response(target, {
    receivedAt: new Date(now - 3 * day),
    versionId: target.versions.first,
    version: 1,
    answers: {
      [target.ids.name]: 'Bola Synthetic',
      [target.ids.email]: 'bola@example.test',
      [target.ids.topic]: target.options.press,
    },
    email: 'bola@example.test',
  });
  const spam = response(target, { status: 'spam', signals: ['honeypot'] });
  const test_ = response(target, { environment: 'development', source: 'test' });
  const outOfRange = response(target, { receivedAt: new Date(now - 40 * day) });
  await db.submissions.insertMany([recent, older, spam, test_, outOfRange]);
  await db.conversions.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    websiteId: target.websiteId,
    formId: target.formId,
    submissionId: recent._id,
    type: 'form_submission',
    status: 'counted',
    occurredAt: recent.receivedAt,
    updatedAt: recent.receivedAt,
  });
  await db.notificationDeliveries.insertMany(
    ['sent', 'failed'].map((status) => ({
      _id: randomUUID(),
      orgId: target.orgId,
      formId: target.formId,
      submissionId: recent._id,
      userId: target.people.owner,
      test: false,
      status,
      attempts: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
  );

  // The default period is the last 30 days.
  const accepted = await page(responses, target);
  assert.equal(accepted.total, 2);
  assert.deepEqual(
    accepted.items.map(({ id }) => id),
    [recent._id, older._id],
  );
  const [first, second] = accepted.items;
  assert.equal(first.email, 'ada@example.test');
  // The preview leaves out the email question and shows option labels, not identifiers.
  assert.deepEqual(first.preview, [
    { label: 'Full name', value: 'Ada Synthetic' },
    { label: 'Topic', value: 'Support' },
  ]);
  assert.equal(first.conversion, 'counted');
  assert.equal(first.notified, 'problem');
  // An older response is read with the version it answered.
  assert.deepEqual(second.preview, [
    { label: 'Name', value: 'Bola Synthetic' },
    { label: 'Topic', value: 'Press' },
  ]);
  assert.equal(second.version, 1);
  assert.equal(second.conversion, 'none');
  assert.equal(second.notified, 'none');

  const spamPage = await page(responses, target, { status: 'spam' });
  assert.deepEqual(
    spamPage.items.map(({ id }) => id),
    [spam._id],
  );
  const tests = await page(responses, target, { environment: 'development' });
  assert.deepEqual(
    tests.items.map(({ id }) => id),
    [test_._id],
  );
  const wider = await page(responses, target, {
    from: new Date(now - 60 * day).toISOString(),
    to: new Date(now).toISOString(),
  });
  assert.equal(wider.total, 3);
  const second_ = await page(responses, target, { pageSize: 20, page: 2 });
  assert.equal(second_.items.length, 0);
  assert.equal(second_.total, 2);

  // Periods over a year, reversed periods and pages past the depth limit are refused.
  await rejects(
    page(responses, target, {
      from: new Date(now - 400 * day).toISOString(),
      to: new Date(now).toISOString(),
    }),
    422,
  );
  await rejects(
    page(responses, target, {
      from: new Date(now).toISOString(),
      to: new Date(now - day).toISOString(),
    }),
    422,
  );
  await rejects(page(responses, target, { page: 101, pageSize: 100 }), 422);

  // Members can't read responses; another workspace's form doesn't exist here.
  await rejects(page(responses, target, {}, target.people.member), 403);
  const other = await fixture(db);
  await rejects(
    responses.list(target.orgId, target.people.owner, other.formId, {
      environment: 'production',
      status: 'accepted',
      page: 1,
      pageSize: 20,
    }),
    404,
  );
});

test('email search is exact, ignores case and stays within the form', async (context) => {
  const { db, responses } = await start(context);
  const target = await fixture(db);
  const other = await fixture(db);
  const mine = response(target);
  await db.submissions.insertMany([
    mine,
    response(target, { email: 'adaeze@example.test' }),
    response(target, { environment: 'development', source: 'test' }),
    response(other),
  ]);
  const search = (email, overrides = {}, formId = target.formId) =>
    responses.search(target.orgId, target.people.owner, formId, {
      email,
      environment: 'production',
      status: 'accepted',
      ...overrides,
    });
  const found = await search('ada@example.test');
  assert.equal(found.total, 1);
  assert.deepEqual(
    found.items.map(({ id }) => id),
    [mine._id],
  );
  assert.equal((await search('ada@example')).total, 0);
  assert.equal((await search('ada@example.test', { environment: 'development' })).total, 1);
  await rejects(
    responses.search(target.orgId, target.people.member, target.formId, {
      email: 'ada@example.test',
      environment: 'production',
      status: 'accepted',
    }),
    403,
  );
});

test('the search endpoint takes the address in its body and lowercases it', async (context) => {
  const { db, call, sessionFor } = await start(context);
  const target = await fixture(db);
  const mine = response(target);
  await db.submissions.insertOne(mine);
  const cookie = await sessionFor(target.people.owner);
  const result = await call(
    `/organizations/${target.orgId}/forms/${target.formId}/submissions/search`,
    cookie,
    { body: { email: 'ADA@Example.Test' } },
  );
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.deepEqual(
    body.items.map(({ id }) => id),
    [mine._id],
  );
});

test('the detail reads answers with the version answered, and the whole history', async (context) => {
  const { db, responses, submissions } = await start(context);
  const target = await fixture(db);
  const older = response(target, {
    versionId: target.versions.first,
    version: 1,
    answers: {
      [target.ids.name]: 'Bola Synthetic',
      [target.ids.email]: 'bola@example.test',
      [target.ids.topic]: target.options.press,
    },
    email: 'bola@example.test',
    marketingConsent: 'given',
  });
  await db.submissions.insertOne(older);
  await db.submissionEvents.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    submissionId: older._id,
    type: 'received',
    at: older.receivedAt,
    details: { source: 'hosted', status: 'accepted' },
  });
  await db.conversions.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    websiteId: target.websiteId,
    formId: target.formId,
    submissionId: older._id,
    type: 'form_submission',
    status: 'counted',
    occurredAt: older.receivedAt,
    updatedAt: older.receivedAt,
  });
  const review = (status) =>
    submissions.review({
      orgId: target.orgId,
      userId: target.people.owner,
      formId: target.formId,
      submissionId: older._id,
      status,
      requestId: randomUUID(),
    });
  await review('spam');
  await review('accepted');

  const detail = await responses.detail(
    target.orgId,
    target.people.owner,
    target.formId,
    older._id,
  );
  assert.equal(detail.version, 1);
  assert.deepEqual(
    detail.answers.map(({ label, values }) => [label, values]),
    [
      ['Name', ['Bola Synthetic']],
      ['Email', ['bola@example.test']],
      ['Topic', ['Press']],
    ],
  );
  assert.equal(detail.status, 'accepted');
  assert.equal(detail.reviewed.by.name, 'Synthetic Owner');
  assert.equal(detail.conversion.status, 'counted');
  assert.deepEqual(
    detail.conversion.history.map(({ status, reason }) => [status, reason]),
    [
      ['voided', 'marked_spam'],
      ['counted', 'marked_not_spam'],
    ],
  );
  assert.equal(detail.marketingConsent, 'given');
  assert.equal(detail.consent.wording, 'Send me news.');
  assert.deepEqual(
    detail.events.map(({ type }) => type),
    ['received', 'marked_spam', 'marked_not_spam'],
  );
  assert.equal(detail.events[0].actor, null);
  assert.equal(detail.events[1].actor.id, target.people.owner);

  // A test is read with the draft as it was when it was sent.
  const draftField = fieldId();
  const snapshot = formDefinition.parse({
    title: 'Draft',
    successMessage: 'Thanks.',
    fields: [
      { id: draftField, type: 'long_text', label: 'Message', required: true, maxLength: 500 },
    ],
    emailFieldId: null,
    privacy: { ...privacy, marketingConsent: null },
  });
  const test_ = response(target, {
    environment: 'development',
    source: 'test',
    versionId: undefined,
    version: undefined,
    draftSnapshot: { draftRevision: 7, definition: snapshot },
    answers: { [draftField]: 'Hello' },
    email: undefined,
  });
  delete test_.versionId;
  delete test_.version;
  delete test_.email;
  await db.submissions.insertOne(test_);
  const tested = await responses.detail(
    target.orgId,
    target.people.owner,
    target.formId,
    test_._id,
  );
  assert.equal(tested.draftRevision, 7);
  assert.equal(tested.version, null);
  assert.deepEqual(tested.answers, [
    {
      fieldId: draftField,
      label: 'Message',
      type: 'long_text',
      values: ['Hello'],
      raw: ['Hello'],
      required: true,
      options: null,
    },
  ]);

  // The response belongs to this form of this workspace, and needs the permission to read.
  const other = await fixture(db);
  await rejects(responses.detail(target.orgId, target.people.owner, other.formId, older._id), 404);
  await rejects(
    responses.detail(target.orgId, target.people.member, target.formId, older._id),
    403,
  );
});

test('a CSV export is single-use, for its member, safe in spreadsheets and audited', async (context) => {
  const { db, call, fetchFile, sessionFor } = await start(context);
  const target = await fixture(db);
  const now = Date.now();
  await db.submissions.insertMany([
    response(target, {
      receivedAt: new Date(now - 2 * day),
      versionId: target.versions.first,
      version: 1,
      answers: {
        [target.ids.name]: '=HYPERLINK("http://example.test","click")',
        [target.ids.email]: 'bola@example.test',
        [target.ids.topic]: target.options.press,
      },
      email: 'bola@example.test',
    }),
    response(target, {
      receivedAt: new Date(now - day),
      answers: {
        [target.ids.name]: 'Ọlá "Synthetic"\nSecond line',
        [target.ids.email]: 'ola@example.test',
        [target.ids.topic]: target.options.sales,
        [target.ids.budget]: -5,
      },
      email: 'ola@example.test',
    }),
    response(target, { status: 'spam', signals: ['honeypot'] }),
  ]);
  const owner = await sessionFor(target.people.owner);
  const member = await sessionFor(target.people.member);
  const exports = `/organizations/${target.orgId}/forms/${target.formId}/submissions/exports`;

  assert.equal((await call(exports, member, { body: {} })).status, 403);
  const created = await call(exports, owner, { body: {} });
  assert.equal(created.status, 201);
  const ticket = await created.json();
  assert.equal(ticket.rows, 2);
  assert.match(ticket.ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal('url' in ticket, false);
  // Only a digest of the code is stored.
  const code = ticket.ticket;
  assert.equal(await db.exportTickets.countDocuments({ _id: code }), 0);
  assert.equal(await db.exportTickets.countDocuments({ _id: tokenHash(code) }), 1);

  // The code is sent in a body, never an address: a link with it finds nothing. Another member's
  // request and a signed-out one don't use it up.
  assert.equal((await call(`/exports/${code}`, owner)).status, 404);
  assert.equal((await fetchFile(ticket, member)).status, 404);
  assert.equal((await fetchFile(ticket, undefined)).status, 401);

  const download = await fetchFile(ticket, owner);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(
    download.headers.get('content-disposition'),
    /^attachment; filename="contact-form-responses-\d{4}-\d{2}-\d{2}\.csv"$/,
  );
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  const bytes = new Uint8Array(await download.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  const text = new TextDecoder().decode(bytes.slice(3));
  const lines = text.split('\r\n');
  // Columns: the newest version's questions under their newest labels, a heading that looks like
  // a formula neutralised.
  assert.equal(
    lines[0],
    '"Received (UTC)","Environment","Status","Version","Full name","Email","Topic","\'=Budget"',
  );
  assert.match(
    lines[1],
    /^"\d{4}-\d{2}-\d{2}T[^"]+Z","Production","Accepted","2","Ọlá ""Synthetic""\nSecond line"/,
  );
  assert.ok(lines[1].endsWith('"Sales","\'-5"'));
  // The older response, answered with version 1: its removed option still reads as its label.
  assert.ok(lines[2].includes('"\'=HYPERLINK(""http://example.test"",""click"")"'));
  assert.ok(lines[2].endsWith('"bola@example.test","Press",""'));
  assert.equal(lines.length, 4);
  assert.equal(lines[3], '');

  // Used once: the second request finds nothing.
  assert.equal((await fetchFile(ticket, owner)).status, 404);

  const [event] = await db.auditEvents
    .find({ orgId: target.orgId, action: 'submissions.exported' })
    .toArray();
  assert.deepEqual(event.details, {
    environment: 'production',
    status: 'accepted',
    days: 30,
    rows: 2,
  });
  assert.equal(event.resource.id, target.formId);
  assert.ok(!JSON.stringify(event).includes('example.test'));

  // An expired code, and an owner who lost the permission in the meantime, get nothing.
  const late = await (await call(exports, owner, { body: {} })).json();
  await db.exportTickets.updateOne(
    { _id: tokenHash(late.ticket) },
    { $set: { expiresAt: new Date(now - 1_000) } },
  );
  assert.equal((await fetchFile(late, owner)).status, 404);
  const revoked = await (await call(exports, owner, { body: {} })).json();
  await db.memberships.updateOne(
    { orgId: target.orgId, userId: target.people.owner },
    { $set: { role: 'member' } },
  );
  assert.equal((await fetchFile(revoked, owner)).status, 403);
});

test('thousands of responses page by total, and an export over the cap is refused', async (context) => {
  const { db, responses } = await start(context);
  const target = await fixture(db);
  const now = Date.now();
  const many = Array.from({ length: 10_001 }, (_, index) =>
    response(target, {
      receivedAt: new Date(now - 1_000 - index * 1_000),
      answers: {
        [target.ids.name]: `Synthetic ${index}`,
        [target.ids.email]: `person-${index}@example.test`,
        [target.ids.topic]: target.options.sales,
      },
      email: `person-${index}@example.test`,
    }),
  );
  await db.submissions.insertMany(many, { ordered: false });

  const first = await page(responses, target, { pageSize: 100 });
  assert.equal(first.total, 10_001);
  assert.equal(first.items.length, 100);
  assert.equal(first.items[0].preview[0].value, 'Synthetic 0');
  const last = await page(responses, target, { pageSize: 100, page: 100 });
  assert.equal(last.items.at(-1).preview[0].value, 'Synthetic 9999');
  await rejects(page(responses, target, { pageSize: 100, page: 101 }), 422);

  await rejects(
    responses.createExport(target.orgId, target.people.owner, target.formId, {
      environment: 'production',
      status: 'accepted',
    }),
    422,
    'export_too_large',
  );
  const narrower = await responses.createExport(target.orgId, target.people.owner, target.formId, {
    environment: 'production',
    status: 'accepted',
    from: new Date(now - 5_000_000).toISOString(),
    to: new Date(now).toISOString(),
  });
  assert.equal(narrower.rows, 5_000);
});

test('spreadsheet formulas are neutralised even after leading spaces', () => {
  for (const [value, cell] of [
    ['=1+1', `"'=1+1"`],
    ['  =1+1', `"'  =1+1"`],
    [' +234 801 234 5678', `"' +234 801 234 5678"`],
    ['\t@SUM(A1)', `"'\t@SUM(A1)"`],
    ['-5', `"'-5"`],
    ['Plain text, with "quotes"', '"Plain text, with ""quotes"""'],
    ['  plain', '"  plain"'],
  ]) {
    assert.equal(csvCell(value), cell, JSON.stringify(value));
  }
});
