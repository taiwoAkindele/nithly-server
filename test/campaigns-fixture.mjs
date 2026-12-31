import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { contactSyncJob } from '../dist/modules/contacts/contact-sync.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { systemScope } from '../dist/platform/access/scopes.js';
import { appOrigin, startApiFixture } from './api-fixture.mjs';

export const day = 86_400_000;
export const ref = () => randomBytes(16).toString('base64url');
export const date = (offset = 0) => new Date(Date.now() + offset * day).toISOString().slice(0, 10);

/** A workspace with one website and form, and what campaigns tests do with them. */
export const startCampaigns = async (context, environment = {}) => {
  const fixture = await startApiFixture(context, { ANALYTICS: 'on', ...environment });
  const { app, db, send } = fixture;
  const workspace = await fixture.workspace();
  const { orgId } = workspace;
  // Whole days are UTC days here, so tests can name them.
  await db.organizations.updateOne({ _id: orgId }, { $set: { reportingTimeZone: 'UTC' } });
  const site = await fixture.website(workspace);
  const secret = (await site.create('production')).body.secret;

  const call = async (method, path, body, cookie = workspace.owner, reads = 2) => {
    const response = await send(`/api/v1/organizations/${orgId}${path}`, {
      method,
      body,
      host: new URL(appOrigin).host,
      headers: { Origin: appOrigin, Cookie: cookie, Accept: `application/json;v=${reads}` },
    });
    const text = response.body;
    return {
      ...response,
      body: typeof text === 'string' && text.startsWith('[') ? JSON.parse(text) : text,
    };
  };
  const ok = async (method, path, body, cookie) => {
    const response = await call(method, path, body, cookie);
    assert.ok(response.status < 300, `${method} ${path}: ${JSON.stringify(response.body)}`);
    return response.body;
  };
  const refused = async (status, code, method, path, body, cookie) => {
    const response = await call(method, path, body, cookie);
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.code, code);
    return response.body;
  };
  const campaign = async (input = {}, cookie) =>
    (
      await ok(
        'POST',
        '/campaigns',
        { name: 'December Sale', operationId: randomUUID(), ...input },
        cookie,
      )
    ).id;
  const link = (campaignId, input = {}, cookie) =>
    ok('POST', '/campaign-links', linkInput(campaignId, input), cookie);
  const linkInput = (campaignId, { tags, ...input } = {}) => ({
    campaignId,
    name: 'WhatsApp status',
    destination: { type: 'form', formId: site.formId },
    channel: 'whatsapp',
    paid: false,
    tags: { source: 'whatsapp', medium: 'social', ...tags },
    operationId: randomUUID(),
    ...input,
  });
  /** A consented visit, as the tracking script reports it. Returns its reference. */
  const visit = async (utm, { visitor = ref(), landingPath = '/', where = 'production' } = {}) => {
    const session = ref();
    const tracked = await site.track(
      {
        v: 1,
        visitor,
        session,
        start: { landingPath, ...(utm && { utm }) },
        events: [{ id: ref(), kind: 'page', path: landingPath, t: 0 }],
      },
      { environment: where },
    );
    assert.ok(tracked.status < 300, JSON.stringify(tracked.body));
    return session;
  };
  /** A response sent through the API, in a visit or without one. Returns its ID. */
  const respond = async (email, session, key = randomUUID(), confirmationEmail = true) => {
    const response = await site.submit(secret, {
      key,
      body: {
        answers: { [site.emailKey]: email },
        ...(session && { attribution: { session } }),
        confirmationEmail,
      },
    });
    assert.ok(response.status < 300, JSON.stringify(response.body));
    return response.body.submissionId ?? response.body.id;
  };
  const runner = app.get(JobRunner);
  /** Runs this workspace's waiting jobs of these types until none is left. */
  const settle = async (types = [contactSyncJob]) => {
    for (let round = 0; round < 200; round += 1) {
      const pending = await db.jobs
        .find({ orgId, type: { $in: types }, status: 'pending' })
        .toArray();
      if (pending.length === 0) {
        return;
      }
      await runner.runOnce({ keys: pending.map(({ key }) => key) });
    }
    const left = await db.jobs.find({ orgId, type: { $in: types }, status: 'pending' }).toArray();
    throw new Error(
      `Still waiting: ${left.map(({ type, lastReason, lastError }) => [type, lastReason, lastError].join(' ')).join('; ')}`,
    );
  };
  /** Runs what is due of these types once, whatever comes of it. */
  const runOnce = async (types) => {
    const pending = await db.jobs
      .find({ orgId, type: { $in: types }, status: 'pending' })
      .toArray();
    return runner.runOnce({ keys: pending.map(({ key }) => key) });
  };
  const performance = (campaignId, query = 'days=30', cookie) =>
    ok('GET', `/campaigns/${campaignId}/performance?${query}`, undefined, cookie);
  const setMember = (fields) =>
    db.memberships.updateOne({ orgId, role: 'member' }, { $set: fields });
  const conversionOf = (submissionId) => db.conversions.findOne({ submissionId });
  return {
    ...fixture,
    ...workspace,
    site,
    scope: systemScope(orgId, 'job'),
    call,
    ok,
    refused,
    campaign,
    link,
    linkInput,
    visit,
    respond,
    settle,
    runOnce,
    performance,
    setMember,
    conversionOf,
  };
};
