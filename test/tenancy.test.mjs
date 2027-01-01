import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { scoped } from '../dist/database/tenant-collection.js';
import { hashPassword, passwordIdentity } from '../dist/modules/auth/password-credentials.js';
import {
  crossTenant,
  ScopeViolation,
  systemScope,
  WorkspaceScope,
} from '../dist/platform/access/scopes.js';
import { clientAddress } from './client-address.mjs';
import { databaseOf } from './database.mjs';
import { routesOf } from './route-list.mjs';
import { workspaceFixture } from './workspace-fixture.mjs';

const client = clientAddress();

const origin = 'http://127.0.0.1:5173';

/** Every collection whose documents name their workspace by orgId (organizations: by _id). */
const tenantCollections = [
  'apiKeys',
  'memberships',
  'invitations',
  'invitationHistory',
  'websites',
  'websiteDomains',
  'domainVerifications',
  'websiteEnvironments',
  'forms',
  'formVersions',
  'submissions',
  'submissionEvents',
  'conversions',
  'consentRecords',
  'notificationDeliveries',
  'privacySettings',
  'exportTickets',
  'analyticsSessions',
  'analyticsPageViews',
  'analyticsUsage',
  'analyticsClosedVisits',
  'analyticsDeletionKeys',
  'contacts',
  'contactActivity',
  'contactNotes',
  'contactTags',
  'contactViews',
  'contactImports',
  'contactImportRows',
  'contactSuppressions',
  'campaigns',
  'campaignNames',
  'campaignLinks',
  'campaignAssets',
  'campaignExpenses',
  'workflows',
  'workflowVersions',
  'workflowActivations',
  'workflowRuns',
  'emailMessages',
  'emailStops',
  'replyAddresses',
  'emailWorkspaces',
];

/** One workspace's stored state, as a digest: any write to it changes the digest. */
const stateOf = async (db, orgId) => {
  const hash = createHash('sha256');
  hash.update(JSON.stringify(await db.organizations.findOne({ _id: orgId })));
  for (const name of tenantCollections) {
    const documents = await db[name].find({ orgId }).sort({ _id: 1 }).toArray();
    hash.update(`${name}:${JSON.stringify(documents)}`);
  }
  return hash.digest('hex');
};

const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      JOB_RUNNER: 'off',
      APP_ORIGIN: origin,
      TRUST_PROXY: 'loopback',
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  return { app, url: await app.getUrl(), db: databaseOf(app) };
};

