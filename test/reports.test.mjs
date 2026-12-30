import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { formDefinition } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { Reports } from '../dist/modules/reports/reports.service.js';
import { SubmissionService } from '../dist/modules/submissions/submissions.service.js';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { databaseOf } from './database.mjs';
import { workspaceFixture } from './workspace-fixture.mjs';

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
  const call = async (path, cookie, body, method = body ? 'PUT' : 'GET') => {
    const response = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    db,
    call,
    sessionFor,
    reports: app.get(Reports),
    submissions: app.get(SubmissionService),
  };
};

const definition = formDefinition.parse({
  title: 'Contact us',
  successMessage: 'Thanks.',
  fields: [{ id: 'fld_reportsEmail0000', type: 'email', label: 'Email', required: true }],
  emailFieldId: 'fld_reportsEmail0000',
  privacy: { policyUrl: null, retentionDays: null, marketingConsent: null },
});

/**
 * A workspace with an owner and a member, an active website with two forms and an archived
 * website with an archived form. Everything is synthetic.
 */
const fixture = async (db) => {
  const now = new Date();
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
  await workspaceFixture(db, { orgId, ownerId: people.owner, now });
  await db.memberships.insertMany([
    { _id: randomUUID(), orgId, userId: people.owner, role: 'owner', joinedAt: now },
    { _id: randomUUID(), orgId, userId: people.member, role: 'member', joinedAt: now },
  ]);
  const website = (name, status) => ({
    _id: randomUUID(),
    orgId,
    name,
    status,
    createdBy: people.owner,
    createdAt: now,
    updatedAt: now,
    revision: 1,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  const sites = {
    active: website('Main site', 'active'),
    archived: website('Old site', 'archived'),
  };
  await db.websites.insertMany(Object.values(sites));
  const form = (websiteId, name, status) => ({
    _id: randomUUID(),
    orgId,
    websiteId,
    publicId: randomBytes(16).toString('base64url'),
    name,
    status,
    draft: definition,
    draftRevision: 1,
    revision: 1,
    currentVersionId: randomUUID(),
    currentVersion: 1,
    notifyUserIds: [],
    createdBy: people.owner,
    createdAt: now,
    updatedAt: now,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  const forms = {
    contact: form(sites.active._id, 'Contact form', 'live'),
    quote: form(sites.active._id, 'Quote form', 'live'),
    old: form(sites.archived._id, 'Old form', 'archived'),
  };
  await db.forms.insertMany(Object.values(forms));
  await db.formVersions.insertMany(
    Object.values(forms).map((item) => ({
      _id: item.currentVersionId,
      orgId,
      websiteId: item.websiteId,
      formId: item._id,
      version: 1,
      definition,
      publishedBy: people.owner,
      publishedAt: now,
    })),
  );
  return { orgId, people, sites, forms };
};

/** A conversion as intake stores it, written directly: these tests read conversions. */
const conversion = (target, form, occurredAt, overrides = {}) => ({
  _id: randomUUID(),
  orgId: target.orgId,
  websiteId: form.websiteId,
  formId: form._id,
  submissionId: randomUUID(),
  type: 'form_submission',
  source: 'hosted',
  status: 'counted',
  occurredAt: new Date(occurredAt),
  updatedAt: new Date(occurredAt),
  ...overrides,
});

const withoutSource = (record) => {
  const copy = { ...record };
  delete copy.source;
  return copy;
};

const rejects = (promise, status) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.getStatus(), status);
    return true;
  });

test('a report counts counted conversions only, by day in the workspace time zone', async (context) => {
  const { db, reports } = await start(context);
  const target = await fixture(db);
  const other = await fixture(db);
  const { contact, quote, old } = target.forms;
  await db.conversions.insertMany([
    // 23:30 UTC on 1 December is 00:30 on 2 December in Lagos.
    conversion(target, contact, '2026-12-01T23:30:00Z'),
    conversion(target, contact, '2026-12-02T10:00:00Z', { source: 'embed' }),
    // Marked spam: voided, never counted.
    conversion(target, contact, '2026-12-02T11:00:00Z', {
      status: 'voided',
      voidReason: 'marked_spam',
    }),
    // Its response was deleted at the person's request: still counted.
    conversion(target, quote, '2026-12-03T12:00:00Z', {
      source: 'api',
      responseDeletedAt: new Date('2026-12-04T00:00:00Z'),
    }),
    // Counted before the entry point was kept.
    withoutSource(conversion(target, old, '2026-12-05T12:00:00Z')),
    // 23:59 on 30 November in Lagos: before the period.
    conversion(target, contact, '2026-11-30T22:59:00Z'),
    // 00:00 on 8 December in Lagos: after the period.
    conversion(target, contact, '2026-12-07T23:00:00Z'),
    // Another workspace, in the period.
    conversion(other, other.forms.contact, '2026-12-02T10:00:00Z'),
  ]);

  const report = await reports.conversions(target.orgId, target.people.owner, {
    from: '2026-12-01',
    to: '2026-12-07',
  });
  assert.equal(report.timeZone, 'Africa/Lagos');
  assert.equal(report.interval, 'day');
  assert.equal(report.total, 4);
  assert.deepEqual(
    report.series.map(({ start, count }) => [start, count]),
    [
      ['2026-12-01', 0],
      ['2026-12-02', 2],
      ['2026-12-03', 1],
      ['2026-12-04', 0],
      ['2026-12-05', 1],
      ['2026-12-06', 0],
      ['2026-12-07', 0],
    ],
  );
  assert.deepEqual(report.bySource, [
    { source: 'hosted', count: 1 },
    { source: 'embed', count: 1 },
    { source: 'api', count: 1 },
    { source: 'unknown', count: 1 },
  ]);
  assert.deepEqual(report.byWebsite, [
    { id: target.sites.active._id, name: 'Main site', archived: false, count: 3 },
    { id: target.sites.archived._id, name: 'Old site', archived: true, count: 1 },
  ]);
  assert.deepEqual(report.byForm, [
    {
      id: contact._id,
      name: 'Contact form',
      websiteId: contact.websiteId,
      archived: false,
      count: 2,
    },
    ...[
      { id: quote._id, name: 'Quote form', websiteId: quote.websiteId, archived: false, count: 1 },
      { id: old._id, name: 'Old form', websiteId: old.websiteId, archived: true, count: 1 },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)),
  ]);
  assert.equal(report.otherWebsites, 0);
  assert.equal(report.otherForms, 0);
  assert.deepEqual(report.websites, [
    { id: target.sites.active._id, name: 'Main site', archived: false },
    { id: target.sites.archived._id, name: 'Old site', archived: true },
  ]);

  // One website.
  const archivedOnly = await reports.conversions(target.orgId, target.people.member, {
    from: '2026-12-01',
    to: '2026-12-07',
    websiteId: target.sites.archived._id,
  });
  assert.equal(archivedOnly.total, 1);
  assert.deepEqual(
    archivedOnly.byForm.map(({ id }) => id),
    [old._id],
  );

  // In UTC the same conversions fall on other days.
  await db.organizations.updateOne({ _id: target.orgId }, { $set: { reportingTimeZone: 'UTC' } });
  const utc = await reports.conversions(target.orgId, target.people.owner, {
    from: '2026-12-01',
    to: '2026-12-07',
  });
  assert.equal(utc.timeZone, 'UTC');
  assert.equal(utc.total, 5);
  assert.deepEqual(
    utc.series.map(({ count }) => count),
    [1, 1, 1, 0, 1, 0, 1],
  );
});

