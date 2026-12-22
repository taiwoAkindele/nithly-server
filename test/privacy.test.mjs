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

/** Synthetic agreement versions, as Nithly would publish them. */
const published = (version = '2026-12') => ({
  TERMS_VERSION: `terms-${version}`,
  TERMS_URL: 'https://synthetic.example.test/terms',
  DPA_VERSION: `dpa-${version}`,
  DPA_URL: 'https://synthetic.example.test/dpa',
  AGREEMENTS_SUMMARY: `What changed in ${version}.`,
});

const start = async (context, overrides = {}) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      ...overrides,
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
  const call = async (path, cookie, { body, method = body ? 'PUT' : 'GET', status } = {}) => {
    const response = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    const result = { status: response.status, body: await response.json() };
    if (status !== undefined) {
      assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.body)}`);
    }
    return result;
  };
  return { db, call, sessionFor, privacy: app.get(Privacy) };
};

const fieldId = () => `fld_${randomBytes(12).toString('base64url')}`;

/** A workspace with nothing set up for privacy, an owner, a member and one live form. */
const fixture = async (db, { formPolicyUrl = null, verified = true } = {}) => {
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
      ...(verified && { emailVerifiedAt: new Date() }),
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
  assert.equal(empty.body.hold, null);
  assert.deepEqual(empty.body.agreements, {
    current: null,
    accepted: null,
    latest: null,
    updatePending: false,
  });
  // Nothing published by Nithly yet: no workspace can accept, so none can collect.
  assert.deepEqual(empty.body.readiness, {
    ready: false,
    blockers: [
      'agreements_unavailable',
      'controller_missing',
      'contact_missing',
      'policy_missing',
      'retention_unconfirmed',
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
  assert.deepEqual(kept.body.readiness.blockers, ['agreements_unavailable']);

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
  assert.deepEqual(cleared.body.readiness.blockers, ['agreements_unavailable', 'policy_missing']);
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

/** Completes a workspace's privacy settings through the API. */
const completePrivacy = async (call, orgId, owner) => {
  await call(`/organizations/${orgId}/privacy/details`, owner, {
    body: { ...details, revision: 0 },
    status: 200,
  });
  await call(`/organizations/${orgId}/privacy/retention`, owner, {
    body: { acceptedDays: 365, spamDays: 30, testDays: 30, revision: 1 },
  });
};

test('a business activates itself: privacy set, agreements accepted, no support involved', async (context) => {
  const { db, call, sessionFor } = await start(context, published());
  const target = await fixture(db);
  const owner = await sessionFor(target.people.owner);
  const path = `/organizations/${target.orgId}/privacy`;
  const formPath = `/organizations/${target.orgId}/forms/${target.formId}`;
  await completePrivacy(call, target.orgId, owner);
  assert.deepEqual((await call(formPath, owner)).body.collection, {
    ready: false,
    blockers: ['agreements_not_accepted'],
  });

  const settings = (await call(path, owner)).body;
  assert.deepEqual(settings.agreements.current, {
    termsVersion: 'terms-2026-12',
    termsUrl: 'https://synthetic.example.test/terms',
    dpaVersion: 'dpa-2026-12',
    dpaUrl: 'https://synthetic.example.test/dpa',
    summary: 'What changed in 2026-12.',
  });
  // Only the versions published now can be decided on.
  const stale = await call(`${path}/agreements`, owner, {
    body: {
      termsVersion: 'terms-old',
      dpaVersion: 'dpa-2026-12',
      decision: 'accepted',
      revision: 2,
    },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'stale_agreements');

  const accepted = await call(`${path}/agreements`, owner, {
    body: {
      termsVersion: 'terms-2026-12',
      dpaVersion: 'dpa-2026-12',
      decision: 'accepted',
      revision: 2,
    },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body.readiness, { ready: true, blockers: [] });
  assert.equal(accepted.body.agreements.accepted.by.id, target.people.owner);
  assert.equal(accepted.body.agreements.updatePending, false);
  assert.deepEqual((await call(formPath, owner)).body.collection, { ready: true, blockers: [] });
  const [event] = await db.auditEvents
    .find({ orgId: target.orgId, action: 'privacy.agreements_accepted' })
    .toArray();
  assert.deepEqual(event.details, { termsVersion: 'terms-2026-12', dpaVersion: 'dpa-2026-12' });
});

test('accepting needs a verified email; members and other workspaces can decide nothing', async (context) => {
  const { db, call, sessionFor } = await start(context, published());
  const target = await fixture(db, { verified: false });
  const owner = await sessionFor(target.people.owner);
  const member = await sessionFor(target.people.member);
  const decision = { termsVersion: 'terms-2026-12', dpaVersion: 'dpa-2026-12', revision: 0 };
  const path = `/organizations/${target.orgId}/privacy/agreements`;

  const unverified = await call(path, owner, { body: { ...decision, decision: 'accepted' } });
  assert.equal(unverified.status, 422);
  assert.equal(unverified.body.code, 'email_unverified');
  assert.equal(
    (await call(path, member, { body: { ...decision, decision: 'accepted' } })).status,
    403,
  );
  const other = await fixture(db);
  const outsider = await sessionFor(other.people.owner);
  assert.equal(
    (await call(path, outsider, { body: { ...decision, decision: 'accepted' } })).status,
    404,
  );
  assert.equal(await db.privacySettings.countDocuments({ orgId: target.orgId }), 0);
  // A hold can't be set or cleared through the privacy settings.
  const sneaky = await call(`/organizations/${target.orgId}/privacy/details`, owner, {
    body: { ...details, revision: 0, collectionHold: null },
  });
  assert.equal(sneaky.status, 422);
});

test('new agreement versions never stop collection; owners accept or reject them, on record', async (context) => {
  const first = await start(context, published('2026-12'));
  const target = await fixture(first.db);
  const owner = await first.sessionFor(target.people.owner);
  await completePrivacy(first.call, target.orgId, owner);
  await first.call(`/organizations/${target.orgId}/privacy/agreements`, owner, {
    body: {
      termsVersion: 'terms-2026-12',
      dpaVersion: 'dpa-2026-12',
      decision: 'accepted',
      revision: 2,
    },
    status: 200,
  });

  // Nithly publishes new versions: the workspace stays eligible and is asked to decide.
  const next = await start(context, published('2027-03'));
  const nextOwner = await next.sessionFor(target.people.owner);
  const path = `/organizations/${target.orgId}/privacy`;
  const pending = (await next.call(path, nextOwner)).body;
  assert.deepEqual(pending.readiness, { ready: true, blockers: [] });
  assert.equal(pending.agreements.updatePending, true);
  assert.equal(pending.agreements.current.summary, 'What changed in 2027-03.');

  // Rejecting the new versions is recorded for support and still doesn't stop collection.
  const rejected = await next.call(`${path}/agreements`, nextOwner, {
    body: {
      termsVersion: 'terms-2027-03',
      dpaVersion: 'dpa-2027-03',
      decision: 'rejected',
      revision: pending.revision,
    },
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.deepEqual(rejected.body.readiness, { ready: true, blockers: [] });
  assert.equal(rejected.body.agreements.updatePending, false);
  assert.equal(rejected.body.agreements.latest.decision, 'rejected');
  assert.equal(rejected.body.agreements.accepted.termsVersion, 'terms-2026-12');
  const report = await next.privacy.agreementRejections();
  assert.ok(
    report.some(
      (row) =>
        row.workspace === target.orgId && row.termsVersion === 'terms-2027-03' && row.current,
    ),
  );

  // Accepting later replaces nothing: every decision stays in the history.
  const accepted = await next.call(`${path}/agreements`, nextOwner, {
    body: {
      termsVersion: 'terms-2027-03',
      dpaVersion: 'dpa-2027-03',
      decision: 'accepted',
      revision: rejected.body.revision,
    },
  });
  assert.equal(accepted.body.agreements.accepted.termsVersion, 'terms-2027-03');
  const stored = await next.db.privacySettings.findOne({ orgId: target.orgId });
  assert.deepEqual(
    stored.agreementDecisions.map(({ termsVersion, decision }) => [termsVersion, decision]),
    [
      ['terms-2026-12', 'accepted'],
      ['terms-2027-03', 'rejected'],
      ['terms-2027-03', 'accepted'],
    ],
  );
  assert.ok(
    !(await next.privacy.agreementRejections()).some((row) => row.workspace === target.orgId),
  );

  // A new workspace must accept what's published now before collecting.
  const fresh = await fixture(next.db);
  const freshOwner = await next.sessionFor(fresh.people.owner);
  await completePrivacy(next.call, fresh.orgId, freshOwner);
  assert.deepEqual(
    (await next.call(`/organizations/${fresh.orgId}/privacy`, freshOwner)).body.readiness.blockers,
    ['agreements_not_accepted'],
  );
});

test('support holds win over requirements, and requirements over support approval', async (context) => {
  const { db, call, sessionFor, privacy } = await start(context, published());
  const target = await fixture(db);
  const other = await fixture(db);
  const owner = await sessionFor(target.people.owner);
  const path = `/organizations/${target.orgId}/privacy`;
  const ready = async () => (await call(path, owner)).body.readiness;
  const decide = (action, extra = {}) =>
    privacy.decide({
      orgId: target.orgId,
      action,
      reason: 'support_flag',
      reference: 'TICKET-1',
      operator: 'staff-1',
      apply: true,
      ...extra,
    });

  // Flagged before the setup is finished; approving the review doesn't satisfy requirements.
  const dry = await decide('flag', { apply: false });
  assert.equal(dry.holdAfter, 'review');
  assert.equal((await db.organizations.findOne({ _id: target.orgId })).collectionHold, undefined);
  await decide('flag', { note: 'Reported by a synthetic tester.' });
  assert.deepEqual((await ready()).blockers.slice(0, 2), [
    'under_review',
    'agreements_not_accepted',
  ]);
  const approved = await decide('approve', { reason: 'resolved' });
  assert.equal(approved.canCollectAfter, false);
  assert.ok(approved.blockersAfter.includes('agreements_not_accepted'));
  assert.equal((await ready()).ready, false);

  // Requirements met: the workspace collects with no support step.
  await completePrivacy(call, target.orgId, owner);
  await call(`${path}/agreements`, owner, {
    body: {
      termsVersion: 'terms-2026-12',
      dpaVersion: 'dpa-2026-12',
      decision: 'accepted',
      revision: 2,
    },
    status: 200,
  });
  assert.deepEqual(await ready(), { ready: true, blockers: [] });

  // Suspended: privacy changes can't lift it.
  await decide('suspend', { reason: 'reported_abuse' });
  assert.deepEqual((await ready()).blockers, ['suspended']);
  const settings = (await call(path, owner)).body;
  assert.equal(settings.hold, 'suspended');
  // The business sees the status, never the reason or the note.
  assert.doesNotMatch(JSON.stringify(settings), /reported_abuse|synthetic tester|staff-1|TICKET-1/);
  await call(`${path}/details`, owner, {
    body: { ...details, controllerName: 'Renamed Ltd', revision: settings.revision },
    status: 200,
  });
  await call(`${path}/agreements`, owner, {
    body: {
      termsVersion: 'terms-2026-12',
      dpaVersion: 'dpa-2026-12',
      decision: 'accepted',
      revision: settings.revision + 1,
    },
  });
  assert.deepEqual((await ready()).blockers, ['suspended']);

  // Transitions that don't apply are refused without a change.
  await assert.rejects(decide('flag'), ApprovalRefused);
  await assert.rejects(decide('approve'), ApprovalRefused);
  await assert.rejects(
    privacy.decide({
      orgId: target.orgId,
      action: 'restore',
      reason: 'nonsense',
      reference: 'T',
      operator: 'o',
      apply: true,
    }),
    ApprovalRefused,
  );
  await assert.rejects(decide('restore', { orgId: randomUUID() }), ApprovalRefused);

  await decide('restore', { reason: 'resolved' });
  assert.deepEqual(await ready(), { ready: true, blockers: [] });

  // Reviewed and rejected, then reconsidered.
  await decide('flag');
  await decide('reject', { reason: 'policy_violation' });
  assert.deepEqual((await ready()).blockers, ['review_rejected']);
  await decide('approve', { reason: 'resolved' });
  assert.deepEqual(await ready(), { ready: true, blockers: [] });

  // Every decision is in the workspace's history and the audit log, codes only.
  const stored = await db.organizations.findOne({ _id: target.orgId });
  assert.deepEqual(
    stored.collectionDecisions.map(({ action, from, to }) => [action, from, to]),
    [
      ['flag', null, 'review'],
      ['approve', 'review', null],
      ['suspend', null, 'suspended'],
      ['restore', 'suspended', null],
      ['flag', null, 'review'],
      ['reject', 'review', 'rejected'],
      ['approve', 'rejected', null],
    ],
  );
  const audit = await db.auditEvents
    .find({ orgId: target.orgId, action: /^workspace\.collection_/ }, { sort: { occurredAt: 1 } })
    .toArray();
  assert.equal(audit.length, 7);
  assert.ok(
    audit.every((event) => event.actorUserId === 'support' && event.requestId === 'TICKET-1'),
  );
  assert.doesNotMatch(JSON.stringify(audit), /synthetic tester/);
  // The other workspace was never touched.
  const untouched = await db.organizations.findOne({ _id: other.orgId });
  assert.equal(untouched.collectionHold, undefined);
  assert.equal(untouched.collectionDecisions, undefined);
});

test('migration suspends withdrawn approvals and leaves history in place', async (context) => {
  const { db, privacy } = await start(context, published());
  const approved = await fixture(db);
  const withdrawn = await fixture(db);
  const now = Date.now();
  await db.organizations.updateOne(
    { _id: approved.orgId },
    {
      $set: {
        collectionApproval: { approvedAt: new Date(now), operator: 'old', reference: 'OLD-1' },
      },
    },
  );
  const event = (orgId, action, at) => ({
    _id: randomUUID(),
    scope: 'workspace',
    orgId,
    actorUserId: 'support',
    action,
    resource: { type: 'workspace', id: orgId },
    requestId: 'OLD-1',
    occurredAt: new Date(at),
    purgeAt: new Date(at + 365 * day),
  });
  await db.auditEvents.insertMany([
    event(approved.orgId, 'workspace.collection_approved', now - 2_000),
    event(withdrawn.orgId, 'workspace.collection_approved', now - 2_000),
    event(withdrawn.orgId, 'workspace.collection_revoked', now - 1_000),
  ]);

  const dry = await privacy.migrate({ operator: 'staff-1', apply: false });
  assert.ok(dry.toSuspend.includes(withdrawn.orgId));
  assert.ok(!dry.toSuspend.includes(approved.orgId));
  assert.equal(
    (await db.organizations.findOne({ _id: withdrawn.orgId })).collectionHold,
    undefined,
  );

  await privacy.migrate({ operator: 'staff-1', apply: true });
  const suspended = await db.organizations.findOne({ _id: withdrawn.orgId });
  assert.equal(suspended.collectionHold.status, 'suspended');
  assert.equal(suspended.collectionHold.reason, 'migrated_revocation');
  const kept = await db.organizations.findOne({ _id: approved.orgId });
  assert.equal(kept.collectionHold, undefined);
  assert.equal(kept.collectionApproval.reference, 'OLD-1');
  assert.equal(
    await db.auditEvents.countDocuments({
      orgId: { $in: [approved.orgId, withdrawn.orgId] },
      requestId: 'OLD-1',
    }),
    3,
  );
  // Running it again changes nothing.
  assert.ok(
    !(await privacy.migrate({ operator: 'staff-1', apply: true })).toSuspend.includes(
      withdrawn.orgId,
    ),
  );
});
