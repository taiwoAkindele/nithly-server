import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { databaseOf } from './database.mjs';

const origin = 'http://127.0.0.1:5173';
const day = 86_400_000;

/** Synthetic versions, as Nithly would publish them. */
const terms = {
  TERMS_VERSION: 'terms-agreements-test',
  TERMS_URL: 'https://legal.example.test/terms/',
  DPA_VERSION: 'dpa-agreements-test',
  DPA_URL: 'https://legal.example.test/dpa/',
};
const privacyPolicy = {
  PRIVACY_VERSION: 'privacy-agreements-test',
  PRIVACY_URL: 'https://legal.example.test/privacy/',
};
const accountVersions = {
  termsVersion: terms.TERMS_VERSION,
  privacyVersion: privacyPolicy.PRIVACY_VERSION,
};
const workspaceVersions = { termsVersion: terms.TERMS_VERSION, dpaVersion: terms.DPA_VERSION };

const start = async (context, published) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      ...published,
      LOG_LEVEL: 'silent',
      JOB_RUNNER: 'off',
      APP_ORIGIN: origin,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      AUTH_MAIL_TRANSPORT: 'mailpit',
      // Nothing listens here: these tests never send mail.
      AUTH_MAILPIT_URL: 'http://127.0.0.1:9',
      AUTH_EMAIL_FROM: 'team@example.test',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const db = databaseOf(app);
  const call = async (path, { body, cookie } = {}) => {
    const response = await fetch(`${url}/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  /** A sign-up link as the registration email carries it, for a synthetic address. */
  const signupLink = async () => {
    const email = `agreements-${randomUUID()}@example.test`;
    const token = randomBytes(32).toString('base64url');
    await db.registrationLinks.insertOne({
      _id: tokenHash(email),
      email,
      tokenHash: tokenHash(token),
      inviteId: null,
      expiresAt: new Date(Date.now() + 600_000),
      refreshAfter: new Date(),
    });
    return { email, token };
  };
  const account = async ({ verified = true } = {}) => {
    const userId = randomUUID();
    await db.users.insertOne({
      _id: userId,
      issuer: 'https://identity.example.test',
      subject: userId,
      email: `owner-${userId}@example.test`,
      ...(verified && { emailVerifiedAt: new Date() }),
    });
    const session = randomBytes(32).toString('base64url');
    await db.sessions.insertOne({
      _id: tokenHash(session),
      userId,
      expiresAt: new Date(Date.now() + day),
    });
    return { userId, cookie: `nithly_session=${session}` };
  };
  return { db, call, signupLink, account };
};

const password = 'synthetic-only passphrase';

test('sign-up agrees to the published Terms and Privacy Policy, and records the versions', async (context) => {
  const { db, call, signupLink } = await start(context, { ...terms, ...privacyPolicy });

  const published = await call('/agreements');
  assert.equal(published.status, 200);
  assert.deepEqual(published.body, {
    account: {
      ...accountVersions,
      termsUrl: terms.TERMS_URL,
      privacyUrl: privacyPolicy.PRIVACY_URL,
    },
    workspace: { ...workspaceVersions, termsUrl: terms.TERMS_URL, dpaUrl: terms.DPA_URL },
  });

  const { email, token } = await signupLink();
  const confirm = (agreements) =>
    call('/auth/password/registration/confirm', {
      body: { token, password, ...(agreements && { agreements }) },
    });

  // Without the agreement, or with half of it, nothing is created.
  assert.equal((await confirm()).status, 422);
  assert.equal((await confirm({ termsVersion: accountVersions.termsVersion })).status, 422);

  // Versions other than the published ones: the page was out of date. The link stays usable.
  const stale = await confirm({ ...accountVersions, privacyVersion: 'privacy-older' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'stale_agreements');
  assert.equal(await db.registrationLinks.countDocuments({ email }), 1);
  assert.equal(await db.users.countDocuments({ email }), 0);

  const before = new Date();
  const created = await confirm(accountVersions);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const user = await db.users.findOne({ email });
  assert.ok(user.emailVerifiedAt >= before);
  assert.equal(user.agreements.termsVersion, accountVersions.termsVersion);
  assert.equal(user.agreements.privacyVersion, accountVersions.privacyVersion);
  assert.ok(user.agreements.acceptedAt >= before);

  const events = await db.auditEvents.find({ actorUserId: user._id }).toArray();
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'account.agreements_accepted');
  assert.deepEqual(events[0].resource, { type: 'account', id: user._id });
  assert.deepEqual(events[0].details, accountVersions);
  assert.equal(JSON.stringify(events[0]).includes(email), false, 'no email in the audit event');

  const session = randomBytes(32).toString('base64url');
  await db.sessions.insertOne({
    _id: tokenHash(session),
    userId: user._id,
    passwordVersion: user.password.version,
    expiresAt: new Date(Date.now() + day),
  });
  const workspace = await call('/organizations', {
    cookie: `nithly_session=${session}`,
    body: { name: 'New signup', operationId: randomUUID(), agreements: workspaceVersions },
  });
  assert.equal(workspace.status, 201);
  assert.equal(
    (await db.privacySettings.findOne({ orgId: workspace.body.id })).agreementsAccepted.by,
    user._id,
  );
});

test('no account is created before the Terms and Privacy Policy are both published', async (context) => {
  const { db, call, signupLink } = await start(context, terms);

  assert.deepEqual((await call('/agreements')).body, {
    account: null,
    workspace: { ...workspaceVersions, termsUrl: terms.TERMS_URL, dpaUrl: terms.DPA_URL },
  });

  const email = `unpublished-${randomUUID()}@example.test`;
  const request = await call('/auth/password/registration', { body: { email } });
  assert.equal(request.status, 503);
  assert.equal(request.body.code, 'unavailable');
  assert.equal(await db.registrationLinks.countDocuments({ email }), 0);

  // A link issued before: still refused, and nothing is stored.
  const link = await signupLink();
  const confirmed = await call('/auth/password/registration/confirm', {
    body: { token: link.token, password, agreements: accountVersions },
  });
  assert.equal(confirmed.status, 503);
  assert.equal(await db.users.countDocuments({ email: link.email }), 0);
});

test('nothing published: the endpoint says so', async (context) => {
  const { call } = await start(context, {});
  assert.deepEqual((await call('/agreements')).body, { account: null, workspace: null });
});

test('PRIVACY_VERSION and PRIVACY_URL are set together, over HTTPS', () => {
  const base = {
    APP_ORIGIN: origin,
    MONGODB_URI: 'mongodb://127.0.0.1:27017',
    MONGODB_DATABASE: 'nithly_marketing_test',
  };
  assert.throws(
    () => readConfig({ ...base, PRIVACY_VERSION: '1' }),
    /PRIVACY_VERSION and PRIVACY_URL together/,
  );
  assert.throws(
    () => readConfig({ ...base, PRIVACY_VERSION: '1', PRIVACY_URL: 'http://legal.example.test/p' }),
    /must use HTTPS/,
  );
  // The Privacy Policy alone opens no sign-up: the Terms are needed too.
  assert.equal(readConfig({ ...base, ...privacyPolicy }).accountAgreements, null);
  assert.deepEqual(readConfig({ ...base, ...terms, ...privacyPolicy }).accountAgreements, {
    ...accountVersions,
    termsUrl: terms.TERMS_URL,
    privacyUrl: privacyPolicy.PRIVACY_URL,
  });
});

test('a new workspace accepts the agreements as it is created, or not at all', async (context) => {
  const { db, call, account } = await start(context, { ...terms, ...privacyPolicy });
  const owner = await account();
  const create = (body, cookie = owner.cookie) =>
    call('/organizations', { body: { operationId: randomUUID(), ...body }, cookie });

  // Old versions: refused, and no workspace is left behind.
  const staleKey = randomUUID();
  const stale = await call('/organizations', {
    body: {
      name: 'Stale workspace',
      operationId: staleKey,
      agreements: { ...workspaceVersions, dpaVersion: 'dpa-older' },
    },
    cookie: owner.cookie,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'stale_agreements');
  assert.equal(await db.organizations.countDocuments({ operationId: staleKey }), 0);

  // Accepting needs a verified email, as on the Privacy page.
  const unverified = await account({ verified: false });
  const refused = await create(
    { name: 'Unverified workspace', agreements: workspaceVersions },
    unverified.cookie,
  );
  assert.equal(refused.status, 422);
  assert.equal(refused.body.code, 'email_unverified');
  assert.equal(await db.organizations.countDocuments({ createdBy: unverified.userId }), 0);

  const operationId = randomUUID();
  const body = { name: 'Accepted workspace', operationId, agreements: workspaceVersions };
  const created = await call('/organizations', { body, cookie: owner.cookie });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const orgId = created.body.id;
  const settings = await db.privacySettings.findOne({ orgId });
  assert.equal(settings.agreementsAccepted.termsVersion, workspaceVersions.termsVersion);
  assert.equal(settings.agreementsAccepted.dpaVersion, workspaceVersions.dpaVersion);
  assert.equal(settings.agreementsAccepted.by, owner.userId);
  assert.equal(settings.agreementDecisions.length, 1);
  const events = await db.auditEvents.find({ orgId }).toArray();
  assert.deepEqual(events.map(({ action }) => action).sort(), [
    'privacy.agreements_accepted',
    'workspace.created',
  ]);

  // The Privacy page shows them accepted, with nothing pending.
  const privacy = await call(`/organizations/${orgId}/privacy`, { cookie: owner.cookie });
  assert.equal(privacy.status, 200);
  assert.equal(privacy.body.agreements.accepted.termsVersion, workspaceVersions.termsVersion);
  assert.equal(privacy.body.agreements.updatePending, false);

  // A retry of the same request records nothing twice.
  const replay = await call('/organizations', { body, cookie: owner.cookie });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.id, orgId);
  assert.equal((await db.privacySettings.findOne({ orgId })).agreementDecisions.length, 1);

  // Without the agreements: created as before, and accepted later on the Privacy page.
  const later = await create({ name: 'Later workspace' });
  assert.equal(later.status, 201);
  assert.equal(await db.privacySettings.countDocuments({ orgId: later.body.id }), 0);
});