test('conversions and their sources can be of one form, and only of this workspace’s', async (context) => {
  const { db, call, sessionFor } = await start(context);
  const target = await fixture(db);
  const other = await fixture(db);
  const { contact, quote } = target.forms;
  await db.conversions.insertMany([
    conversion(target, contact, '2026-12-02T10:00:00Z'),
    conversion(target, contact, '2026-12-03T10:00:00Z', { source: 'api' }),
    conversion(target, quote, '2026-12-03T12:00:00Z'),
  ]);
  const owner = await sessionFor(target.people.owner);
  const read = (report, formId) =>
    call(
      `/organizations/${target.orgId}/reports/${report}?from=2026-12-01&to=2026-12-07&formId=${formId}`,
      owner,
    );
  const counted = await read('conversions', contact._id);
  assert.equal(counted.status, 200);
  assert.equal(counted.body.total, 2);
  assert.equal(counted.body.byForm.length, 1);
  assert.equal((await read('attribution', contact._id)).body.total, 2);
  const foreign = other.forms.contact;
  for (const report of ['conversions', 'attribution']) {
    assert.equal((await read(report, foreign._id)).status, 404);
  }
  // Visits belong to a website, not a form.
  assert.equal((await read('traffic', contact._id)).status, 422);
});

test('days follow daylight saving, and long periods count by month', async (context) => {
  const { db, reports } = await start(context);
  const target = await fixture(db);
  const { contact } = target.forms;
  await db.organizations.updateOne(
    { _id: target.orgId },
    { $set: { reportingTimeZone: 'Europe/London' } },
  );
  await db.conversions.insertMany([
    // 00:30 GMT on 29 March, before the clocks go forward.
    conversion(target, contact, '2026-03-29T00:30:00Z'),
    // 23:30 UTC on 29 March is 00:30 BST on 30 March.
    conversion(target, contact, '2026-03-29T23:30:00Z'),
    conversion(target, contact, '2026-02-10T12:00:00Z'),
    conversion(target, contact, '2027-01-14T12:00:00Z'),
  ]);
  const around = await reports.conversions(target.orgId, target.people.owner, {
    from: '2026-03-28',
    to: '2026-03-30',
  });
  assert.deepEqual(
    around.series.map(({ start, count }) => [start, count]),
    [
      ['2026-03-28', 0],
      ['2026-03-29', 1],
      ['2026-03-30', 1],
    ],
  );

  // 92 days are counted by day; 93 by month, the first month from the start date.
  const daily = await reports.conversions(target.orgId, target.people.owner, {
    from: '2026-01-01',
    to: '2026-04-02',
  });
  assert.equal(daily.interval, 'day');
  assert.equal(daily.series.length, 92);
  const monthly = await reports.conversions(target.orgId, target.people.owner, {
    from: '2026-01-01',
    to: '2026-04-03',
  });
  assert.equal(monthly.interval, 'month');
  assert.deepEqual(
    monthly.series.map(({ start }) => start),
    ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01'],
  );
  const year = await reports.conversions(target.orgId, target.people.owner, {
    from: '2026-01-15',
    to: '2027-01-14',
  });
  assert.equal(year.series.length, 13);
  assert.equal(year.series[0].start, '2026-01-15');
  assert.deepEqual(year.series[1], { start: '2026-02-01', count: 1 });
  assert.deepEqual(year.series.at(-1), { start: '2027-01-01', count: 1 });
  assert.equal(year.total, 4);

  // With no period: the last 30 days, today included, in the workspace's time zone.
  const recent = await reports.conversions(
    target.orgId,
    target.people.owner,
    {},
    new Date('2026-03-30T12:00:00Z'),
  );
  assert.equal(recent.from, '2026-03-01');
  assert.equal(recent.to, '2026-03-30');
  assert.equal(recent.total, 2);
  const week = await reports.conversions(
    target.orgId,
    target.people.owner,
    { days: 7 },
    new Date('2026-03-30T12:00:00Z'),
  );
  assert.deepEqual([week.from, week.to, week.total], ['2026-03-24', '2026-03-30', 2]);
});

