import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { rolePermissions } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { hashPassword, passwordIdentity } from '../dist/modules/auth/password-credentials.js';

const asMember = { role: 'member', permissions: [...rolePermissions.member] };
const origin = 'http://127.0.0.1:5173';
/** Published agreements: sign-up needs the Terms and Privacy Policy. */
const published = {
  TERMS_VERSION: 'terms-password-test',
  TERMS_URL: 'https://legal.example.test/terms/',
  DPA_VERSION: 'dpa-password-test',
  DPA_URL: 'https://legal.example.test/dpa/',
  PRIVACY_VERSION: 'privacy-password-test',
  PRIVACY_URL: 'https://legal.example.test/privacy/',
};
const agreements = {
  termsVersion: published.TERMS_VERSION,
  privacyVersion: published.PRIVACY_VERSION,
};

const openInbox = async (context) => {
  if (process.env.NITHLY_TEST_MAILPIT_URL) {
    const url = process.env.NITHLY_TEST_MAILPIT_URL;
    return {
      url,
      message: async (email, subject) => {
        const endpoint = new URL('/view/latest.txt', url);
        endpoint.searchParams.set('query', `to:${email} subject:"${subject}"`);
        const response = await fetch(endpoint);
        return response.ok ? response.text() : undefined;
      },
    };
  }

  const messages = [];
  const inbox = createServer(async (request, response) => {
    assert.equal(request.url, '/api/v1/send');
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    messages.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.writeHead(200).end('{}');
  });
  await new Promise((resolve) => inbox.listen(0, '127.0.0.1', resolve));
  context.after(
    () =>
      new Promise((resolve, reject) => inbox.close((error) => (error ? reject(error) : resolve()))),
  );
  return {
    url: `http://127.0.0.1:${inbox.address().port}`,
    message: async (email, subject) =>
      messages.findLast((entry) => entry.To[0].Email === email && entry.Subject === subject)?.Text,
  };
};

const readEmailValue = async (inbox, email, subject, pattern, previousValue) => {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const text = await inbox.message(email, subject);
    const value = text?.match(pattern)?.[0];
    if (value && value !== previousValue) {
      return value;
    }
    await delay(100);
  }
  assert.fail('Account email did not arrive in the test inbox.');
};

const readSignupLink = async (inbox, email) =>
  new URL(await readEmailValue(inbox, email, 'Finish signing up for Nithly', /^https?:\/\/\S+$/m));
const readResetLink = async (inbox, email, previous) =>
  new URL(
    await readEmailValue(inbox, email, 'Reset your Nithly password', /^https?:\/\/\S+$/m, previous),
  );

const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const inbox = await openInbox(context);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      JOB_RUNNER: 'off',
      APP_ORIGIN: origin,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      AUTH_MAIL_TRANSPORT: 'mailpit',
      AUTH_MAILPIT_URL: inbox.url,
      AUTH_EMAIL_FROM: 'auth@example.test',
      ...published,
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const api = (path, json, cookie, method = json ? 'POST' : 'GET') =>
    fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(json && { body: JSON.stringify(json) }),
    });
  return { app, api, inbox };
};

