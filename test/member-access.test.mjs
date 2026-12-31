import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { contactPermissions, memberPage, organization, permissions } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { hashPassword, passwordIdentity } from '../dist/modules/auth/password-credentials.js';
import { clientAddress } from './client-address.mjs';
import { databaseOf, roomForEmail } from './database.mjs';

const client = clientAddress();

const origin = 'http://127.0.0.1:5173';
const password = 'synthetic member access passphrase';

const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const mail = createServer((request, response) => {
    request.resume();
    request.on('end', () => response.writeHead(200).end('{}'));
  });
  await new Promise((resolve) => mail.listen(0, '127.0.0.1', resolve));
  context.after(() => new Promise((resolve) => mail.close(resolve)));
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
      AUTH_MAILPIT_URL: `http://127.0.0.1:${mail.address().port}`,
      AUTH_EMAIL_FROM: 'team@example.test',
      DEFAULT_ORGANIZATION_SEATS: '20',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const db = databaseOf(app);
  await roomForEmail(db);
  const orgId = randomUUID();
  const hashed = await hashPassword(password);
  await db.organizations.insertOne({
    _id: orgId,
    name: 'Access Workspace',
    createdBy: 'synthetic',
    operationId: randomUUID(),
    createdAt: new Date(),
  });
  const account = async (label) => {
    const email = `${label}-${randomUUID()}@example.test`;
    const userId = randomUUID();
    await db.users.insertOne({
      _id: userId,
      ...passwordIdentity(email),
      email,
      emailVerifiedAt: new Date(),
      password: hashed,
    });
    const signedIn = await fetch(`${url}/api/v1/auth/password/sign-in`, {
      method: 'POST',
      headers: { Origin: origin, 'X-Forwarded-For': client, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(signedIn.status, 200);
    const cookie = signedIn.headers.getSetCookie()[0].split(';')[0];
    /** `contract` is what the dashboard says it reads; 1 sends no header, as older ones do. */
    const call = async (method, path, body, contract = 2) => {
      const response = await fetch(`${url}/api/v1${path.replace(':org', orgId)}`, {
        method,
        headers: {
          Origin: origin,
          'X-Forwarded-For': client,
          Cookie: cookie,
          ...(contract > 1 && { Accept: `application/json;v=${contract}` }),
          ...(body && { 'Content-Type': 'application/json' }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    return { email, userId, call };
  };
  const join = async (label, access) => {
    const person = await account(label);
    const membershipId = randomUUID();
    await db.memberships.insertOne({
      _id: membershipId,
      orgId,
      userId: person.userId,
      role: 'member',
      joinedAt: new Date(),
      ...access,
    });
    return { ...person, membershipId };
  };
  return { db, orgId, account, join };
};

const contactsOf = (view) => view.permissions.filter((name) => name.startsWith('contacts.'));

test('contact access is given per person, by someone who has it, and applies at once', async (context) => {
  const { db, orgId, join } = await start(context);
  const owner = await join('owner', { role: 'owner' });
  const administrator = await join('administrator', { administrator: true });
  const second = await join('second-administrator', { administrator: true });
  const member = await join('member');
  const access = (who) => `/organizations/:org/members/${who.membershipId}/access`;
  const view = async (who) => (await who.call('GET', '/organizations/:org')).body;

  // An existing member gains nothing by the feature arriving.
  assert.deepEqual(contactsOf(await view(member)), []);
  assert.deepEqual(contactsOf(await view(administrator)), [...contactPermissions]);

  // An administrator gives some of it; seeing contacts always comes with it.
  const given = await administrator.call('PUT', access(member), {
    role: 'member',
    contactAccess: ['contacts.edit'],
  });
  assert.equal(given.status, 200);
  assert.deepEqual(given.body.contactAccess, ['contacts.read', 'contacts.edit']);
  assert.deepEqual(contactsOf(await view(member)), ['contacts.read', 'contacts.edit']);
  assert.ok(!(await view(member)).permissions.includes('submissions.read'), 'nothing else changes');

  // Nobody gives what they don't have.
  await owner.call('PUT', access(administrator), {
    role: 'administrator',
    contactAccess: ['contacts.read'],
  });
  const beyond = await administrator.call('PUT', access(member), {
    role: 'member',
    contactAccess: ['contacts.read', 'contacts.export'],
  });
  assert.equal(beyond.status, 403);

  // Administrators can't make, change or remove administrators, touch the owner, or themselves.
  const makeAdministrator = { role: 'administrator', contactAccess: null };
  for (const [target, body, status] of [
    [member, makeAdministrator, 403],
    [second, { role: 'member', contactAccess: null }, 403],
    [owner, { role: 'member', contactAccess: null }, 409],
    [administrator, makeAdministrator, 409],
  ]) {
    assert.equal((await administrator.call('PUT', access(target), body)).status, status);
  }
  const removal = await administrator.call(
    'DELETE',
    `/organizations/:org/members/${second.membershipId}`,
  );
  assert.equal(removal.status, 403);

  // A member can't change anyone, themselves included.
  assert.equal((await member.call('PUT', access(member), makeAdministrator)).status, 403);

  // The owner can make someone an administrator, and back.
  assert.equal((await owner.call('PUT', access(member), makeAdministrator)).status, 200);
  assert.equal((await view(member)).role, 'administrator');
  // Stored as a member with a mark, so a server from before administrators still understands it.
  const stored = await db.memberships.findOne({ _id: member.membershipId });
  assert.equal(stored.role, 'member');
  assert.equal(stored.administrator, true);
  await owner.call('PUT', access(member), { role: 'member', contactAccess: [] });
  assert.equal((await view(member)).role, 'member');
  assert.deepEqual(contactsOf(await view(member)), []);

  const audited = await db.auditEvents
    .find({ orgId, action: 'member.access_changed' })
    .sort({ occurredAt: 1 })
    .toArray();
  assert.equal(audited.length, 4, 'one entry for each change, none for a refusal');
  assert.deepEqual(audited[0].details, {
    previousRole: 'member',
    role: 'member',
    previousContacts: 'role default',
    contacts: 'read edit',
    previousCampaigns: 'role default',
    campaigns: 'role default',
    previousAutomation: 'role default',
    automation: 'role default',
  });
});

test('an invitation carries its role and contact access, within the inviter’s own', async (context) => {
  const { db, orgId, account, join } = await start(context);
  const owner = await join('owner', { role: 'owner' });
  const administrator = await join('administrator', {
    administrator: true,
    contactAccess: ['contacts.read', 'contacts.edit'],
  });
  const invitee = await account('invitee');
  const invite = (who, body) =>
    who.call('POST', '/organizations/:org/invitations', { email: invitee.email, ...body });

  assert.equal((await invite(administrator, { role: 'administrator' })).status, 403);
  assert.equal(
    (await invite(administrator, { role: 'member', contactAccess: ['contacts.export'] })).status,
    403,
  );
  assert.equal(await db.invitations.countDocuments({ orgId }), 0, 'a refusal sends nothing');

  const sent = await invite(administrator, { role: 'member', contactAccess: ['contacts.edit'] });
  assert.equal(sent.status, 201);
  const page = await owner.call('GET', '/organizations/:org/invitations/page');
  assert.equal(page.body.items[0].role, 'member');
  assert.deepEqual(page.body.items[0].contactAccess, ['contacts.read', 'contacts.edit']);

  // An older dashboard inviting the address again leaves what the invitation gives alone.
  assert.equal((await invite(administrator, {})).status, 201);
  let stored = await db.invitations.findOne({ orgId });
  assert.deepEqual(stored.contactAccess, ['contacts.read', 'contacts.edit']);

  // The owner raises it; an administrator can then no longer change it.
  assert.equal((await invite(owner, { role: 'administrator' })).status, 201);
  stored = await db.invitations.findOne({ orgId });
  assert.equal(stored.administrator, true);
  assert.equal(stored.contactAccess, undefined);
  assert.equal((await invite(administrator, { role: 'member' })).status, 403);

  const accepted = await invitee.call('POST', `/invitations/${stored._id}/accept`);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.role, 'administrator');
  assert.deepEqual(contactsOf(accepted.body), [...contactPermissions]);
});

test('a dashboard from before administrators gets answers it can read', async (context) => {
  const { join } = await start(context);
  const owner = await join('owner', { role: 'owner' });
  const administrator = await join('administrator', { administrator: true });
  await owner.call('POST', '/organizations/:org/invitations', {
    email: `older-${randomUUID()}@example.test`,
    role: 'administrator',
  });

  for (const path of ['/organizations/:org', '/organizations']) {
    const { body } = await administrator.call('GET', path, undefined, 1);
    const view = Array.isArray(body) ? body[0] : body;
    assert.equal(view.role, 'member', path);
    assert.ok(view.permissions.includes('submissions.read'), 'what it knows is still true');
    assert.ok(
      view.permissions.every(
        (name) => !name.startsWith('contacts.') && !/members\.(access|roles)/.test(name),
      ),
      path,
    );
  }
  for (const path of ['members/page', 'invitations/page', 'members']) {
    const { body } = await owner.call('GET', `/organizations/:org/${path}`, undefined, 1);
    for (const row of body.items ?? body) {
      assert.ok(['owner', 'member'].includes(row.role), path);
      assert.ok(!('contactAccess' in row), path);
    }
  }

  // The current dashboard gets everything, exactly as the contract says.
  const current = await administrator.call('GET', '/organizations/:org');
  assert.equal(organization.parse(current.body).role, 'administrator');
  assert.ok(permissions.includes('contacts.read'));
  const people = await owner.call('GET', '/organizations/:org/members/page');
  assert.ok(memberPage.parse(people.body).items.some(({ role }) => role === 'administrator'));
  const filtered = await owner.call('GET', '/organizations/:org/members/page?role=administrator');
  assert.deepEqual(
    filtered.body.items.map(({ id }) => id),
    [administrator.membershipId],
  );
  const members = await owner.call('GET', '/organizations/:org/members/page?role=member');
  assert.equal(members.body.total, 0);
});

test('campaign access is given and refused like contact access, budgets apart', async (context) => {
  const { db, orgId, account, join } = await start(context);
  const owner = await join('owner', { role: 'owner' });
  const administrator = await join('administrator', {
    administrator: true,
    campaignAccess: ['campaigns.read', 'campaigns.manage'],
  });
  const member = await join('member');
  const access = `/organizations/:org/members/${member.membershipId}/access`;
  const set = (who, body) =>
    who.call('PUT', access, { role: 'member', contactAccess: null, ...body });
  const campaignsOf = async () =>
    (await member.call('GET', '/organizations/:org')).body.permissions.filter((name) =>
      name.startsWith('campaigns.'),
    );

  // Nobody gives what they don't have themselves.
  assert.equal(
    (await set(administrator, { campaignAccess: ['campaigns.budget.read'] })).status,
    403,
  );
  const given = await set(administrator, { campaignAccess: ['campaigns.manage'] });
  assert.equal(given.status, 200);
  assert.deepEqual(await campaignsOf(), ['campaigns.read', 'campaigns.manage']);
  await set(owner, { campaignAccess: ['campaigns.budget.manage'] });
  assert.deepEqual(await campaignsOf(), [
    'campaigns.read',
    'campaigns.budget.read',
    'campaigns.budget.manage',
  ]);
  // A dashboard from before campaigns says nothing about them, and changes nothing.
  assert.equal((await set(owner, {})).status, 200);
  assert.equal((await campaignsOf()).length, 3);
  await set(owner, { campaignAccess: [] });
  assert.deepEqual(await campaignsOf(), []);
  await set(owner, { campaignAccess: null });
  const stored = await db.memberships.findOne({ _id: member.membershipId });
  assert.equal(stored.campaignAccess, undefined, 'back to the role’s own');

  const invitee = await account('invitee');
  const invite = (who, body) =>
    who.call('POST', '/organizations/:org/invitations', { email: invitee.email, ...body });
  assert.equal(
    (await invite(administrator, { campaignAccess: ['campaigns.budget.manage'] })).status,
    403,
  );
  assert.equal((await invite(owner, { campaignAccess: ['campaigns.budget.read'] })).status, 201);
  const invitation = await db.invitations.findOne({ orgId });
  const accepted = await invitee.call('POST', `/invitations/${invitation._id}/accept`);
  assert.equal(accepted.status, 200);
  assert.deepEqual(
    accepted.body.permissions.filter((name) => name.startsWith('campaigns.')),
    ['campaigns.read', 'campaigns.budget.read'],
  );
});

test('the workspace currency starts empty, and only settings change it', async (context) => {
  const { db, orgId, join } = await start(context);
  const owner = await join('owner', { role: 'owner' });
  const member = await join('member');
  const path = '/organizations/:org/reporting-settings';
  const reportingTimeZone = 'Africa/Lagos';
  assert.equal((await owner.call('GET', path)).body.currency, null);
  assert.equal((await owner.call('PUT', path, { reportingTimeZone, currency: 'XXY' })).status, 422);
  assert.equal(
    (await member.call('PUT', path, { reportingTimeZone, currency: 'NGN' })).status,
    403,
  );
  const saved = await owner.call('PUT', path, { reportingTimeZone, currency: 'NGN' });
  assert.equal(saved.body.currency, 'NGN');
  // An older dashboard saving the time zone leaves the currency alone, and isn't told of it.
  const older = await owner.call('PUT', path, { reportingTimeZone: 'UTC' }, 1);
  assert.deepEqual(older.body, { reportingTimeZone: 'UTC' });
  assert.equal((await member.call('GET', path)).body.currency, 'NGN');
  const audits = await db.auditEvents
    .find({ orgId, action: 'workspace.currency_changed' })
    .toArray();
  assert.deepEqual(
    audits.map(({ details }) => details),
    [{ previousCurrency: null, currency: 'NGN' }],
  );
});

test('automation access is given and refused the same way, and publishing apart', async (context) => {
  const { db, orgId, account, join } = await start(context);
  const owner = await join('owner', { role: 'owner' });
  const administrator = await join('administrator', {
    administrator: true,
    automationAccess: ['automation.read', 'automation.manage'],
  });
  const member = await join('member');
  const access = `/organizations/:org/members/${member.membershipId}/access`;
  const set = (who, body) =>
    who.call('PUT', access, { role: 'member', contactAccess: null, ...body });
  const automationOf = async () =>
    (await member.call('GET', '/organizations/:org')).body.permissions.filter((name) =>
      name.startsWith('automation.'),
    );
  assert.equal(
    (await set(administrator, { automationAccess: ['automation.publish'] })).status,
    403,
  );
  assert.equal((await set(owner, { automationAccess: ['automation.publish'] })).status, 200);
  assert.deepEqual(await automationOf(), ['automation.read', 'automation.publish']);
  // A dashboard from before automation says nothing about it, and changes nothing.
  assert.equal((await set(owner, {})).status, 200);
  assert.equal((await automationOf()).length, 2);
  await set(owner, { automationAccess: [] });
  assert.deepEqual(await automationOf(), []);
  assert.equal((await member.call('GET', '/organizations/:org/workflows')).status, 403);
  await set(owner, { automationAccess: null });
  const stored = await db.memberships.findOne({ _id: member.membershipId });
  assert.equal(stored.automationAccess, undefined, 'back to the role’s own');

  const invitee = await account('invitee');
  const invite = (who, body) =>
    who.call('POST', '/organizations/:org/invitations', { email: invitee.email, ...body });
  assert.equal(
    (await invite(administrator, { automationAccess: ['automation.publish'] })).status,
    403,
  );
  assert.equal((await invite(owner, { automationAccess: ['automation.read'] })).status, 201);
  const invitation = await db.invitations.findOne({ orgId });
  const accepted = await invitee.call('POST', `/invitations/${invitation._id}/accept`);
  assert.equal(accepted.status, 200);
  assert.deepEqual(
    accepted.body.permissions.filter((name) => name.startsWith('automation.')),
    ['automation.read'],
  );
});