test('marking spam leaves the count and marking not spam returns it, with its entry point', async (context) => {
  const { db, reports, submissions } = await start(context);
  const target = await fixture(db);
  const { contact } = target.forms;
  const receivedAt = new Date(Date.now() - day);
  // Classed as spam on arrival: no conversion yet.
  const submissionId = randomUUID();
  await db.submissions.insertOne({
    _id: submissionId,
    orgId: target.orgId,
    websiteId: contact.websiteId,
    formId: contact._id,
    environment: 'production',
    source: 'embed',
    versionId: contact.currentVersionId,
    version: 1,
    answers: { fld_reportsEmail0000: 'ada@example.test' },
    email: 'ada@example.test',
    status: 'spam',
    signals: ['honeypot'],
    receivedAt,
    retainUntil: new Date(Date.now() + 30 * day),
  });
  const count = async () =>
    (await reports.conversions(target.orgId, target.people.owner, {})).total;
  const review = (status) =>
    submissions.review({
      orgId: target.orgId,
      userId: target.people.owner,
      formId: contact._id,
      submissionId,
      status,
      requestId: randomUUID(),
    });
  assert.equal(await count(), 0);
  await review('accepted');
  const created = await db.conversions.findOne({ submissionId });
  assert.equal(created.source, 'embed');
  assert.equal(created.occurredAt.getTime(), receivedAt.getTime());
  const report = await reports.conversions(target.orgId, target.people.owner, {});
  assert.equal(report.total, 1);
  assert.deepEqual(report.bySource, [{ source: 'embed', count: 1 }]);
  await review('spam');
  assert.equal(await count(), 0);
  await review('accepted');
  assert.equal(await count(), 1);
});

test('a report lists at most 100 forms by name and sums the rest', async (context) => {
  const { db, reports } = await start(context);
  const target = await fixture(db);
  const at = Date.now() - day;
  const extra = Array.from({ length: 101 }, () =>
    conversion(target, { websiteId: target.sites.active._id, _id: randomUUID() }, at),
  );
  await db.conversions.insertMany([
    ...extra,
    conversion(target, target.forms.contact, at),
    conversion(target, target.forms.contact, at),
  ]);
  const report = await reports.conversions(target.orgId, target.people.owner, {});
  assert.equal(report.total, 103);
  assert.equal(report.byForm.length, 100);
  assert.deepEqual(report.byForm[0], {
    id: target.forms.contact._id,
    name: 'Contact form',
    websiteId: target.sites.active._id,
    archived: false,
    count: 2,
  });
  assert.equal(report.otherForms, 2);
  assert.equal(report.byForm.reduce((sum, { count }) => sum + count, 0) + report.otherForms, 103);
});

