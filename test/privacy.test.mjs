import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { formDefinition } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { tokenHash } from '../dist/modules/auth/auth.service.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { ApprovalRefused, Privacy } from '../dist/modules/privacy/privacy.service.js';

const origin = 'http://127.0.0.1:5173';
const day = 86_400_000;

const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      NODE_ENV: 'test',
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
  const sessionFor = async (userId) => {
    const token = randomBytes(32).toString('base64url');
    await db.sessions.insertOne({
      _id: tokenHash(token),
      userId,
      expiresAt: new Date(Date.now() + day),
    });
    return `nithly_session=${token}`;
  };
  const call = async (path, cookie, { body, method = body ? 'PUT' : 'GET' } = {}) => {
    const response = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { db, call, sessionFor, privacy: app.get(Privacy) };
};

const fieldId = () => `fld_${randomBytes(12).toString('base64url')}`;

/** A workspace with nothing set up for privacy, an owner, a member and one live form. */
const fixture = async (db, { formPolicyUrl = null } = {}) => {
  const now = new Date();
  const orgId = randomUUID();
  const people = { owner: randomUUID(), member: randomUUID() };
  await db.users.insertMany(
    Object.values(people).map((userId) => ({
      _id: userId,
      issuer: 'synthetic',
      subject: userId,
      email: `${userId}@example.test`,
      firstName: 'Synthetic',
    })),
  );
  await db.organizations.insertOne({
    _id: orgId,
    name: 'Synthetic workspace',
    createdBy: people.owner,
    operationId: randomUUID(),
    createdAt: now,
  });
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
  const email = fieldId();
  const definition = formDefinition.parse({
    title: 'Contact us',
    successMessage: 'Thanks.',
    fields: [{ id: email, type: 'email', label: 'Email', required: true }],
    emailFieldId: email,
    privacy: {
      purpose: 'To answer your enquiry.',
      lawfulBasis: 'legitimate_interests',
      notice: 'We use your details only to reply to you.',
      policyUrl: formPolicyUrl,
      retentionDays: null,
      marketingConsent: null,
    },
  });
  const formId = randomUUID();
  const versionId = randomUUID();
  await db.forms.insertOne({
    _id: formId,
    orgId,
    websiteId,
    publicId: randomBytes(16).toString('base64url'),
    name: 'Contact',
    status: 'live',
    draft: definition,
    draftRevision: 1,
    revision: 1,
    currentVersionId: versionId,
    currentVersion: 1,
    notifyUserIds: [],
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
  return { orgId, formId, people };
};

const details = {
  controllerName: 'Synthetic Ltd',
  privacyEmail: 'privacy@example.test',
  privacyPolicyUrl: 'https://synthetic.example.test/privacy',
};

test('owners set the privacy details and retention; the page shows what is still missing', async (context) => {
  const { db, call, sessionFor } = await start(context);
  const target = await fixture(db);
  const owner = await sessionFor(target.people.owner);
  const path = `/organizations/${target.orgId}/privacy`;

  const empty = await call(path, owner);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.revision, 0);
  assert.equal(empty.body.details, null);
  assert.equal(empty.body.retention, null);
  assert.deepEqual(empty.body.defaults, { acceptedDays: 365, spamDays: 30, testDays: 30 });
  assert.deepEqual(empty.body.readiness, {
    ready: false,
    blockers: [
      'controller_missing',
      'contact_missing',
      'policy_missing',
      'retention_unconfirmed',
      'not_approved',
    ],
  });

  const saved = await call(`${path}/details`, owner, { body: { ...details, revision: 0 } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.revision, 1);
  assert.deepEqual(saved.body.details, details);
  assert.equal(saved.body.updatedBy.id, target.people.owner);

  // A page opened before that save is refused, not silently overwritten.
  const stale = await call(`${path}/retention`, owner, {
    body: { acceptedDays: 180, spamDays: 14, testDays: 14, revision: 0 },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'stale_privacy');

  const kept = await call(`${path}/retention`, owner, {
    body: { acceptedDays: 180, spamDays: 14, testDays: 14, revision: 1 },
  });
  assert.equal(kept.status, 200);
  assert.deepEqual(kept.body.retention, { acceptedDays: 180, spamDays: 14, testDays: 14 });
  assert.deepEqual(kept.body.readiness.blockers, ['not_approved']);

  // Out-of-range periods are refused by the contract.
  const tooLong = await call(`${path}/retention`, owner, {
    body: { acceptedDays: 365, spamDays: 91, testDays: 30, revision: 2 },
  });
  assert.equal(tooLong.status, 422);

  // Removing the workspace policy is allowed; forms then need their own.
  const cleared = await call(`${path}/details`, owner, {
    body: { ...details, privacyPolicyUrl: null, revision: 2 },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.details.privacyPolicyUrl, null);
  assert.deepEqual(cleared.body.readiness.blockers, ['policy_missing', 'not_approved']);
  const stored = await db.privacySettings.findOne({ orgId: target.orgId });
  assert.equal('privacyPolicyUrl' in stored, false);

  // The audit says which settings changed, never their values.
  const events = await db.auditEvents
    .find({ orgId: target.orgId, action: /^privacy\./ }, { sort: { occurredAt: 1 } })
    .toArray();
  assert.deepEqual(
    events.map((event) => [event.action, event.details]),
    [
      [
        'privacy.details_changed',
        { controllerName: true, privacyEmail: true, privacyPolicyUrl: true },
      ],
      ['privacy.retention_changed', { acceptedDays: 180, spamDays: 14, testDays: 14 }],
      ['privacy.details_changed', { privacyPolicyUrl: true }],
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /Synthetic Ltd|privacy@example\.test/);
});

test('members can neither see nor change privacy settings', async (context) => {
  const { db, call, sessionFor } = await start(context);
  const target = await fixture(db);
  const member = await sessionFor(target.people.member);
  const path = `/organizations/${target.orgId}/privacy`;
  assert.equal((await call(path, member)).status, 403);
  assert.equal(
    (await call(`${path}/details`, member, { body: { ...details, revision: 0 } })).status,
    403,
  );
  assert.equal(await db.privacySettings.countDocuments({ orgId: target.orgId }), 0);

  // Another workspace's owner gets the same refusal as a stranger.
  const other = await fixture(db);
  const outsider = await sessionFor(other.people.owner);
  assert.equal((await call(path, outsider)).status, 404);
});

test('support approves a workspace after a dry run, and the form detail follows', async (context) => {
  const { db, call, sessionFor, privacy } = await start(context);
  const target = await fixture(db, { formPolicyUrl: 'https://synthetic.example.test/form-policy' });
  const owner = await sessionFor(target.people.owner);
  await call(`/organizations/${target.orgId}/privacy/details`, owner, {
    body: { ...details, privacyPolicyUrl: null, revision: 0 },
  });
  await call(`/organizations/${target.orgId}/privacy/retention`, owner, {
    body: { acceptedDays: 365, spamDays: 30, testDays: 30, revision: 1 },
  });
  const formPath = `/organizations/${target.orgId}/forms/${target.formId}`;
  // The form's own policy link stands in for the workspace's.
  assert.deepEqual((await call(formPath, owner)).body.collection, {
    ready: false,
    blockers: ['not_approved'],
  });

  const request = { orgId: target.orgId, reference: 'TICKET-1', operator: 'staff-1' };
  const dryRun = await privacy.approve({ ...request, approve: true, apply: false });
  assert.deepEqual(dryRun, {
    workspace: target.orgId,
    approvedBefore: false,
    approvedAfter: true,
    changes: true,
  });
  assert.equal(
    (await db.organizations.findOne({ _id: target.orgId })).collectionApproval,
    undefined,
  );

  await privacy.approve({ ...request, approve: true, apply: true });
  assert.deepEqual((await call(formPath, owner)).body.collection, { ready: true, blockers: [] });
  const settings = await call(`/organizations/${target.orgId}/privacy`, owner);
  assert.ok(settings.body.approval.approvedAt);

  await privacy.approve({ ...request, approve: false, apply: true });
  assert.deepEqual((await call(formPath, owner)).body.collection.blockers, ['not_approved']);
  const audit = await db.auditEvents
    .find({ orgId: target.orgId, action: /^workspace\.collection_/ }, { sort: { occurredAt: 1 } })
    .toArray();
  assert.deepEqual(
    audit.map((event) => [event.action, event.actorUserId, event.requestId]),
    [
      ['workspace.collection_approved', 'support', 'TICKET-1'],
      ['workspace.collection_revoked', 'support', 'TICKET-1'],
    ],
  );

  await assert.rejects(
    privacy.approve({ ...request, orgId: randomUUID(), approve: true, apply: true }),
    ApprovalRefused,
  );
});
