import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { Logger } from '../dist/platform/logging/logger.js';
import { clientAddress } from './client-address.mjs';
import { databaseOf } from './database.mjs';
import { asSent } from './visits.mjs';
import { workspaceFixture } from './workspace-fixture.mjs';

const dashboardHost = '127.0.0.1:5173';
const publicHost = 'forms.nithly.localhost:3001';
export const appOrigin = `http://${dashboardHost}`;
export const publicOrigin = `http://${publicHost}`;

/** A browser's user agent: requests without one count as automated. */
export const browser = 'Mozilla/5.0 (Synthetic Test Browser)';

export const startApiFixture = async (context, environment = {}) => {
  assert.ok(process.env.MONGODB_URI, 'A disposable MongoDB replica set is required.');
  const logs = [];
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: appOrigin,
      PUBLIC_ORIGIN: publicOrigin,
      FORMS_SECRET: randomBytes(32).toString('hex'),
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      TRUST_PROXY: 'loopback',
      JOB_RUNNER: 'off',
      VISIT_ANALYTICS: 'on',
      ...environment,
    }),
    { logger: new Logger('debug', (line) => logs.push(line)) },
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const { port } = new URL(await app.getUrl());
  const db = databaseOf(app);
  const client = clientAddress();

  const send = (path, { method = 'POST', host = publicHost, body = {}, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const payload =
        method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
      const outgoing = request(
        {
          host: '127.0.0.1',
          port,
          path,
          method,
          headers: {
            Host: host,
            'Content-Type': 'application/json',
            'X-Forwarded-For': client,
            ...(payload !== undefined && { 'Content-Length': Buffer.byteLength(payload) }),
            ...headers,
          },
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString();
            resolve({
              status: response.statusCode,
              headers: response.headers,
              body: text.startsWith('{') ? JSON.parse(text) : text,
            });
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(payload);
    });

  const session = async (userId) => {
    const token = randomBytes(32).toString('base64url');
    await db.users.insertOne({
      _id: userId,
      issuer: 'synthetic',
      subject: userId,
      email: `${userId}@example.test`,
      firstName: 'Synthetic',
    });
    await db.sessions.insertOne({
      _id: tokenHash(token),
      userId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return `nithly_session=${token}`;
  };

  const workspace = async () => {
    const orgId = randomUUID();
    const ownerId = randomUUID();
    const memberId = randomUUID();
    const [owner, member, outsider] = await Promise.all([
      session(ownerId),
      session(memberId),
      session(randomUUID()),
    ]);
    const now = new Date();
    await workspaceFixture(db, { orgId, ownerId, now });
    await db.memberships.insertMany([
      { _id: randomUUID(), orgId, userId: ownerId, role: 'owner', joinedAt: now },
      { _id: randomUUID(), orgId, userId: memberId, role: 'member', joinedAt: now },
    ]);
    return { orgId, ownerId, owner, member, outsider };
  };

  const website = async (workspace, { verified = true, consent = true } = {}) => {
    const { orgId, ownerId, owner } = workspace;
    const now = new Date();
    const websiteId = randomUUID();
    const formId = randomUUID();
    const publicId = randomBytes(16).toString('base64url');
    const versionId = randomUUID();
    const emailKey = `fld_${randomBytes(12).toString('base64url')}`;
    const definition = {
      title: 'Contact',
      successMessage: 'Thanks.',
      emailFieldId: emailKey,
      fields: [{ id: emailKey, type: 'email', label: 'Email', required: true }],
      privacy: {
        policyUrl: null,
        retentionDays: null,
        marketingConsent: consent ? { purpose: 'News', wording: 'Send me synthetic news.' } : null,
      },
    };
    await db.websites.insertOne({
      _id: websiteId,
      orgId,
      name: 'Synthetic website',
      status: 'active',
      createdAt: now,
      updatedAt: now,
      createdBy: ownerId,
      revision: 1,
      operationId: randomUUID(),
      requestDigest: 'synthetic',
    });
    await db.websiteDomains.insertOne({
      _id: randomUUID(),
      orgId,
      websiteId,
      hostname: `${websiteId}.example.test`,
      primary: true,
      status: verified ? 'verified' : 'unverified',
      createdAt: now,
      ...(verified && { verifiedAt: now }),
    });
    await db.forms.insertOne({
      _id: formId,
      orgId,
      websiteId,
      publicId,
      name: 'Contact',
      status: 'live',
      draftRevision: 1,
      operationId: randomUUID(),
      requestDigest: 'synthetic',
      revision: 1,
      currentVersionId: versionId,
      currentVersion: 1,
      draft: definition,
      createdBy: ownerId,
      createdAt: now,
      updatedAt: now,
      notifyUserIds: [ownerId],
    });
    await db.formVersions.insertOne({
      _id: versionId,
      orgId,
      websiteId,
      formId,
      version: 1,
      definition,
      publishedBy: ownerId,
      publishedAt: now,
    });
    const tracking = { production: randomUUID(), development: randomUUID() };
    await db.websiteEnvironments.insertMany(
      Object.entries(tracking).map(([name, trackingId]) => ({
        _id: trackingId,
        orgId,
        websiteId,
        environment: name,
        createdAt: now,
      })),
    );
    const hostname = `${websiteId}.example.test`;
    const websitePath = `/api/v1/organizations/${orgId}/websites/${websiteId}`;
    const endpoint = `/api/v1/public/integrations/forms/${publicId}/submissions`;
    const dashboard = (path, { method = 'GET', body, cookie = owner } = {}) =>
      send(path, {
        method,
        body,
        host: dashboardHost,
        headers: { Origin: appOrigin, Cookie: cookie },
      });
    const create = (environment, name = 'Synthetic integration') =>
      dashboard(`${websitePath}/api-keys`, { method: 'POST', body: { environment, name } });
    const submit = (
      secret,
      {
        headers = {},
        key = randomUUID(),
        body = { answers: { [emailKey]: 'api@example.test' } },
      } = {},
    ) =>
      send(endpoint, {
        body,
        headers: {
          ...(secret && { Authorization: `Bearer ${secret}` }),
          ...(key && { 'Idempotency-Key': key }),
          ...headers,
        },
      });
    /** What the tracking script sends: plain text, from the website's page. */
    const trackOne = (
      batch,
      {
        environment = 'production',
        origin = `https://${hostname}`,
        kind = 'events',
        agent = browser,
      } = {},
    ) =>
      send(`/api/v1/public/analytics/${tracking[environment]}/${kind}`, {
        body: typeof batch === 'string' ? batch : JSON.stringify(batch),
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          ...(origin && { Origin: origin }),
          ...(agent && { 'User-Agent': agent }),
        },
      });
    const track = async (batch, options) => {
      let answer;
      for (const one of asSent(batch)) {
        answer = await trackOne(one, options);
      }
      return answer;
    };
    return {
      ...workspace,
      websiteId,
      publicId,
      tracking,
      hostname,
      track,
      trackOne,
      websitePath,
      endpoint,
      definition,
      formId,
      versionId,
      emailKey,
      dashboard,
      create,
      submit,
    };
  };
  return { app, client, db, logs, send, workspace, website };
};
