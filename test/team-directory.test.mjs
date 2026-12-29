import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { clientAddress } from './client-address.mjs';
import { databaseOf } from './database.mjs';
import { hashPassword, passwordIdentity } from '../dist/modules/auth/password-credentials.js';

const client = clientAddress();

const origin = 'http://127.0.0.1:5173';

test('team directories bound results and apply search, sorting and authorization to the entire workspace', async (context) => {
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
  const owner = randomUUID();
  const email = `owner-${run}@example.test`;
  const password = 'synthetic team directory passphrase';
  await db.users.insertOne({
    _id: owner,
    ...passwordIdentity(email),
    email,
    firstName: 'Workspace',
    lastName: 'Owner',
    emailVerifiedAt: new Date(),
    password: await hashPassword(password),
  });
  const endpoint = (path, cookie, body, method = body ? 'POST' : 'GET') =>
    fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        Origin: origin,
        'X-Forwarded-For': client,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  const signIn = await endpoint('/auth/password/sign-in', undefined, { email, password });
  assert.equal(signIn.status, 200);
  const cookie = signIn.headers.getSetCookie()[0].split(';')[0];
  const read = async (path, identity = cookie) => {
    const result = await endpoint(path, identity);
    const data = await result.json();
    assert.equal(result.status, 200, JSON.stringify(data));
    return data;
  };

  let largeWorkspace;
  let lastMembership;
  const joinedAt = new Date('2026-01-10T12:00:00Z');
  for (const size of [1, 20, 100, 500]) {
    const created = await endpoint('/organizations', cookie, {
      name: `Fixture ${size}`,
      operationId: randomUUID(),
    });
    assert.equal(created.status, 201);
    const { id: orgId } = await created.json();
    const members = Array.from({ length: size - 1 }, (_, index) => {
      const number = String(index + 1).padStart(3, '0');
      return {
        user: {
          _id: randomUUID(),
          issuer: 'test-team-directory',
          subject: `${orgId}:${number}`,
          email: `contact-${number}-${orgId}@example.test`,
          firstName: 'Talented',
          lastName: `Member ${number}`,
        },
        hasJoinDate: index % 2 === 0,
      };
    });
    if (members.length) {
      await db.users.insertMany(members.map(({ user }) => user));
      const memberships = members.map(({ user, hasJoinDate }) => ({
        _id: randomUUID(),
        orgId,
        userId: user._id,
        role: 'member',
        ...(hasJoinDate && { joinedAt }),
      }));
      await db.memberships.insertMany(memberships);
      if (size === 500) {
        lastMembership = memberships.at(-1);
      }
    }

    const page = await read(`/organizations/${orgId}/members/page`);
    assert.equal(page.total, size);
    assert.equal(page.items.length, Math.min(20, size));
    assert.equal(page.items[0].role, size === 1 ? 'owner' : 'member');
    assert.equal(page.items[0].name, size === 1 ? 'Workspace Owner' : 'Talented Member 001');
    assert.ok(page.items[0].joinedAt);
    const empty = await read(`/organizations/${orgId}/members/page?q=missing.test&page=4`);
    assert.deepEqual(empty, { items: [], total: 0, page: 1, pageSize: 20 });
    if (size === 500) {
      largeWorkspace = orgId;
    }
  }

  const base = `/organizations/${largeWorkspace}`;
  const nameSearch = await read(`${base}/members/page?q=talented+member+499`);
  assert.equal(nameSearch.total, 1);
  assert.equal(nameSearch.items[0].name, 'Talented Member 499');
  assert.equal(nameSearch.items[0].id, lastMembership._id);
  const emailSearch = await read(`${base}/members/page?q=CONTACT-498&role=member`);
  assert.equal(emailSearch.total, 1);
  assert.equal(emailSearch.items[0].joinedAt, null);
  const literal = await read(`${base}/members/page?q=.%2A`);
  assert.equal(literal.total, 0);
  const second = await read(
    `${base}/members/page?sort=email&direction=desc&pageSize=100&page=2&role=member`,
  );
  assert.equal(second.total, 499);
  assert.equal(second.items.length, 100);
  assert.match(second.items[0].email, /^contact-399-/);
  assert.match(second.items.at(-1).email, /^contact-300-/);
  const ownerOnly = await read(`${base}/members/page?role=owner&sort=joinedAt`);
  assert.equal(ownerOnly.total, 1);
  assert.equal(ownerOnly.items[0].email, email);
  assert.equal((await endpoint(`${base}/members/page?pageSize=101`, cookie)).status, 422);
  assert.equal((await endpoint(`${base}/members/page?sort=password`, cookie)).status, 422);

  // A fixture user can read the roster for their workspace but cannot read invitation history.
  const memberUser = await db.users.findOne({ _id: lastMembership.userId });
  await db.users.updateOne(
    { _id: memberUser._id },
    { $set: { ...passwordIdentity(memberUser.email), password: await hashPassword(password) } },
  );
  const memberSignIn = await endpoint('/auth/password/sign-in', undefined, {
    email: memberUser.email,
    password,
  });
  assert.equal(memberSignIn.status, 200);
  const memberCookie = memberSignIn.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await read(`${base}/members/page`, memberCookie)).total, 500);
  assert.equal((await endpoint(`${base}/invitations/page`, memberCookie)).status, 403);
  assert.equal(
    (await endpoint(`${base}/members/${lastMembership._id}`, memberCookie, undefined, 'DELETE'))
      .status,
    403,
  );

  const now = Date.now();
  const activeLegacy = {
    _id: randomUUID(),
    orgId: largeWorkspace,
    email: 'untracked@example.test',
    tokenHash: randomUUID(),
    expiresAt: new Date(now + 120_000),
  };
  await db.invitations.insertOne(activeLegacy);
  await db.invitationHistory.insertMany(
    Array.from({ length: 100 }, (_, index) => ({
      _id: randomUUID(),
      orgId: largeWorkspace,
      email: `invite-${String(index).padStart(3, '0')}@example.test`,
      state: index < 90 ? 'accepted' : 'pending',
      invitedBy: owner,
      sentAt: new Date(now - 300_000 + index),
      expiresAt: new Date(now - 1_000),
      purgeAt: new Date(now + 120_000),
    })),
  );
  const all = await read(`${base}/invitations/page?status=all&page=2`);
  assert.equal(all.total, 101);
  assert.equal(all.items.length, 20);
  assert.equal(all.items[0].email, 'invite-079@example.test');
  assert.equal(all.items[0].inviter, 'Workspace Owner');
  const pending = await read(`${base}/invitations/page`);
  assert.equal(pending.total, 1);
  assert.equal(pending.items[0].sentAt, null);
  assert.equal(pending.items[0].inviter, null);
  assert.equal(pending.items[0].id, activeLegacy._id);
  const expired = await read(`${base}/invitations/page?status=expired&q=invite-09`);
  assert.equal(expired.total, 10);
  assert.ok(expired.items.every((invitation) => invitation.status === 'expired'));

  const privateWorkspace = await endpoint('/organizations', memberCookie, {
    name: 'Private fixture',
    operationId: randomUUID(),
  });
  const { id: privateId } = await privateWorkspace.json();
  assert.equal((await endpoint(`/organizations/${privateId}/members/page`, cookie)).status, 404);
  assert.equal((await read(`/organizations/${privateId}/invitations/page`, memberCookie)).total, 0);
  assert.equal(
    (
      await endpoint(
        `/organizations/${privateId}/invitations/${activeLegacy._id}`,
        memberCookie,
        undefined,
        'DELETE',
      )
    ).status,
    200,
  );
  assert.equal((await read(`${base}/invitations/page`)).total, 1);
  const cancelled = await endpoint(
    `${base}/invitations/${activeLegacy._id}`,
    cookie,
    undefined,
    'DELETE',
  );
  assert.equal(cancelled.status, 200);
  assert.equal(
    (await read(`${base}/invitations/page?status=cancelled`)).items[0].id,
    activeLegacy._id,
  );

  assert.equal(
    (await endpoint(`${base}/members/${lastMembership._id}`, cookie, undefined, 'DELETE')).status,
    200,
  );
  const clamped = await read(`${base}/members/page?page=500&pageSize=1`);
  assert.equal(clamped.page, 499);
  assert.equal(clamped.total, 499);
  assert.equal(clamped.items.length, 1);
  assert.equal((await endpoint(`${base}/members/page`, memberCookie)).status, 404);
});
