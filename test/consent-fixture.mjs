import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { issueAttempt } from '../dist/modules/submissions/attempt-token.js';
import { publicOrigin } from './api-fixture.mjs';
import { startCampaigns } from './campaigns-fixture.mjs';
import { digest } from './visits.mjs';

/** What tests about visits, consent and where responses come from share. Synthetic data only. */
export const none = { first: null, converting: null };
export const promo = { source: 'whatsapp', campaign: 'promo' };
export const minute = 60_000;
const formsSecret = randomBytes(32).toString('hex');
/** The page's own token, as if somebody had taken a minute over the form. */
const tokenIn = (html) => {
  const [claims] = /name="_token" value="([^"]+)"/.exec(html)[1].split('.');
  const { f, v } = JSON.parse(Buffer.from(claims, 'base64url').toString());
  return issueAttempt(formsSecret, f, v, new Date(Date.now() - minute));
};

export const extend = (kit) => {
  const { db, orgId, site, send, secret } = kit;
  const own = `https://${site.hostname}`;
  const withdraw = (sessions, options) =>
    site.track({ v: 2, sessions: [sessions].flat() }, { kind: 'withdraw', ...options });
  const forget = (keys, options) =>
    site.track({ v: 2, keys: [keys].flat() }, { kind: 'forget', ...options });
  const visitOf = (session) => db.analyticsSessions.findOne({ orgId, sessionId: digest(session) });
  const viewsOf = (session) => db.analyticsPageViews.countDocuments({ sessionId: digest(session) });
  /** Sends a response through the API with whatever reference, and says where it came from. */
  const api = async (session, key = randomUUID()) => {
    const response = await site.submit(secret, {
      key,
      body: { answers: { [site.emailKey]: 'api@example.test' }, attribution: { session } },
    });
    assert.ok([200, 201].includes(response.status), JSON.stringify(response.body));
    return sourceOf(response.body.id);
  };
  const sourceOf = async (submissionId) => {
    const [submission, conversion] = await Promise.all([
      db.submissions.findOne({ _id: submissionId }),
      db.conversions.findOne({ submissionId }),
    ]);
    assert.deepEqual(conversion.attribution, submission.attribution);
    const link = await db.visitOutcomes.findOne({ _id: submissionId });
    assert.equal(link !== null, submission.attribution.converting !== null, 'a link, or no source');
    return submission.attribution;
  };
  /** Sends a form page's own post, or its JSON, and says where the response came from. */
  const page = async (session, { embedded = false, json = false } = {}) => {
    const query = embedded ? '?embed=1' : '';
    const path = `/f/${site.publicId}${query}`;
    const token = tokenIn((await send(path, { method: 'GET' })).body);
    const email = `${randomUUID()}@example.test`;
    const channel = embedded ? 'embed' : 'hosted';
    const response = json
      ? await send(`/api/v1/public/forms/${site.publicId}/submissions`, {
          body: { token, channel, session, answers: { [site.emailKey]: email } },
          headers: { Origin: publicOrigin },
        })
      : await send(path, {
          body: new URLSearchParams({
            [site.emailKey]: email,
            _token: token,
            _channel: channel,
            _session: session,
          }).toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: publicOrigin },
        });
    assert.ok([200, 201].includes(response.status), JSON.stringify(response.body));
    return sourceOf((await db.submissions.findOne({ orgId, email }))._id);
  };
  return { ...kit, own, withdraw, forget, visitOf, viewsOf, api, page };
};
export const start = async (context, environment) =>
  extend(await startCampaigns(context, { FORMS_SECRET: formsSecret, ...environment }));