test('report requests are validated and scoped to the workspace', async (context) => {
  const { db, call, sessionFor } = await start(context);
  const target = await fixture(db);
  const other = await fixture(db);
  const owner = await sessionFor(target.people.owner);
  const member = await sessionFor(target.people.member);
  const path = (query = '') => `/organizations/${target.orgId}/reports/conversions${query}`;

  // A year of 366 days is the longest period.
  const fine = await call(path('?from=2026-01-01&to=2027-01-01'), owner);
  assert.equal(fine.status, 200);
  assert.equal(fine.body.interval, 'month');
  assert.equal((await call(path(), member)).status, 200);
  assert.equal((await call(path('?days=366'), member)).status, 200);
  for (const query of [
    '?from=2026-01-01&to=2027-01-02',
    '?from=2026-12-07&to=2026-12-01',
    '?from=2026-12-01',
    '?to=2026-12-01',
    '?from=2026-13-01&to=2026-13-02',
    '?from=yesterday&to=today',
    `?websiteId=not-an-id`,
    '?unknown=1',
    '?days=0',
    '?days=367',
    '?days=7&from=2026-12-01&to=2026-12-07',
  ]) {
    const refused = await call(path(query), owner);
    assert.equal(refused.status, 422, query);
    assert.equal(refused.body.code, 'validation_failed', query);
  }
  // Another workspace's website, named in this one: not found, and nothing about it shown.
  const foreign = await call(path(`?websiteId=${other.sites.active._id}`), owner);
  assert.equal(foreign.status, 404);
  assert.ok(!JSON.stringify(foreign.body).includes('Main site'));
  // Another workspace's report: not found.
  const outsider = await call(`/organizations/${other.orgId}/reports/conversions`, owner);
  assert.equal(outsider.status, 404);
});

test('owners set the reporting time zone; everyone in the workspace reads it', async (context) => {
  const { db, call, sessionFor } = await start(context);
  const target = await fixture(db);
  const owner = await sessionFor(target.people.owner);
  const member = await sessionFor(target.people.member);
  const path = `/organizations/${target.orgId}/reporting-settings`;

  assert.deepEqual((await call(path, member)).body, { reportingTimeZone: 'Africa/Lagos' });
  const saved = await call(path, owner, { reportingTimeZone: 'Europe/London' });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { reportingTimeZone: 'Europe/London' });
  assert.deepEqual((await call(path, member)).body, { reportingTimeZone: 'Europe/London' });
  // Saving the same zone again changes nothing and records nothing more.
  assert.equal((await call(path, owner, { reportingTimeZone: 'Europe/London' })).status, 200);
  const audits = await db.auditEvents
    .find({ orgId: target.orgId, action: 'workspace.time_zone_changed' })
    .toArray();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actorUserId, target.people.owner);
  assert.deepEqual(audits[0].details, {
    previousTimeZone: 'Africa/Lagos',
    timeZone: 'Europe/London',
  });
  const report = await call(`/organizations/${target.orgId}/reports/conversions`, member);
  assert.equal(report.body.timeZone, 'Europe/London');

  for (const reportingTimeZone of ['Mars/Olympus', '+01:00', 'GMT', '', 'x'.repeat(65)]) {
    const refused = await call(path, owner, { reportingTimeZone });
    assert.equal(refused.status, 422, reportingTimeZone);
  }
  // Either spelling of a renamed zone is taken, whichever one a browser lists.
  for (const reportingTimeZone of ['Asia/Kolkata', 'Asia/Calcutta', 'UTC']) {
    assert.equal((await call(path, owner, { reportingTimeZone })).status, 200, reportingTimeZone);
  }
  const denied = await call(path, member, { reportingTimeZone: 'Africa/Accra' });
  assert.equal(denied.status, 403);
  assert.equal((await db.organizations.findOne({ _id: target.orgId })).reportingTimeZone, 'UTC');
});

test('the report service checks the permission and the workspace', async (context) => {
  const { db, reports } = await start(context);
  const target = await fixture(db);
  const other = await fixture(db);
  await rejects(reports.conversions(other.orgId, target.people.owner, {}), 404);
  await rejects(
    reports.conversions(target.orgId, target.people.owner, { websiteId: randomUUID() }),
    404,
  );
});