test('email verification repairs a missing date and lets the owner accept agreements', async (context) => {
  const { app, api, inbox } = await start(context);
  const db = databaseOf(app);
  const makeAccount = async () => {
    const userId = randomUUID();
    const email = `verification-${userId}@example.test`;
    const password = await hashPassword('synthetic-only passphrase');
    const session = randomBytes(32).toString('base64url');
    await db.users.insertOne({ _id: userId, ...passwordIdentity(email), email, password });
    await db.sessions.insertOne({
      _id: tokenHash(session),
      userId,
      passwordVersion: password.version,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return { userId, email, password, cookie: `nithly_session=${session}` };
  };
  const owner = await makeAccount();
  const other = await makeAccount();
  const path = '/account/email-verification';
  const confirm = (token, cookie = owner.cookie) => api(`${path}/confirm`, { token }, cookie);
  const send = async (previous) => {
    const sent = await api(path, {}, owner.cookie);
    assert.equal(sent.status, 202);
    assert.deepEqual(await sent.json(), { ok: true });
    const link = new URL(
      await readEmailValue(
        inbox,
        owner.email,
        'Verify your Nithly email address',
        /^https?:\/\/\S+$/m,
        previous?.href,
      ),
    );
    assert.equal(link.origin, origin);
    assert.equal(link.pathname, '/verify-email');
    assert.equal(link.search, '');
    assert.equal(link.href.includes(owner.email), false);
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    return { link, token };
  };

  const workspace = await api(
    '/organizations',
    { name: 'Verification test', operationId: randomUUID() },
    owner.cookie,
  );
  assert.equal(workspace.status, 201);
  const { id } = await workspace.json();
  const accept = () =>
    api(
      `/organizations/${id}/privacy/agreements`,
      {
        termsVersion: published.TERMS_VERSION,
        dpaVersion: published.DPA_VERSION,
        revision: 0,
        decision: 'accepted',
      },
      owner.cookie,
      'PUT',
    );
  const blocked = await accept();
  assert.equal(blocked.status, 422);
  assert.equal((await blocked.json()).code, 'email_unverified');
  assert.equal((await api(path, {})).status, 401);
  assert.equal((await api(`${path}/confirm`, {})).status, 401);

  const first = await send();
  const pending = await db.users.findOne({ _id: owner.userId });
  assert.equal(JSON.stringify(pending).includes(first.token), false);
  assert.ok(pending.emailVerification.expiresAt > new Date());
  assert.equal((await confirm(first.token, other.cookie)).status, 422);
  assert.equal((await confirm(first.token, '')).status, 401);
  assert.equal((await confirm('invalid')).status, 422);
  await db.users.updateOne(
    { _id: owner.userId },
    { $set: { 'emailVerification.expiresAt': new Date(0) } },
  );
  assert.equal((await confirm(first.token)).status, 422);
  assert.equal(
    (await api('/account/profile', undefined, owner.cookie).then((res) => res.json()))
      .emailVerifiedAt,
    null,
  );

  const next = await send(first.link);
  assert.equal((await confirm(first.token)).status, 422);
  const results = await Promise.all([confirm(next.token), confirm(next.token)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 422]);
  assert.equal((await confirm(next.token)).status, 422);
  const verified = await db.users.findOne({ _id: owner.userId });
  assert.ok(verified.emailVerifiedAt instanceof Date);
  assert.equal(verified.emailVerification, undefined);
  assert.deepEqual(verified.password, owner.password);
  assert.equal((await db.users.findOne({ _id: other.userId })).emailVerifiedAt, undefined);
  const profile = await api('/account/profile', undefined, owner.cookie);
  assert.equal((await profile.json()).emailVerifiedAt, verified.emailVerifiedAt.toISOString());
  assert.equal((await accept()).status, 200);
  const events = await db.auditEvents
    .find({ actorUserId: owner.userId, action: 'account.email_verified' })
    .toArray();
  assert.equal(events.length, 1);
  assert.equal(JSON.stringify(events).includes(next.token), false);
  assert.equal(JSON.stringify(events).includes(owner.email), false);
  assert.equal((await api(path, {}, owner.cookie)).status, 409);
});

test('password links, session revocation, and membership in multiple workspaces', async (context) => {
  const { app, api, inbox } = await start(context);
  const email = `password-${randomUUID()}@example.test`;
  const initial = 'synthetic-only passphrase';
  const updated = 'new synthetic-only passphrase';
  const login = (password) => api('/auth/password/sign-in', { email, password });

  const inviteId = randomUUID();
  assert.equal((await api('/auth/password/registration', { email, inviteId })).status, 202);
  const signupLink = await readSignupLink(inbox, email);
  assert.equal(signupLink.origin, origin);
  assert.equal(signupLink.pathname, '/sign-up/complete');
  assert.equal(signupLink.search, '');
  assert.equal(signupLink.href.includes(email), false);
  const verification = new URLSearchParams(signupLink.hash.slice(1)).get('token');
  assert.ok(verification?.length === 43);
  assert.equal((await api('/auth/password/registration/confirm')).status, 404);
  assert.equal((await login(initial)).status, 401);
  const signup = { token: verification, password: initial, agreements };
  const completed = await api('/auth/password/registration/confirm', signup);
  assert.equal(completed.status, 200);
  assert.deepEqual(await completed.json(), { ok: true, inviteId });
  const created = await databaseOf(app).users.findOne({ email });
  assert.equal(created.agreements.termsVersion, agreements.termsVersion);
  assert.equal(created.agreements.privacyVersion, agreements.privacyVersion);
  assert.equal((await api('/auth/password/registration/confirm', signup)).status, 422);

  const expiredEmail = `expired-${randomUUID()}@example.test`;
  const originalFetch = globalThis.fetch;
  const rejected = context.mock.method(globalThis, 'fetch', (input, init) =>
    String(input) === new URL('/api/v1/send', inbox.url).href
      ? Promise.resolve(new Response(null, { status: 502 }))
      : originalFetch(input, init),
  );
  const failed = await api('/auth/password/registration', { email: expiredEmail });
  rejected.mock.restore();
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).code, 'unavailable');
  assert.equal(await databaseOf(app).registrationLinks.countDocuments({ email: expiredEmail }), 0);
  assert.equal((await api('/auth/password/registration', { email: expiredEmail })).status, 202);
  const expired = await readSignupLink(inbox, expiredEmail);
  await databaseOf(app).registrationLinks.updateOne(
    { email: expiredEmail },
    { $set: { expiresAt: new Date(Date.now() - 1000) } },
  );
  const expiredProof = new URLSearchParams(expired.hash.slice(1)).get('token');
  assert.equal(
    (
      await api('/auth/password/registration/confirm', {
        token: expiredProof,
        password: initial,
        agreements,
      })
    ).status,
    422,
  );
  const signedIn = await login(initial);
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.getSetCookie()[0].split(';')[0];
  const session = await api('/session', undefined, cookie);
  assert.equal(session.status, 200);
  const { user } = await session.json();

  const missing = await api('/auth/password/reset', {
    email: `missing-${randomUUID()}@example.test`,
  });
  const reset = await api('/auth/password/reset', { email, inviteId });
  assert.equal(reset.status, 202);
  assert.equal(reset.status, missing.status);
  assert.deepEqual(await reset.json(), await missing.json());
  const expiredReset = await readResetLink(inbox, email);
  assert.equal(expiredReset.origin, origin);
  assert.equal(expiredReset.pathname, '/forgot-password/complete');
  assert.equal(expiredReset.search, '');
  assert.equal(expiredReset.href.includes(email), false);
  const expiredToken = new URLSearchParams(expiredReset.hash.slice(1)).get('token');
  assert.ok(expiredToken?.length === 43);
  const past = new Date(Date.now() - 1000);
  await databaseOf(app).passwordResets.updateOne(
    { userId: user.id },
    { $set: { expiresAt: past, refreshAfter: past } },
  );
  assert.equal(
    (await api('/auth/password/reset/confirm', { token: expiredToken, password: updated })).status,
    422,
  );
  assert.equal((await api('/auth/password/reset', { email, inviteId })).status, 202);
  const resetLink = await readResetLink(inbox, email, expiredReset.href);
  const token = new URLSearchParams(resetLink.hash.slice(1)).get('token');
  assert.ok(token?.length === 43);
  assert.equal((await api('/auth/password/reset/confirm')).status, 404);
  assert.equal((await api('/session', undefined, cookie)).status, 200);
  assert.equal(
    (await api('/auth/password/reset/confirm', { token: verification, password: updated })).status,
    422,
  );
  const change = { token, password: updated };
  const confirmed = await api('/auth/password/reset/confirm', change);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(await confirmed.json(), { ok: true, inviteId });
  assert.equal((await api('/auth/password/reset/confirm', change)).status, 422);
  assert.equal((await api('/session', undefined, cookie)).status, 401);
  assert.equal((await login(initial)).status, 401);
  const ownerLogin = await login(updated);
  assert.equal(ownerLogin.status, 200);
  const ownerCookie = ownerLogin.headers.getSetCookie()[0].split(';')[0];

  const existing = await api('/auth/password/registration', { email, inviteId });
  assert.equal(existing.status, 202);
  assert.deepEqual(await existing.json(), { ok: true });
  const signInLink = await readEmailValue(
    inbox,
    email,
    'Continue to your Nithly account',
    /^https?:\/\/\S+$/m,
  );
  assert.equal(signInLink, `${origin}/sign-in?invite=${inviteId}`);
  assert.equal((await api('/auth/password/registration', { email, inviteId })).status, 429);

  const createWorkspace = async (name, identityCookie) => {
    const response = await api(
      '/organizations',
      { name, operationId: randomUUID() },
      identityCookie,
    );
    assert.equal(response.status, 201);
    return response.json();
  };
  const seatTotals = async (workspace) => {
    const response = await api(`/organizations/${workspace.id}/seats`, undefined, ownerCookie);
    assert.equal(response.status, 200);
    const { occupied, reserved } = await response.json();
    return { occupied, reserved };
  };
  const invitedEmail = `invited-${randomUUID()}@example.test`;
  const issueInvitation = async (workspace, previousLink) => {
    const response = await api(
      `/organizations/${workspace.id}/invitations`,
      { email: invitedEmail },
      ownerCookie,
    );
    assert.equal(response.status, 201);
    const invitation = await response.json();
    assert.equal(invitation.delivered, true);
    assert.equal(invitation.url, `${origin}/invitations/${invitation.id}`);
    const link = new URL(
      await readEmailValue(
        inbox,
        invitedEmail,
        'You are invited to join a Nithly team',
        /^https?:\/\/\S+$/m,
        previousLink,
      ),
    );
    assert.equal(link.origin, origin);
    assert.equal(link.pathname, `/invitations/${invitation.id}/respond`);
    assert.equal(link.search, '');
    const token = new URLSearchParams(link.hash.slice(1)).get('token');
    assert.ok(token?.length === 43);
    return { id: invitation.id, path: `/invitations/${invitation.id}`, token, link: link.href };
  };

  const firstWorkspace = await createWorkspace('First team', ownerCookie);
  const originalInvite = await issueInvitation(firstWorkspace);
  const firstTeam = `/organizations/${firstWorkspace.id}`;
  const pendingHistory = async (status = 'pending') => {
    const response = await api(
      `${firstTeam}/invitations/page?status=${status}`,
      undefined,
      ownerCookie,
    );
    assert.equal(response.status, 200);
    return response.json();
  };
  const initialHistory = await pendingHistory();
  assert.equal(initialHistory.total, 1);
  assert.equal(initialHistory.items[0].inviter, email);
  assert.equal(initialHistory.items[0].delivery, 'sent');
  assert.ok(initialHistory.items[0].sentAt);
  assert.equal('responseTokenHash' in initialHistory.items[0], false);

  const declineDelivery = context.mock.method(globalThis, 'fetch', (input, init) =>
    String(input) === new URL('/api/v1/send', inbox.url).href
      ? Promise.resolve(new Response(null, { status: 503 }))
      : originalFetch(input, init),
  );
  const resendPath = `${firstTeam}/invitations/${originalInvite.id}/resend`;
  const failedResend = await api(resendPath, {}, ownerCookie);
  declineDelivery.mock.restore();
  assert.equal(failedResend.status, 201);
  assert.equal((await failedResend.json()).delivered, false);
  const failedHistory = await pendingHistory();
  assert.equal(failedHistory.items[0].delivery, 'failed');
  assert.equal(failedHistory.items[0].sentAt, initialHistory.items[0].sentAt);
  assert.equal(
    (await api(`${originalInvite.path}/preview`, { token: originalInvite.token })).status,
    200,
  );
  assert.deepEqual(await seatTotals(firstWorkspace), { occupied: 1, reserved: 1 });

  const resend = await api(resendPath, {}, ownerCookie);
  assert.equal(resend.status, 201);
  assert.equal((await resend.json()).delivered, true);
  const link = new URL(
    await readEmailValue(
      inbox,
      invitedEmail,
      'You are invited to join a Nithly team',
      /^https?:\/\/\S+$/m,
      originalInvite.link,
    ),
  );
  const first = {
    ...originalInvite,
    link: link.href,
    token: new URLSearchParams(link.hash.slice(1)).get('token'),
  };
  assert.equal(first.id, originalInvite.id);
  assert.equal(
    (await api(`${originalInvite.path}/preview`, { token: originalInvite.token })).status,
    404,
  );
  const preview = await api(`${first.path}/preview`, { token: first.token });
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).passwordMode, 'new');
  assert.deepEqual(await seatTotals(firstWorkspace), { occupied: 1, reserved: 1 });

  const invitationPassword = 'separate synthetic passphrase';
  const firstAccepted = await api(`${first.path}/join`, {
    token: first.token,
    mode: 'new',
    password: invitationPassword,
    agreements,
  });
  assert.equal(firstAccepted.status, 200);
  assert.deepEqual(await firstAccepted.json(), { ...firstWorkspace, ...asMember });
  const invited = await databaseOf(app).users.findOne({ email: invitedEmail });
  assert.equal(invited.agreements.termsVersion, agreements.termsVersion);
  assert.equal(invited.agreements.privacyVersion, agreements.privacyVersion);
  const memberCookie = firstAccepted.headers.getSetCookie()[0].split(';')[0];
  assert.deepEqual(await seatTotals(firstWorkspace), { occupied: 2, reserved: 0 });
  assert.equal((await pendingHistory('accepted')).items[0].id, first.id);
  assert.equal((await api(resendPath, {}, ownerCookie)).status, 404);
  const firstMembers = await api(`${firstTeam}/members/page`, undefined, ownerCookie);
  assert.equal(firstMembers.status, 200);
  assert.ok((await firstMembers.json()).items.every(({ joinedAt }) => joinedAt));
  assert.equal((await api(`${first.path}/reject`, { token: first.token })).status, 404);

  const personalWorkspace = await createWorkspace('Personal workspace', memberCookie);
  const secondWorkspace = await createWorkspace('Second team', ownerCookie);
  const second = await issueInvitation(secondWorkspace, first.link);
  const existingPreview = await api(`${second.path}/preview`, { token: second.token });
  assert.equal(existingPreview.status, 200);
  assert.equal((await existingPreview.json()).passwordMode, 'existing');
  assert.equal(
    (
      await api(`${second.path}/join`, {
        token: second.token,
        mode: 'new',
        password: invitationPassword,
        agreements,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await api(`${second.path}/join`, {
        token: second.token,
        mode: 'existing',
        password: 'incorrect test password',
      })
    ).status,
    401,
  );
  assert.deepEqual(await seatTotals(secondWorkspace), { occupied: 1, reserved: 1 });
  const secondAccepted = await api(`${second.path}/join`, {
    token: second.token,
    mode: 'existing',
    password: invitationPassword,
  });
  assert.equal(secondAccepted.status, 200);
  const updatedMemberCookie = secondAccepted.headers.getSetCookie()[0].split(';')[0];
  assert.deepEqual(await seatTotals(secondWorkspace), { occupied: 2, reserved: 0 });

  const thirdWorkspace = await createWorkspace('Unjoined team', ownerCookie);
  const third = await issueInvitation(thirdWorkspace, second.link);
  assert.equal((await api(`${third.path}/reject`, { token: second.token })).status, 404);
  assert.deepEqual(await seatTotals(thirdWorkspace), { occupied: 1, reserved: 1 });
  assert.equal((await api(`${third.path}/reject`, { token: third.token })).status, 200);
  assert.equal((await api(`${third.path}/preview`, { token: third.token })).status, 404);
  assert.deepEqual(await seatTotals(thirdWorkspace), { occupied: 1, reserved: 0 });
  const thirdHistory = await api(
    `/organizations/${thirdWorkspace.id}/invitations/page?status=rejected`,
    undefined,
    ownerCookie,
  );
  assert.equal(thirdHistory.status, 200);
  assert.equal((await thirdHistory.json()).items[0].id, third.id);

  const list = await api('/organizations', undefined, updatedMemberCookie);
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), [
    { ...firstWorkspace, ...asMember },
    personalWorkspace,
    { ...secondWorkspace, ...asMember },
  ]);
  assert.equal(
    (await api(`/organizations/${thirdWorkspace.id}`, undefined, updatedMemberCookie)).status,
    404,
  );

  assert.equal((await api('/account/profile')).status, 401);
  const profile = await api('/account/profile', undefined, updatedMemberCookie);
  assert.equal(profile.status, 200);
  const invitedProfile = await profile.json();
  assert.equal(invitedProfile.email, invitedEmail);
  assert.ok(invitedProfile.emailVerifiedAt);
  assert.equal(invitedProfile.canChangePassword, true);
  assert.equal(invitedProfile.firstName, '');

  const names = { firstName: ' Ava ', lastName: ' Example ' };
  const wrongAccount = await api(
    '/account/profile',
    { ...names, id: user.id },
    updatedMemberCookie,
    'PATCH',
  );
  assert.equal(wrongAccount.status, 422);
  const saved = await api('/account/profile', names, updatedMemberCookie, 'PATCH');
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), {
    ...invitedProfile,
    firstName: 'Ava',
    lastName: 'Example',
  });
  const persistedProfile = await api('/account/profile', undefined, updatedMemberCookie);
  assert.equal((await persistedProfile.json()).firstName, 'Ava');
  const ownerProfile = await api('/account/profile', undefined, ownerCookie);
  assert.equal((await ownerProfile.json()).firstName, '');

  const extraDevice = await api('/auth/password/sign-in', {
    email: invitedEmail,
    password: invitationPassword,
  });
  assert.equal(extraDevice.status, 200);
  const extraCookie = extraDevice.headers.getSetCookie()[0].split(';')[0];
  const newPassword = 'updated synthetic workspace password';
  const wrongPassword = await api(
    '/account/password',
    {
      currentPassword: 'wrong synthetic password',
      newPassword,
    },
    updatedMemberCookie,
  );
  assert.equal(wrongPassword.status, 422);
  assert.equal((await api('/session', undefined, extraCookie)).status, 200);
  assert.equal(
    await databaseOf(app).auditEvents.countDocuments({
      actorUserId: invitedProfile.id,
      scope: 'account',
      action: 'account.password_changed',
    }),
    0,
  );

  const passwordChange = await api(
    '/account/password',
    {
      currentPassword: invitationPassword,
      newPassword,
    },
    updatedMemberCookie,
  );
  assert.equal(passwordChange.status, 200);
  const replacementCookie = passwordChange.headers.getSetCookie()[0].split(';')[0];
  assert.notEqual(replacementCookie, updatedMemberCookie);
  assert.equal((await api('/session', undefined, updatedMemberCookie)).status, 401);
  assert.equal((await api('/session', undefined, extraCookie)).status, 401);
  assert.equal((await api('/session', undefined, replacementCookie)).status, 200);
  assert.equal((await api('/session', undefined, ownerCookie)).status, 200);
  assert.equal(
    (await api('/auth/password/sign-in', { email: invitedEmail, password: invitationPassword }))
      .status,
    401,
  );
  assert.equal(
    (await api('/auth/password/sign-in', { email: invitedEmail, password: newPassword })).status,
    200,
  );

  const audits = await databaseOf(app)
    .auditEvents.find({
      actorUserId: invitedProfile.id,
      scope: 'account',
      action: 'account.password_changed',
    })
    .toArray();
  assert.equal(audits.length, 1);
  const [{ _id, occurredAt, purgeAt, ...details }] = audits;
  assert.ok(_id);
  assert.ok(occurredAt instanceof Date);
  assert.ok(purgeAt instanceof Date && purgeAt > occurredAt);
  assert.deepEqual(details, {
    scope: 'account',
    actorUserId: invitedProfile.id,
    action: 'account.password_changed',
    resource: { type: 'account', id: invitedProfile.id },
    requestId: passwordChange.headers.get('X-Request-ID'),
  });
});
