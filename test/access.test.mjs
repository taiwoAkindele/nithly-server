import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { rolePermissions } from '@nithly/contracts';
import { MongoClient } from 'mongodb';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { clientAddress } from './client-address.mjs';
import { databaseOf, roomForEmail } from './database.mjs';
import { DomainLookup } from '../dist/modules/websites/domain-lookup.js';
import { hashPassword, passwordIdentity } from '../dist/modules/auth/password-credentials.js';

const client = clientAddress();

const origin = 'http://127.0.0.1:5173';
const retentionDays = 45;

/** A stand-in mail provider that accepts every message, so invitations never leave the test. */
const fakeMailProvider = async (context) => {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => response.writeHead(200).end('{}'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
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
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      AUTH_MAIL_TRANSPORT: 'mailpit',
      AUTH_MAILPIT_URL: await fakeMailProvider(context),
      AUTH_EMAIL_FROM: 'team@example.test',
      DEFAULT_ORGANIZATION_SEATS: '4',
      AUDIT_RETENTION_DAYS: String(retentionDays),
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const db = databaseOf(app);
  await roomForEmail(db);
  const run = randomUUID();
  const password = 'synthetic access policy passphrase';

  const endpoint = (path, cookie, body, method = body ? 'POST' : 'GET') =>
    fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        Origin: origin,
        'X-Forwarded-For': client,
        Accept: 'application/json;v=2',
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  const person = async (label) => {
    const email = `${label}-${run}@example.test`;
    const userId = randomUUID();
    await db.users.insertOne({
      _id: userId,
      ...passwordIdentity(email),
      email,
      emailVerifiedAt: new Date(),
      password: await hashPassword(password),
    });
    const signIn = await endpoint('/auth/password/sign-in', undefined, { email, password });
    assert.equal(signIn.status, 200);
    return { userId, email, cookie: signIn.headers.getSetCookie()[0].split(';')[0] };
  };
  const createWorkspace = async (cookie, name) => {
    const created = await endpoint('/organizations', cookie, { name, operationId: randomUUID() });
    assert.equal(created.status, 201);
    return created.json();
  };
  const addMember = (orgId, userId, access = {}) =>
    db.memberships.insertOne({
      _id: randomUUID(),
      orgId,
      userId,
      role: 'member',
      ...access,
      joinedAt: new Date(),
    });

  return { app, db, endpoint, person, createWorkspace, addMember };
};

test('every workspace endpoint follows the central permission policy', async (context) => {
  const { app, endpoint, person, createWorkspace, addMember } = await start(context);
  const owner = await person('policy-owner');
  const member = await person('policy-member');
  const outsider = await person('policy-outsider');
  const administrator = await person('policy-administrator');
  const workspace = await createWorkspace(owner.cookie, 'Policy Workspace');
  await addMember(workspace.id, member.userId);
  await addMember(workspace.id, administrator.userId, { administrator: true });

  const invited = await endpoint(`/organizations/${workspace.id}/invitations`, owner.cookie, {
    email: `policy-invitee-${randomUUID()}@example.test`,
  });
  assert.equal(invited.status, 201);
  const invitationId = (await invited.json()).id;

  // No real DNS in tests: every lookup finds nothing.
  app.get(DomainLookup).txt = async () => ({ kind: 'missing' });
  const added = await endpoint(`/organizations/${workspace.id}/websites`, owner.cookie, {
    name: 'Policy Website',
    domain: `policy-${randomUUID()}.test`,
    operationId: randomUUID(),
  });
  assert.equal(added.status, 201);
  const site = await added.json();
  const websites = '/api/v1/organizations/:orgId/websites';
  const apiKeys = `${websites}/:websiteId/api-keys`;
  const createdKey = await endpoint(
    `/organizations/${workspace.id}/websites/${site.id}/api-keys`,
    owner.cookie,
    {
      name: 'Policy fixture',
    },
  );
  assert.equal(createdKey.status, 201);
  const { key: apiKey } = await createdKey.json();
  const createdForm = await endpoint(`/organizations/${workspace.id}/forms`, owner.cookie, {
    websiteId: site.id,
    name: 'Policy Form',
    operationId: randomUUID(),
  });
  assert.equal(createdForm.status, 201);
  const form = await createdForm.json();
  const forms = '/api/v1/organizations/:orgId/forms';
  // A synthetic real response, so the owner's reviews find something to review.
  const submissionId = randomUUID();
  await databaseOf(app).submissions.insertOne({
    _id: submissionId,
    orgId: workspace.id,
    websiteId: site.id,
    formId: form.id,
    environment: 'production',
    source: 'hosted',
    answers: {},
    // The person the personal data routes look up and export.
    email: 'policy-person@example.test',
    status: 'accepted',
    signals: [],
    receivedAt: new Date(),
    retainUntil: new Date(Date.now() + 86_400_000),
  });

  const policyView = {
    name: 'Policy view',
    shared: false,
    filters: {},
    sort: 'name',
    direction: 'asc',
    columns: [],
  };
  const campaigns = '/api/v1/organizations/:orgId/campaigns';
  const workflows = '/api/v1/organizations/:orgId/workflows';
  const workflowEmail = '/api/v1/organizations/:orgId/workflow-email';
  const policyEmail = { subject: 'Policy', message: 'Policy', link: null, replyToId: null };
  const policyBudget = { revision: 0, amount: 1_000 };
  const policyLink = {
    // A campaign that doesn't exist is a 404, so this one names the seeded campaign.
    campaignId: randomUUID(),
    name: 'Policy',
    destination: { type: 'form', formId: form.id },
    channel: 'whatsapp',
    paid: false,
    tags: { source: 'whatsapp', medium: 'social' },
    operationId: randomUUID(),
  };
  // Every workspace-scoped route, with the permission it needs. Destructive targets use IDs that
  // do not exist, so the owner's allowed calls change nothing.
  const policy = [
    ['GET', '/api/v1/organizations/:orgId', 'workspace.read'],
    ['PATCH', '/api/v1/organizations/:orgId', 'workspace.update', { name: 'Policy Workspace' }],
    ['GET', '/api/v1/organizations/:orgId/members', 'members.read'],
    ['GET', '/api/v1/organizations/:orgId/members/page', 'members.read'],
    ['GET', '/api/v1/organizations/:orgId/invitations', 'invitations.read'],
    ['GET', '/api/v1/organizations/:orgId/invitations/page', 'invitations.read'],
    ['GET', '/api/v1/organizations/:orgId/seats', 'workspace.read'],
    ['GET', '/api/v1/organizations/:orgId/reporting-settings', 'workspace.read'],
    [
      'PUT',
      '/api/v1/organizations/:orgId/reporting-settings',
      'workspace.update',
      { reportingTimeZone: 'Africa/Lagos' },
    ],
    ['GET', '/api/v1/organizations/:orgId/reports/conversions', 'reports.read'],
    ['GET', '/api/v1/organizations/:orgId/reports/traffic', 'reports.read'],
    ['GET', '/api/v1/organizations/:orgId/reports/attribution', 'reports.read'],
    ['GET', `${websites}/:websiteId/analytics`, 'websites.read'],
    [
      'PUT',
      `${websites}/:websiteId/analytics/hidden-paths`,
      'websites.update',
      { action: 'check', path: '/staff' },
    ],
    [
      'PUT',
      `${websites}/:websiteId/analytics`,
      'websites.update',
      { enabled: true, arrivalContext: true },
    ],
    [
      'POST',
      '/api/v1/organizations/:orgId/invitations',
      'members.invite',
      { email: `policy-second-${randomUUID()}@example.test` },
    ],
    ['POST', '/api/v1/organizations/:orgId/invitations/:inviteId/resend', 'members.invite'],
    ['DELETE', '/api/v1/organizations/:orgId/invitations/:inviteId', 'invitations.manage'],
    ['DELETE', '/api/v1/organizations/:orgId/members/:membershipId', 'members.remove'],
    [
      'PUT',
      '/api/v1/organizations/:orgId/members/:membershipId/access',
      'members.access',
      { role: 'member', contactAccess: null },
    ],
    ['GET', websites, 'websites.read'],
    [
      'POST',
      websites,
      'websites.create',
      { name: 'Second Website', domain: `second-${randomUUID()}.test`, operationId: randomUUID() },
    ],
    ['GET', `${websites}/:websiteId`, 'websites.read'],
    ['PATCH', `${websites}/:websiteId`, 'websites.update', { revision: 0, name: 'Renamed Site' }],
    [
      'PUT',
      `${websites}/:websiteId/domain`,
      'websites.update',
      { revision: 0, domain: `changed-${randomUUID()}.test` },
    ],
    ['POST', `${websites}/:websiteId/verification`, 'websites.verify'],
    ['POST', `${websites}/:websiteId/verification/check`, 'websites.verify'],
    ['GET', apiKeys, 'integrations.manage'],
    ['POST', apiKeys, 'integrations.manage', { name: 'Policy key', environment: 'production' }],
    ['POST', `${apiKeys}/:keyId/revoke`, 'integrations.manage'],
    ['POST', `${websites}/:websiteId/archive`, 'websites.lifecycle'],
    ['POST', `${websites}/:websiteId/restore`, 'websites.lifecycle'],
    [
      'POST',
      `${websites}/:websiteId/domains/:domainId/release`,
      'websites.lifecycle',
      { confirmHostname: 'not-the-domain.test' },
    ],
    ['GET', forms, 'forms.read'],
    [
      'POST',
      forms,
      'forms.manage',
      { websiteId: site.id, name: 'Second Form', operationId: randomUUID() },
    ],
    ['GET', `${forms}/:formId`, 'forms.read'],
    ['PATCH', `${forms}/:formId`, 'forms.manage', { revision: 0, name: 'Renamed Form' }],
    ['PUT', `${forms}/:formId/draft`, 'forms.manage', { draftRevision: 0, draft: form.draft }],
    ['POST', `${forms}/:formId/publish`, 'forms.manage', { draftRevision: 0 }],
    ['POST', `${forms}/:formId/close`, 'forms.manage'],
    ['POST', `${forms}/:formId/reopen`, 'forms.manage'],
    ['POST', `${forms}/:formId/archive`, 'forms.manage'],
    ['POST', `${forms}/:formId/restore`, 'forms.manage'],
    [
      'POST',
      `${forms}/:formId/test-submissions`,
      'forms.manage',
      { attemptId: randomUUID(), draftRevision: 0, answers: {}, marketingConsent: false },
    ],
    ['GET', `${forms}/:formId/notifications`, 'forms.read'],
    ['PUT', `${forms}/:formId/notifications`, 'forms.manage', { revision: 0, userIds: [] }],
    ['POST', `${forms}/:formId/submissions/:submissionId/spam`, 'submissions.manage'],
    ['POST', `${forms}/:formId/submissions/:submissionId/not-spam`, 'submissions.manage'],
    ['GET', `${forms}/:formId/submissions`, 'submissions.read'],
    [
      'POST',
      `${forms}/:formId/submissions/search`,
      'submissions.read',
      { email: 'policy-person@example.test' },
    ],
    ['GET', `${forms}/:formId/submissions/:submissionId`, 'submissions.read'],
    ['POST', `${forms}/:formId/submissions/exports`, 'submissions.export'],
    [
      'PATCH',
      `${forms}/:formId/submissions/:submissionId/answers`,
      'submissions.manage',
      { fieldId: 'fld_AAAAAAAAAAAAAAAA', value: 'Synthetic' },
    ],
    ['POST', `${forms}/:formId/submissions/:submissionId/restrict`, 'submissions.manage'],
    ['POST', `${forms}/:formId/submissions/:submissionId/unrestrict`, 'submissions.manage'],
    ['POST', `${forms}/:formId/submissions/:submissionId/withdraw-consent`, 'submissions.manage'],
    [
      'POST',
      '/api/v1/organizations/:orgId/personal-data/search',
      'submissions.read',
      { email: 'policy-person@example.test' },
    ],
    [
      'POST',
      '/api/v1/organizations/:orgId/personal-data/exports',
      'submissions.export',
      { email: 'policy-person@example.test' },
    ],
    [
      'POST',
      '/api/v1/organizations/:orgId/personal-data/withdraw-consent',
      'submissions.manage',
      { email: 'policy-person@example.test' },
    ],
    [
      'POST',
      '/api/v1/organizations/:orgId/personal-data/delete',
      'submissions.delete',
      // Another address, so the owner's allowed call leaves the synthetic response in place.
      { email: 'policy-other@example.test', confirm: 'policy-other@example.test' },
    ],
    ['GET', '/api/v1/organizations/:orgId/privacy', 'privacy.read'],
    [
      'PUT',
      '/api/v1/organizations/:orgId/privacy/details',
      'privacy.manage',
      {
        privacyPolicyUrl: null,
        revision: 0,
      },
    ],
    [
      'PUT',
      '/api/v1/organizations/:orgId/privacy/retention',
      'privacy.manage',
      // The owner's details save above raised the revision; a stale 409 is still not a denial.
      { acceptedDays: 365, spamDays: 30, testDays: 30, revision: 1 },
    ],
    [
      'PUT',
      '/api/v1/organizations/:orgId/privacy/analytics-retention',
      'privacy.manage',
      // The saves above raised the revision; a stale 409 is still not a denial.
      { pageViewDays: 90, sessionDays: 396, revision: 2 },
    ],
    [
      'PUT',
      '/api/v1/organizations/:orgId/privacy/contact-retention',
      'privacy.manage',
      { days: 365, revision: 3 },
    ],
    ['POST', '/api/v1/organizations/:orgId/contacts/search', 'contacts.read', {}],
    ['GET', '/api/v1/organizations/:orgId/contacts/options', 'contacts.read'],
    ['GET', '/api/v1/organizations/:orgId/contacts/for-response/:submissionId', 'contacts.read'],
    [
      'POST',
      '/api/v1/organizations/:orgId/contacts',
      'contacts.create',
      { email: 'policy-new@example.test', operationId: randomUUID() },
    ],
    [
      'POST',
      '/api/v1/organizations/:orgId/contacts/bulk',
      'contacts.edit',
      { action: 'status', ids: [randomUUID()], status: 'new' },
    ],
    ['GET', '/api/v1/organizations/:orgId/contacts/:contactId', 'contacts.read'],
    ['GET', '/api/v1/organizations/:orgId/contacts/:contactId/activity', 'contacts.read'],
    [
      'PATCH',
      '/api/v1/organizations/:orgId/contacts/:contactId',
      'contacts.edit',
      { status: 'contacted' },
    ],
    [
      'PUT',
      '/api/v1/organizations/:orgId/contacts/:contactId/owner',
      'contacts.assign',
      { ownerId: null },
    ],
    [
      'POST',
      '/api/v1/organizations/:orgId/contacts/:contactId/suggestions/:property',
      'contacts.edit',
      { use: true },
    ],
    [
      'POST',
      '/api/v1/organizations/:orgId/contacts/:contactId/marketing',
      'contacts.edit',
      { status: 'unsubscribed' },
    ],
    ['POST', '/api/v1/organizations/:orgId/contacts/:contactId/restrict', 'contacts.edit'],
    ['POST', '/api/v1/organizations/:orgId/contacts/:contactId/unrestrict', 'contacts.edit'],
    [
      'POST',
      '/api/v1/organizations/:orgId/contacts/:contactId/notes',
      'contacts.edit',
      { text: 'Synthetic note' },
    ],
    [
      'PATCH',
      '/api/v1/organizations/:orgId/contacts/:contactId/notes/:noteId',
      'contacts.edit',
      { text: 'Synthetic edit' },
    ],
    ['DELETE', '/api/v1/organizations/:orgId/contacts/:contactId/notes/:noteId', 'contacts.edit'],
    ['DELETE', '/api/v1/organizations/:orgId/contacts/:contactId', 'contacts.delete'],
    ['POST', '/api/v1/organizations/:orgId/contacts/:contactId/restore', 'contacts.delete'],
    [
      'POST',
      '/api/v1/organizations/:orgId/contacts/:contactId/erase',
      'submissions.delete',
      { confirm: 'not the address' },
    ],
    ['POST', '/api/v1/organizations/:orgId/contact-tags', 'contacts.edit', { name: 'Policy' }],
    [
      'PATCH',
      '/api/v1/organizations/:orgId/contact-tags/:tagId',
      'contacts.settings',
      { name: 'Renamed' },
    ],
    ['DELETE', '/api/v1/organizations/:orgId/contact-tags/:tagId', 'contacts.settings'],
    ['POST', '/api/v1/organizations/:orgId/contact-views', 'contacts.read', policyView],
    ['PUT', '/api/v1/organizations/:orgId/contact-views/:viewId', 'contacts.read', policyView],
    ['DELETE', '/api/v1/organizations/:orgId/contact-views/:viewId', 'contacts.read'],
    [
      'POST',
      '/api/v1/organizations/:orgId/contact-exports',
      'contacts.export',
      { ids: [randomUUID()] },
    ],
    ['GET', campaigns, 'campaigns.read'],
    ['POST', campaigns, 'campaigns.manage', { name: 'Policy', operationId: randomUUID() }],
    ['GET', `${campaigns}/options`, 'campaigns.read'],
    ['GET', `${campaigns}/for-asset`, 'campaigns.read'],
    ['GET', `${campaigns}/:campaignId`, 'campaigns.read'],
    ['PATCH', `${campaigns}/:campaignId`, 'campaigns.manage', { revision: 0, name: 'Policy' }],
    ['POST', `${campaigns}/:campaignId/start`, 'campaigns.manage'],
    ['POST', `${campaigns}/:campaignId/end`, 'campaigns.manage'],
    ['POST', `${campaigns}/:campaignId/archive`, 'campaigns.manage'],
    ['POST', `${campaigns}/:campaignId/restore`, 'campaigns.manage'],
    ['GET', `${campaigns}/:campaignId/performance`, 'campaigns.read'],
    ['POST', `${campaigns}/:campaignId/names`, 'campaigns.manage', { name: 'policy-name' }],
    ['DELETE', `${campaigns}/:campaignId/names/:nameId`, 'campaigns.manage'],
    ['GET', `${campaigns}/:campaignId/assets`, 'campaigns.read'],
    [
      'POST',
      `${campaigns}/:campaignId/assets`,
      'campaigns.manage',
      { type: 'form', formId: form.id },
    ],
    ['DELETE', `${campaigns}/:campaignId/assets/:assetId`, 'campaigns.manage'],
    ['PUT', `${campaigns}/:campaignId/budget`, 'campaigns.budget.manage', policyBudget],
    ['GET', `${campaigns}/:campaignId/expenses`, 'campaigns.budget.read'],
    [
      'POST',
      `${campaigns}/:campaignId/expenses`,
      'campaigns.budget.manage',
      { amount: 100, date: '2026-12-01', operationId: randomUUID() },
    ],
    [
      'PATCH',
      `${campaigns}/:campaignId/expenses/:expenseId`,
      'campaigns.budget.manage',
      { amount: 200 },
    ],
    ['DELETE', `${campaigns}/:campaignId/expenses/:expenseId`, 'campaigns.budget.manage'],
    ['GET', '/api/v1/organizations/:orgId/campaign-links', 'campaigns.read'],
    ['POST', '/api/v1/organizations/:orgId/campaign-links', 'campaigns.manage', policyLink],
    [
      'PATCH',
      '/api/v1/organizations/:orgId/campaign-links/:linkId',
      'campaigns.manage',
      { name: 'Policy' },
    ],
    ['GET', '/api/v1/organizations/:orgId/campaign-names/unclaimed', 'campaigns.manage'],
    [
      'POST',
      '/api/v1/organizations/:orgId/campaign-names/preview',
      'campaigns.manage',
      { names: ['policy'] },
    ],
    ['POST', '/api/v1/organizations/:orgId/campaign-exports', 'campaigns.read'],
    ['GET', workflows, 'automation.read'],
    [
      'POST',
      workflows,
      'automation.manage',
      {
        name: 'Policy',
        trigger: { type: 'form.response_accepted', formId: form.id },
        operationId: randomUUID(),
      },
    ],
    ['GET', `${workflows}/options`, 'automation.read'],
    ['GET', `${workflows}/:workflowId`, 'automation.read'],
    ['GET', `${workflows}/:workflowId/versions`, 'automation.read'],
    ['PATCH', `${workflows}/:workflowId`, 'automation.manage', { revision: 0, name: 'Policy' }],
    ['DELETE', `${workflows}/:workflowId`, 'automation.manage'],
    [
      'POST',
      `${workflows}/:workflowId/publish`,
      'automation.publish',
      { revision: 0, activate: true },
    ],
    ['POST', `${workflows}/:workflowId/resume`, 'automation.publish'],
    ['POST', `${workflows}/:workflowId/pause`, 'automation.manage'],
    ['POST', `${workflows}/:workflowId/archive`, 'automation.manage'],
    ['POST', `${workflows}/:workflowId/restore`, 'automation.manage'],
    ['POST', '/api/v1/organizations/:orgId/workflow-runs/search', 'automation.read', {}],
    ['GET', workflowEmail, 'automation.read'],
    ['POST', `${workflowEmail}/preview`, 'automation.read', policyEmail],
    ['POST', `${workflowEmail}/test`, 'automation.manage', policyEmail],
    ['GET', `${workflowEmail}/reply-addresses`, 'automation.read'],
    [
      'POST',
      `${workflowEmail}/reply-addresses`,
      'automation.publish',
      { email: 'policy-replies@example.test' },
    ],
    ['DELETE', `${workflowEmail}/reply-addresses/:addressId`, 'automation.publish'],
    ['GET', '/api/v1/organizations/:orgId/workflow-runs/:runId', 'automation.read'],
    ['POST', '/api/v1/organizations/:orgId/contact-imports', 'contacts.import'],
    ['GET', '/api/v1/organizations/:orgId/contact-imports', 'contacts.import'],
    ['GET', '/api/v1/organizations/:orgId/contact-imports/:importId', 'contacts.import'],
    [
      'PUT',
      '/api/v1/organizations/:orgId/contact-imports/:importId/options',
      'contacts.import',
      { mapping: { email: 0 }, existing: 'fill', tagIds: [], marketing: null },
    ],
    ['POST', '/api/v1/organizations/:orgId/contact-imports/:importId/start', 'contacts.import'],
    ['GET', '/api/v1/organizations/:orgId/contact-imports/:importId/skipped', 'contacts.import'],
    ['DELETE', '/api/v1/organizations/:orgId/contact-imports/:importId', 'contacts.import'],
    // Last: the owner's allowed call deletes the synthetic response the routes above use.
    ['DELETE', `${forms}/:formId/submissions/:submissionId`, 'submissions.delete'],
  ];

  // The policy above must name every workspace route the server registers.
  const router = app.getHttpAdapter().getInstance().router;
  const registered = router.stack
    .filter((layer) => layer.route?.path.includes(':orgId'))
    .flatMap((layer) =>
      Object.keys(layer.route.methods).map(
        (method) => `${method.toUpperCase()} ${layer.route.path}`,
      ),
    )
    .sort();
  assert.deepEqual(registered, policy.map(([method, path]) => `${method} ${path}`).sort());

  const { _id: memberMembershipId } = await databaseOf(app).memberships.findOne({
    orgId: workspace.id,
    userId: member.userId,
  });
  // Contact records the routes below act on, put back before each call: an administrator's
  // allowed delete must leave the owner's something to delete.
  const contactIds = Object.fromEntries(
    // Campaigns and what belongs to them, too.
    [
      'contactId',
      'noteId',
      'tagId',
      'viewId',
      'importId',
      'campaignId',
      'nameId',
      'linkId',
      'assetId',
      'expenseId',
      'workflowId',
      'runId',
      'addressId',
    ].map((key) => [key, randomUUID()]),
  );
  contactIds.campaignId = policyLink.campaignId;
  const seedCampaign = async () => {
    const db = databaseOf(app);
    const now = new Date();
    const { campaignId } = contactIds;
    const by = { createdBy: owner.userId, createdAt: now, updatedAt: now };
    const added = { campaignId, addedBy: owner.userId, addedAt: now };
    const put = (collection, _id, document) =>
      db[collection].replaceOne({ _id }, { orgId: workspace.id, ...document }, { upsert: true });
    await put('campaigns', campaignId, {
      name: 'Seeded',
      sortName: 'seeded',
      description: '',
      audience: '',
      goals: [],
      startedAt: now,
      currency: { code: 'NGN', digits: 2 },
      ...by,
      updatedBy: owner.userId,
      revision: 0,
      lockSequence: 0,
      operationId: campaignId,
    });
    await put('campaignNames', contactIds.nameId, {
      campaignId,
      name: 'seeded',
      claimedBy: owner.userId,
      claimedAt: now,
    });
    await put('campaignLinks', contactIds.linkId, {
      campaignId,
      name: 'Seeded',
      sortName: 'seeded',
      channel: 'x',
      paid: false,
      tags: { source: 'x', medium: 'social', campaign: 'linked' },
      destination: { type: 'form', formId: form.id },
      ...by,
      operationId: contactIds.linkId,
    });
    await put('campaignAssets', contactIds.assetId, {
      ...added,
      type: 'page',
      ref: `${site.id}:/seeded`,
    });
    await put('campaignExpenses', contactIds.expenseId, {
      ...added,
      amount: 100,
      date: '2026-12-01',
      description: '',
      operationId: contactIds.expenseId,
    });
  };
  const seedWorkflow = async () => {
    const db = databaseOf(app);
    const now = new Date();
    const { workflowId, runId, addressId } = contactIds;
    const put = (collection, _id, document) =>
      db[collection].replaceOne({ _id }, { orgId: workspace.id, ...document }, { upsert: true });
    const triggerKey = `form.response_accepted:${form.id}`;
    await put('workflows', workflowId, {
      name: 'Seeded',
      sortName: 'seeded',
      status: 'draft',
      triggerKey,
      draft: { trigger: { type: 'form.response_accepted', formId: form.id }, actions: [] },
      revision: 0,
      lockSequence: 0,
      createdBy: owner.userId,
      createdAt: now,
      updatedBy: owner.userId,
      updatedAt: now,
      operationId: workflowId,
    });
    await put('replyAddresses', addressId, {
      email: 'policy-seeded@example.test',
      status: 'verified',
      createdBy: owner.userId,
      createdAt: now,
      verifiedAt: now,
    });
    await put('workflowRuns', runId, {
      workflowId,
      versionId: workflowId,
      version: 1,
      activationId: workflowId,
      trigger: 'form.response_accepted',
      subjectId: submissionId,
      formId: form.id,
      source: 'hosted',
      occurredAt: now,
      status: 'succeeded',
      actions: [],
      createdAt: now,
      updatedAt: now,
      purgeAt: new Date(now.getTime() + 86_400_000),
    });
  };
  const seedContact = async () => {
    const db = databaseOf(app);
    const now = new Date();
    const { contactId } = contactIds;
    const put = (collection, _id, document) =>
      db[collection].replaceOne({ _id }, { orgId: workspace.id, ...document }, { upsert: true });
    await put('contacts', contactId, {
      email: 'policy-contact@example.test',
      values: {},
      suggestions: {},
      status: 'new',
      tagIds: [],
      origin: 'manual',
      formIds: [],
      websiteIds: [],
      submissionCount: 0,
      marketing: { status: 'not_set' },
      sortName: 'policy-contact@example.test',
      searchTokens: [],
      createdAt: now,
      lastActivityAt: now,
      workedAt: now,
      revision: 0,
      lockSequence: 0,
      state: 'active',
    });
    await put('contactNotes', contactIds.noteId, {
      contactId,
      text: 'Synthetic',
      userId: owner.userId,
      createdAt: now,
    });
    await put('contactTags', contactIds.tagId, { name: 'Seeded', key: 'seeded' });
    await put('contactViews', contactIds.viewId, { ...policyView, shared: true });
    await put('contactImports', contactIds.importId, {
      userId: owner.userId,
      state: 'checked',
      rows: 1,
      columns: ['Email'],
      options: { mapping: { email: 0 }, existing: 'fill', tagIds: [], marketing: null },
      problems: [],
      processed: 0,
      withoutEmail: 0,
      createdAt: now,
      updatedAt: now,
    });
  };
  const call = async (method, path, cookie, body) => {
    if (path.includes('/contact')) {
      await seedContact();
    }
    if (path.includes('/workflow')) {
      await seedWorkflow();
    }
    if (path.includes('/campaign')) {
      await seedCampaign();
    }
    const resolved = path
      .replace('/api/v1', '')
      .replace(/for-asset$/, `for-asset?type=form&ref=${form.id}`)
      .replace(':orgId', workspace.id)
      .replace(':inviteId', method === 'POST' ? invitationId : randomUUID())
      .replace(':membershipId', method === 'PUT' ? memberMembershipId : randomUUID())
      .replace(':websiteId', site.id)
      .replace(':keyId', apiKey.id)
      .replace(':domainId', site.domains[0].id)
      .replace(':formId', form.id)
      .replace(':submissionId', submissionId)
      .replace(':property', 'fullName')
      .replace(
        /:(contactId|noteId|tagId|viewId|importId|campaignId|nameId|linkId|assetId|expenseId|workflowId|runId|addressId)/g,
        (_, key) => contactIds[key],
      );
    return endpoint(resolved, cookie, body ?? (method === 'POST' ? {} : undefined), method);
  };

  for (const [method, path, permission, body] of policy) {
    const label = `${method} ${path}`;
    const asOutsider = await call(method, path, outsider.cookie, body);
    assert.equal(asOutsider.status, 404, `outsider ${label}`);

    const asMember = await call(method, path, member.cookie, body);
    const memberAllowed = rolePermissions.member.includes(permission);
    if (memberAllowed) {
      assert.ok(![401, 403, 404].includes(asMember.status), `member ${label}: ${asMember.status}`);
    } else {
      assert.equal(asMember.status, 403, `member ${label}`);
      assert.equal((await asMember.json()).code, 'forbidden');
    }

    const asAdministrator = await call(method, path, administrator.cookie, body);
    if (label.startsWith('PATCH') && label.endsWith(':noteId')) {
      // Allowed to write notes, but only the author changes one.
      assert.match((await asAdministrator.json()).message, /notes you wrote/);
    } else if (rolePermissions.administrator.includes(permission)) {
      assert.ok(
        ![401, 403, 404].includes(asAdministrator.status),
        `administrator ${label}: ${asAdministrator.status}`,
      );
    } else {
      assert.equal(asAdministrator.status, 403, `administrator ${label}`);
    }

    const asOwner = await call(method, path, owner.cookie, body);
    assert.ok(![401, 403, 404].includes(asOwner.status), `owner ${label}: ${asOwner.status}`);
  }

  const preference = (cookie) =>
    endpoint('/account/workspace-preference', cookie, { organizationId: workspace.id }, 'PUT');
  assert.equal((await preference(outsider.cookie)).status, 404);
  assert.equal((await preference(member.cookie)).status, 200);

  // Each role sees exactly its permissions, and the list of workspaces carries them too.
  for (const [person_, role] of [
    [owner, 'owner'],
    [administrator, 'administrator'],
    [member, 'member'],
  ]) {
    const view = await (await endpoint(`/organizations/${workspace.id}`, person_.cookie)).json();
    assert.equal(view.role, role);
    assert.deepEqual(view.permissions, [...rolePermissions[role]]);
    const listed = await (await endpoint('/organizations', person_.cookie)).json();
    assert.deepEqual(listed.find((item) => item.id === workspace.id).permissions, [
      ...rolePermissions[role],
    ]);
  }
});

test('a role change or removal committed during a write is honoured', async (context) => {
  const { db, endpoint, person, createWorkspace } = await start(context);
  const client = new MongoClient(process.env.MONGODB_URI);
  context.after(() => client.close());
  const memberships = client.db('nithly_marketing_test').collection('memberships');

  // Demotion lands while a rename is in flight: the rename must be refused, not applied.
  const owner = await person('race-owner');
  const workspace = await createWorkspace(owner.cookie, 'Race Workspace');
  const demotion = client.startSession();
  demotion.startTransaction();
  await memberships.updateOne(
    { orgId: workspace.id, userId: owner.userId },
    { $set: { role: 'member' } },
    { session: demotion },
  );
  const renaming = endpoint(
    `/organizations/${workspace.id}`,
    owner.cookie,
    { name: 'Raced' },
    'PATCH',
  );
  await sleep(300);
  await demotion.commitTransaction();
  await demotion.endSession();
  assert.equal((await renaming).status, 403);
  assert.equal((await db.organizations.findOne({ _id: workspace.id })).name, 'Race Workspace');
  assert.equal(
    await db.auditEvents.countDocuments({ orgId: workspace.id, action: 'workspace.renamed' }),
    0,
  );

  // Removal lands after the quick check but before the write: the cancellation must not happen.
  const second = await person('race-second');
  const other = await createWorkspace(second.cookie, 'Removal Race');
  const invited = await endpoint(`/organizations/${other.id}/invitations`, second.cookie, {
    email: `race-invitee-${randomUUID()}@example.test`,
  });
  assert.equal(invited.status, 201);
  const invitationId = (await invited.json()).id;
  const removal = client.startSession();
  removal.startTransaction();
  await memberships.deleteOne({ orgId: other.id, userId: second.userId }, { session: removal });
  const cancelling = endpoint(
    `/organizations/${other.id}/invitations/${invitationId}`,
    second.cookie,
    undefined,
    'DELETE',
  );
  await sleep(300);
  await removal.commitTransaction();
  await removal.endSession();
  assert.equal((await cancelling).status, 404);
  assert.ok(await db.invitations.findOne({ _id: invitationId }));
});

test('workspace changes record one bounded audit event each, and failures record none', async (context) => {
  const { db, endpoint, person, createWorkspace, addMember } = await start(context);
  const owner = await person('audit-owner');
  const member = await person('audit-member');
  const workspace = await createWorkspace(owner.cookie, 'Audit Workspace');
  const membershipId = (await addMember(workspace.id, member.userId)).insertedId;
  const events = (action) => db.auditEvents.find({ orgId: workspace.id, action }).toArray();

  const [created] = await events('workspace.created');
  assert.equal(created.actorUserId, owner.userId);
  assert.deepEqual(created.resource, { type: 'workspace', id: workspace.id });
  assert.equal(created.scope, 'workspace');
  assert.equal(created.purgeAt - created.occurredAt, retentionDays * 86_400_000);

  const rename = (cookie, name) =>
    endpoint(`/organizations/${workspace.id}`, cookie, { name }, 'PATCH');
  const renamed = await rename(owner.cookie, 'Audit Workspace Two');
  assert.equal(renamed.status, 200);
  assert.equal((await rename(owner.cookie, 'Audit Workspace Two')).status, 200);
  assert.equal((await rename(member.cookie, 'Member Attempt')).status, 403);
  const renames = await events('workspace.renamed');
  assert.equal(renames.length, 1);
  assert.deepEqual(renames[0].details, {
    previousName: 'Audit Workspace',
    name: 'Audit Workspace Two',
  });
  assert.equal(renames[0].requestId, renamed.headers.get('X-Request-ID'));

  const invited = await endpoint(`/organizations/${workspace.id}/invitations`, owner.cookie, {
    email: `audit-invitee-${randomUUID()}@example.test`,
  });
  const invitationId = (await invited.json()).id;
  const resend = () =>
    endpoint(`/organizations/${workspace.id}/invitations/${invitationId}/resend`, owner.cookie, {});
  assert.equal((await resend()).status, 201);
  const cancel = () =>
    endpoint(
      `/organizations/${workspace.id}/invitations/${invitationId}`,
      owner.cookie,
      undefined,
      'DELETE',
    );
  assert.equal((await cancel()).status, 200);
  assert.equal((await cancel()).status, 200);
  for (const action of ['invitation.sent', 'invitation.resent', 'invitation.cancelled']) {
    const recorded = await events(action);
    assert.equal(recorded.length, 1, action);
    assert.deepEqual(recorded[0].resource, { type: 'invitation', id: invitationId });
    assert.equal(recorded[0].details, undefined, `${action} carries no personal details`);
  }

  const remove = () =>
    endpoint(
      `/organizations/${workspace.id}/members/${membershipId}`,
      owner.cookie,
      undefined,
      'DELETE',
    );
  assert.equal((await remove()).status, 200);
  assert.equal((await remove()).status, 200);
  const removals = await events('member.removed');
  assert.equal(removals.length, 1);
  assert.deepEqual(removals[0].resource, { type: 'membership', id: membershipId });
});

test('workspace limits come from policy: an override wins over the configured default', async (context) => {
  const { db, endpoint, person, createWorkspace } = await start(context);
  const owner = await person('policy-limits');
  const workspace = await createWorkspace(owner.cookie, 'Limits Workspace');
  const seats = async () =>
    (await (await endpoint(`/organizations/${workspace.id}/seats`, owner.cookie)).json()).limit;

  await db.organizations.updateOne({ _id: workspace.id }, { $unset: { seatLimit: '' } });
  assert.equal(await seats(), 4);
  await db.organizations.updateOne({ _id: workspace.id }, { $set: { seatLimit: 7 } });
  assert.equal(await seats(), 7);
});