/** A synthetic workspace with one of everything, all named with a marker that must never leak. */
const seedWorkspace = async (db, run, marker) => {
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const now = new Date();
  const ids = {
    orgId,
    ownerId,
    websiteId: randomUUID(),
    domainId: randomUUID(),
    formId: randomUUID(),
    versionId: randomUUID(),
    submissionId: randomUUID(),
    membershipId: randomUUID(),
    inviteId: randomUUID(),
    contactId: randomUUID(),
    noteId: randomUUID(),
    tagId: randomUUID(),
    viewId: randomUUID(),
    importId: randomUUID(),
    campaignId: randomUUID(),
    nameId: randomUUID(),
    linkId: randomUUID(),
    assetId: randomUUID(),
    expenseId: randomUUID(),
    workflowId: randomUUID(),
    runId: randomUUID(),
    addressId: randomUUID(),
  };
  const named = { orgId, name: `${marker} record`, key: marker, userId: ownerId, shared: true };
  const { campaignId } = ids;
  await db.campaigns.insertOne({
    _id: campaignId,
    ...named,
    sortName: marker,
    description: marker,
    audience: marker,
    goals: [],
    currency: { code: 'NGN', digits: 2 },
    budget: 100,
    createdBy: ownerId,
    createdAt: now,
    updatedBy: ownerId,
    updatedAt: now,
    revision: 0,
    lockSequence: 0,
    operationId: randomUUID(),
  });
  await db.campaignNames.insertOne({
    _id: ids.nameId,
    orgId,
    campaignId,
    name: marker,
    claimedBy: ownerId,
    claimedAt: now,
  });
  await db.campaignLinks.insertOne({
    _id: ids.linkId,
    campaignId,
    ...named,
    sortName: marker,
    channel: 'whatsapp',
    paid: false,
    tags: { source: marker, medium: 'social', campaign: marker },
    destination: { type: 'page', url: `https://${marker}.example.test/` },
    createdBy: ownerId,
    createdAt: now,
    updatedAt: now,
    operationId: randomUUID(),
  });
  await db.campaignAssets.insertOne({
    _id: ids.assetId,
    orgId,
    campaignId,
    type: 'form',
    ref: ids.formId,
    addedBy: ownerId,
    addedAt: now,
  });
  await db.campaignExpenses.insertOne({
    _id: ids.expenseId,
    orgId,
    campaignId,
    amount: 100,
    date: '2026-12-01',
    description: marker,
    addedBy: ownerId,
    addedAt: now,
    operationId: randomUUID(),
  });
  const workflow = {
    trigger: { type: 'form.response_accepted', formId: ids.formId },
    actions: [{ id: randomUUID(), type: 'contact.add_tags', tagIds: [ids.tagId] }],
  };
  await db.workflows.insertOne({
    _id: ids.workflowId,
    ...named,
    sortName: marker,
    status: 'paused',
    triggerKey: `form.response_accepted:${ids.formId}`,
    draft: workflow,
    revision: 0,
    lockSequence: 0,
    createdBy: ownerId,
    createdAt: now,
    updatedBy: ownerId,
    updatedAt: now,
    operationId: randomUUID(),
  });
  await db.replyAddresses.insertOne({
    _id: ids.addressId,
    orgId,
    email: `${marker}-replies@example.test`,
    status: 'verified',
    createdBy: ownerId,
    createdAt: now,
    verifiedAt: now,
  });
  await db.workflowRuns.insertOne({
    _id: ids.runId,
    orgId,
    workflowId: ids.workflowId,
    versionId: randomUUID(),
    version: 1,
    activationId: randomUUID(),
    trigger: 'form.response_accepted',
    subjectId: ids.submissionId,
    formId: ids.formId,
    source: 'hosted',
    occurredAt: now,
    status: 'succeeded',
    actions: [],
    createdAt: now,
    updatedAt: now,
    purgeAt: new Date(now.getTime() + 86_400_000),
  });
  await db.contactTags.insertOne({ _id: ids.tagId, ...named });
  await db.contactViews.insertOne({ _id: ids.viewId, ...named });
  await db.contactNotes.insertOne({ _id: ids.noteId, contactId: ids.contactId, ...named });
  await db.contactImports.insertOne({ _id: ids.importId, state: 'checked', ...named });
  await db.contactImportRows.insertOne({
    _id: randomUUID(),
    orgId,
    importId: ids.importId,
    cells: [marker],
    result: 'skipped',
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  await db.contacts.insertOne({
    _id: ids.contactId,
    orgId,
    email: `${marker}@example.test`,
    values: { fullName: { value: marker, by: 'member', at: now } },
    suggestions: {},
    tagIds: [],
    marketing: { status: 'not_set' },
    state: 'active',
    searchTokens: [marker],
    createdAt: now,
    lastActivityAt: now,
  });
  await db.contactActivity.insertOne({
    _id: `response:${ids.submissionId}`,
    orgId,
    contactId: ids.contactId,
    type: 'response',
    submissionId: ids.submissionId,
    at: now,
  });
  const email = `${marker}@example.test`;
  await db.users.insertOne({
    _id: ownerId,
    ...passwordIdentity(`${marker}-owner@example.test`),
    email: `${marker}-owner@example.test`,
    emailVerifiedAt: now,
  });
  await workspaceFixture(db, { orgId, ownerId, now });
  await db.organizations.updateOne({ _id: orgId }, { $set: { name: `${marker} workspace` } });
  await db.memberships.insertOne({
    _id: ids.membershipId,
    orgId,
    userId: ownerId,
    role: 'owner',
    joinedAt: now,
  });
  await db.websites.insertOne({
    _id: ids.websiteId,
    orgId,
    name: `${marker} website`,
    status: 'active',
    createdBy: ownerId,
    createdAt: now,
    updatedAt: now,
    revision: 0,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  await db.websiteDomains.insertOne({
    _id: ids.domainId,
    orgId,
    websiteId: ids.websiteId,
    hostname: `${marker}.example.test`,
    primary: true,
    status: 'verified',
    createdAt: now,
    verifiedAt: now,
  });
  const definition = {
    title: `${marker} form`,
    successMessage: 'Thanks.',
    fields: [{ id: 'fld_synthetic_email_000', type: 'email', label: 'Email', required: true }],
    emailFieldId: 'fld_synthetic_email_000',
    privacy: {
      policyUrl: null,
      retentionDays: null,
      marketingConsent: null,
    },
  };
  await db.forms.insertOne({
    _id: ids.formId,
    orgId,
    websiteId: ids.websiteId,
    publicId: randomUUID().replaceAll('-', '').slice(0, 22),
    name: `${marker} form`,
    status: 'live',
    draft: definition,
    draftRevision: 0,
    revision: 0,
    currentVersionId: ids.versionId,
    currentVersion: 1,
    notifyUserIds: [ownerId],
    createdBy: ownerId,
    createdAt: now,
    updatedAt: now,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  await db.formVersions.insertOne({
    _id: ids.versionId,
    orgId,
    websiteId: ids.websiteId,
    formId: ids.formId,
    version: 1,
    definition,
    publishedBy: ownerId,
    publishedAt: now,
  });
  await db.submissions.insertOne({
    _id: ids.submissionId,
    orgId,
    websiteId: ids.websiteId,
    formId: ids.formId,
    environment: 'production',
    source: 'hosted',
    versionId: ids.versionId,
    version: 1,
    answers: { fld_synthetic_email_000: email },
    email,
    status: 'accepted',
    signals: [],
    receivedAt: now,
    retainUntil: new Date(now.getTime() + 86_400_000),
  });
  await db.invitations.insertOne({
    _id: ids.inviteId,
    orgId,
    email: `${marker}-invitee@example.test`,
    tokenHash: createHash('sha256').update(run).digest('hex'),
    expiresAt: new Date(now.getTime() + 86_400_000),
  });
  return { ...ids, email };
};

test('a member of one workspace can neither read nor change another, by any route or identifier', async (context) => {
  const { app, url, db } = await start(context);
  const run = randomUUID();
  const marker = `foreign${run.slice(0, 8)}`;
  const foreign = await seedWorkspace(db, run, marker);

  // The caller: owner of their own workspace, with every permission there.
  const password = 'synthetic tenancy passphrase';
  const callerEmail = `tenancy-${run}@example.test`;
  const callerId = randomUUID();
  const ownOrgId = randomUUID();
  await db.users.insertOne({
    _id: callerId,
    ...passwordIdentity(callerEmail),
    email: callerEmail,
    emailVerifiedAt: new Date(),
    password: await hashPassword(password),
  });
  await workspaceFixture(db, { orgId: ownOrgId, ownerId: callerId });
  await db.memberships.insertOne({
    _id: randomUUID(),
    orgId: ownOrgId,
    userId: callerId,
    role: 'owner',
    joinedAt: new Date(),
  });
  const signIn = await fetch(`${url}/api/v1/auth/password/sign-in`, {
    method: 'POST',
    headers: { Origin: origin, 'X-Forwarded-For': client, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: callerEmail, password }),
  });
  assert.equal(signIn.status, 200);
  const cookie = signIn.headers.getSetCookie()[0].split(';')[0];

  const before = await stateOf(db, foreign.orgId);
  const ownBefore = await db.forms.countDocuments({ orgId: ownOrgId });
  const call = async (method, path, body) => {
    const response = await fetch(new URL(path, url), {
      method,
      headers: {
        Origin: origin,
        'X-Forwarded-For': client,
        'Content-Type': 'application/json',
        Cookie: cookie,
      },
      ...(method !== 'GET' && { body: JSON.stringify(body ?? {}) }),
    });
    return { status: response.status, text: await response.text() };
  };
  const fill = (path, orgId) =>
    path.replace(/:([A-Za-z]+)/g, (_, name) =>
      name === 'orgId' ? orgId : (foreign[name] ?? randomUUID()),
    );

  const workspaceRoutes = routesOf(app).filter(({ path }) => path.includes('/:orgId'));
  assert.ok(workspaceRoutes.length > 40, `found ${workspaceRoutes.length} workspace routes`);
  for (const { method, path } of workspaceRoutes) {
    // The other workspace by its own identifier: the caller is no member there.
    const direct = await call(method, fill(path, foreign.orgId));
    assert.ok([400, 404, 422].includes(direct.status), `${method} ${path}: ${direct.status}`);
    assert.ok(!direct.text.includes(marker), `${method} ${path} shows the other workspace`);

    // The caller's own workspace, naming the other workspace's websites, forms, responses,
    // members and invitations: found nowhere, changed nowhere.
    if (/:(?!orgId\b)[A-Za-z]+/.test(path)) {
      const mixed = await call(method, fill(path, ownOrgId));
      // Mail that isn't configured here is refused before the record is looked up.
      const unavailable = mixed.status === 503 && JSON.parse(mixed.text).code === 'unavailable';
      assert.ok(mixed.status < 500 || unavailable, `${method} ${path} (mixed): ${mixed.status}`);
      if (method === 'GET') {
        assert.equal(mixed.status, 404, `${method} ${path} (mixed)`);
      }
      assert.ok(
        !mixed.text.includes(marker),
        `${method} ${path} (mixed) shows the other workspace`,
      );
    }
    assert.equal(await stateOf(db, foreign.orgId), before, `${method} ${path} changed it`);
  }

  // Valid requests in the caller's workspace that point at the other workspace's records.
  const form = await call('POST', `/api/v1/organizations/${ownOrgId}/forms`, {
    websiteId: foreign.websiteId,
    name: 'Points elsewhere',
    operationId: randomUUID(),
  });
  assert.equal(form.status, 404);
  const tested = await call(
    'POST',
    `/api/v1/organizations/${ownOrgId}/forms/${foreign.formId}/test`,
    { attemptId: randomUUID(), draftRevision: 0, answers: {} },
  );
  assert.equal(tested.status, 404);
  // Every report and list that takes a campaign refuses the other workspace's.
  for (const [method, path, body] of [
    ['GET', `reports/conversions?campaignId=${foreign.campaignId}`],
    ['GET', `reports/attribution?campaignId=${foreign.campaignId}`],
    ['GET', `reports/traffic?campaignId=${foreign.campaignId}`],
    ['POST', 'contacts/search', { campaign: { id: foreign.campaignId } }],
    ['POST', 'contact-exports', { campaign: { id: foreign.campaignId } }],
    [
      'POST',
      'campaign-links',
      {
        campaignId: foreign.campaignId,
        name: 'Points elsewhere',
        destination: { type: 'form', formId: foreign.formId },
        channel: 'whatsapp',
        paid: false,
        tags: { source: 'whatsapp', medium: 'social' },
        operationId: randomUUID(),
      },
    ],
  ]) {
    const answer = await call(method, `/api/v1/organizations/${ownOrgId}/${path}`, body);
    assert.equal(answer.status, 404, `${method} ${path}: ${answer.text}`);
    assert.ok(!answer.text.includes(marker));
  }
  assert.equal(await db.forms.countDocuments({ orgId: ownOrgId }), ownBefore);
  assert.equal(await stateOf(db, foreign.orgId), before);
});

test('scoped collections add the workspace, refuse another one, and allow only scoped methods', async (context) => {
  const { db } = await start(context);
  const run = randomUUID();
  const own = await seedWorkspace(db, run, `own${run.slice(0, 8)}`);
  const other = await seedWorkspace(db, randomUUID(), `other${run.slice(0, 8)}`);
  const scope = systemScope(own.orgId, 'job');
  const websites = scoped(db.websites, scope);

  assert.equal((await websites.findOne({ _id: other.websiteId }))?._id, undefined);
  assert.equal((await websites.findOne({ _id: own.websiteId }))?._id, own.websiteId);
  assert.equal(
    await websites.countDocuments({ _id: { $in: [own.websiteId, other.websiteId] } }),
    1,
  );
  await assert.throws(() => websites.findOne({ orgId: other.orgId }), ScopeViolation);
  await assert.throws(
    () => websites.updateMany({ orgId: { $ne: own.orgId } }, { $set: { name: 'x' } }),
    ScopeViolation,
  );
  assert.throws(
    () => websites.insertOne({ _id: randomUUID(), orgId: other.orgId }),
    ScopeViolation,
  );
  assert.throws(() => websites.insertOne({ _id: randomUUID() }), ScopeViolation);
  assert.throws(() => websites.bulkWrite([]), /not available/);
  assert.throws(() => websites.drop(), /not available/);
  const grouped = await websites.aggregate([{ $group: { _id: '$orgId' } }]).toArray();
  assert.deepEqual(grouped, [{ _id: own.orgId }]);
  const updated = await websites.updateMany({}, { $set: { updatedAt: new Date() } });
  assert.equal(updated.matchedCount, 1);

  // The workspace itself is keyed by its _id.
  const organizations = scoped(db.organizations, scope, '_id');
  assert.equal((await organizations.findOne({}))?._id, own.orgId);
  await assert.throws(() => organizations.findOne({ _id: other.orgId }), ScopeViolation);

  // Scopes have fixed origins: none is built from a bare identifier.
  assert.throws(() => new WorkspaceScope(own.orgId, { kind: 'system', reason: 'job' }, Symbol()));
  assert.throws(() => systemScope('', 'job'));
  assert.throws(() => scope.membership, /system process/);
  assert.equal(crossTenant('retention_sweep').reason, 'retention_sweep');
});
