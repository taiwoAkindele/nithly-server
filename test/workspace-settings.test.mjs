import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { rolePermissions } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { clientAddress } from './client-address.mjs';
import { databaseOf } from './database.mjs';
import { hashPassword, passwordIdentity } from '../dist/modules/auth/password-credentials.js';

const client = clientAddress();

const origin = 'http://127.0.0.1:5173';

test("workspace preference and rename stay within the caller's memberships", async (context) => {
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
  const url = await app.getUrl();
  const db = databaseOf(app);
  const run = randomUUID();
  const password = 'synthetic workspace settings passphrase';

  const endpoint = (path, cookie, body, method = body ? 'POST' : 'GET', from = origin) =>
    fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        Origin: from,
        'X-Forwarded-For': client,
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
    return { userId, cookie: signIn.headers.getSetCookie()[0].split(';')[0] };
  };
  const createWorkspace = async (cookie, name) => {
    const created = await endpoint('/organizations', cookie, { name, operationId: randomUUID() });
    assert.equal(created.status, 201);
    return (await created.json()).id;
  };
  const preference = async (cookie) => {
    const result = await endpoint('/account/workspace-preference', cookie);
    assert.equal(result.status, 200);
    return (await result.json()).organizationId;
  };
  const choose = (cookie, organizationId) =>
    endpoint('/account/workspace-preference', cookie, { organizationId }, 'PUT');
  const nameOf = async (orgId) => (await db.organizations.findOne({ _id: orgId }))?.name;

  const owner = await person('owner');
  const member = await person('member');
  const outsider = await person('outsider');
  const first = await createWorkspace(owner.cookie, 'Juniper Studio');
  const second = await createWorkspace(owner.cookie, 'Harbour Foods');
  const foreign = await createWorkspace(outsider.cookie, 'Unrelated Workspace');
  const membershipId = randomUUID();
  await db.memberships.insertOne({
    _id: membershipId,
    orgId: first,
    userId: member.userId,
    role: 'member',
    joinedAt: new Date(),
  });

  // Preference: starts empty, accepts only the caller's workspaces.
  assert.equal(await preference(owner.cookie), null);
  assert.equal((await choose(owner.cookie, second)).status, 200);
  assert.equal(await preference(owner.cookie), second);
  assert.equal((await choose(owner.cookie, foreign)).status, 404);
  assert.equal(await preference(owner.cookie), second);
  assert.equal((await choose(owner.cookie, 'not-an-id')).status, 422);
  assert.equal((await endpoint('/account/workspace-preference')).status, 401);
  assert.equal(
    (
      await endpoint(
        '/account/workspace-preference',
        owner.cookie,
        { organizationId: first },
        'PUT',
        'https://evil.example',
      )
    ).status,
    403,
  );
  assert.equal(await preference(owner.cookie), second);

  // A stored preference is dropped once the membership ends.
  assert.equal((await choose(member.cookie, first)).status, 200);
  assert.equal(await preference(member.cookie), first);
  const removed = await endpoint(
    `/organizations/${first}/members/${membershipId}`,
    owner.cookie,
    undefined,
    'DELETE',
  );
  assert.equal(removed.status, 200);
  assert.equal(await preference(member.cookie), null);
  assert.equal((await choose(member.cookie, first)).status, 404);

  // Rename: owner only, name only, validated.
  const rename = (cookie, orgId, body, from) =>
    endpoint(`/organizations/${orgId}`, cookie, body, 'PATCH', from);
  const renamed = await rename(owner.cookie, first, { name: '  Juniper Studio Lagos  ' });
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), {
    id: first,
    name: 'Juniper Studio Lagos',
    role: 'owner',
    // No contract is named here, so these answers are the ones older dashboards read.
    permissions: rolePermissions.owner.filter(
      (name) => !/^(automation\.|contacts\.|campaigns\.|members\.(access|roles)$)/.test(name),
    ),
  });
  assert.equal(await nameOf(first), 'Juniper Studio Lagos');

  await db.memberships.insertOne({
    _id: randomUUID(),
    orgId: first,
    userId: member.userId,
    role: 'member',
    joinedAt: new Date(),
  });
  assert.equal((await rename(member.cookie, first, { name: 'Taken Over' })).status, 403);
  assert.equal((await rename(outsider.cookie, first, { name: 'Taken Over' })).status, 404);
  assert.equal((await rename(owner.cookie, foreign, { name: 'Taken Over' })).status, 404);
  assert.equal((await rename(owner.cookie, first, { name: 'X' })).status, 422);
  assert.equal(
    (await rename(owner.cookie, first, { name: 'Juniper', seatLimit: 500 })).status,
    422,
  );
  assert.equal((await rename(undefined, first, { name: 'Taken Over' })).status, 401);
  assert.equal(
    (await rename(owner.cookie, first, { name: 'Taken Over' }, 'https://evil.example')).status,
    403,
  );
  assert.equal(await nameOf(first), 'Juniper Studio Lagos');
  assert.equal(await nameOf(foreign), 'Unrelated Workspace');
  assert.equal((await db.organizations.findOne({ _id: first }))?.seatLimit !== 500, true);
});
