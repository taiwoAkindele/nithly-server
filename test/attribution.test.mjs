import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AttributionResolver } from '../dist/modules/analytics/attribution.js';
import { SubmissionService } from '../dist/modules/submissions/submissions.service.js';
import { publicOrigin, startApiFixture } from './api-fixture.mjs';

const ref = () => randomBytes(16).toString('base64url');
const visit = ({ visitor = ref(), session = ref(), start, path = '/pricing' } = {}) => ({
  v: 1,
  visitor,
  session,
  ...(start && { start }),
  events: [{ id: ref(), kind: 'page', path, t: 0 }],
});
const tokenIn = (html) => /name="_token" value="([^"]+)"/.exec(html)?.[1];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The hosted page and its form, as a browser posts it. */
const hosted = (send, target) => ({
  open: (search = '', headers = {}) =>
    send(`/f/${target.publicId}${search}`, { method: 'GET', headers }),
  post: (fields, search = '') =>
    send(`/f/${target.publicId}${search}`, {
      body: new URLSearchParams({ [target.emailKey]: 'hosted@example.test', ...fields }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: publicOrigin },
    }),
});
const latestSubmission = (db, target) =>
  db.submissions.findOne({ formId: target.formId }, { sort: { receivedAt: -1 } });

test('API submissions link to a consented visit, with first touch from the visitor’s earliest one', async (context) => {
  const { db, workspace, website } = await startApiFixture(context, {
    ANALYTICS: 'on',
    ANALYTICS_ARRIVAL_CONTEXT: 'off',
  });
  const owner = await workspace();
  const target = await website(owner);
  const other = await website(owner);
  const key = (await target.create()).body;
  const visitor = ref();
  const first = visit({ visitor, start: { landingPath: '/', referrer: 'www.google.com' } });
  await target.track(first);
  await pause(5);
  const second = visit({
    visitor,
    start: { landingPath: '/offer', utm: { source: 'WhatsApp', campaign: 'December_Promo' } },
  });
  await target.track(second);
  const foreign = visit();
  await other.track(foreign);

  const body = (attribution) => ({
    answers: { [target.emailKey]: 'api@example.test' },
    ...(attribution !== undefined && { attribution }),
  });
  const idempotency = randomUUID();
  const linked = await target.submit(key.secret, {
    key: idempotency,
    body: body({ session: second.session }),
  });
  assert.equal(linked.status, 201);
  assert.equal(linked.headers['nithly-attribution'], undefined);
  const conversion = await db.conversions.findOne({ submissionId: linked.body.id });
  assert.deepEqual(conversion.attribution.converting, {
    channel: 'campaign',
    utm: { source: 'whatsapp', campaign: 'december_promo' },
    landingPath: '/offer',
    provenance: 'reported',
    basis: 'session',
  });
  assert.equal(conversion.attribution.first.channel, 'search');
  assert.equal(conversion.attribution.first.referrerHost, 'google.com');
  const submission = await db.submissions.findOne({ _id: linked.body.id });
  assert.deepEqual(submission.attribution, conversion.attribution);
  const stored = JSON.stringify([conversion, submission]);
  for (const value of [visitor, first.session, second.session]) {
    assert.ok(!stored.includes(value), 'no visitor or session reference is kept');
  }

  // A retry with other attribution is the same submission, with its first snapshot.
  const replay = await target.submit(key.secret, {
    key: idempotency,
    body: body({ session: first.session }),
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(
    (await db.conversions.findOne({ submissionId: linked.body.id })).attribution,
    conversion.attribution,
  );

  const none = { first: null, converting: null };
  const cases = [
    [{ session: foreign.session }, 'another website’s visit'],
    [{ session: ref() }, 'a visit that does not exist'],
    [{ context: { utm: { source: 'newsletter' } } }, 'arrival context while it is off'],
    [undefined, 'no attribution'],
  ];
  for (const [attribution, label] of cases) {
    const response = await target.submit(key.secret, { body: body(attribution) });
    assert.equal(response.status, 201, label);
    const record = await db.conversions.findOne({ submissionId: response.body.id });
    assert.deepEqual(record.attribution, none, label);
  }
  for (const attribution of [{ session: 5 }, 'text', { session: ref(), extra: true }]) {
    const response = await target.submit(key.secret, { body: body(attribution) });
    assert.equal(response.status, 201);
    assert.equal(response.headers['nithly-attribution'], 'ignored');
    assert.deepEqual(
      (await db.conversions.findOne({ submissionId: response.body.id })).attribution,
      none,
    );
  }

  // A visit idle for more than a day can't be linked.
  await db.analyticsSessions.updateOne(
    { sessionId: second.session },
    { $set: { lastSeenAt: new Date(Date.now() - 25 * 3_600_000) } },
  );
  const stale = await target.submit(key.secret, { body: body({ session: second.session }) });
  assert.deepEqual(
    (await db.conversions.findOne({ submissionId: stale.body.id })).attribution,
    none,
  );
});

test('with arrival context on, API, hosted and embedded submissions record how they arrived', async (context) => {
  const { app, db, send, workspace, website } = await startApiFixture(context, {
    ANALYTICS: 'on',
    ANALYTICS_ARRIVAL_CONTEXT: 'on',
  });
  const target = await website(await workspace(), { consent: false });
  const page = hosted(send, target);
  const key = (await target.create()).body;

  const api = await target.submit(key.secret, {
    body: {
      answers: { [target.emailKey]: 'api@example.test' },
      attribution: {
        context: {
          utm: { source: 'Newsletter', medium: 'email', campaign: 'jan' },
          landingPath: '/offer/ada@example.test?x=1',
          referrer: 'mail.example.test',
        },
      },
    },
  });
  const apiTouch = (await db.conversions.findOne({ submissionId: api.body.id })).attribution;
  assert.deepEqual(apiTouch.converting, {
    channel: 'email',
    utm: { source: 'newsletter', medium: 'email', campaign: 'jan' },
    landingPath: '/offer/:id',
    referrerHost: 'mail.example.test',
    provenance: 'reported',
    basis: 'context',
  });
  assert.deepEqual(apiTouch.first, apiTouch.converting);

  // A page with no tags and no outside referrer says nothing about the source: none, not direct.
  const sourceless = await target.submit(key.secret, {
    body: {
      answers: { [target.emailKey]: 'api@example.test' },
      attribution: { context: { landingPath: '/contact', referrer: target.hostname } },
    },
  });
  assert.equal(sourceless.status, 201);
  assert.deepEqual(
    (await db.conversions.findOne({ submissionId: sourceless.body.id })).attribution,
    { first: null, converting: null },
  );

  // Hosted: the page's own tags and referrer, sealed in its token.
  const opened = await page.open('?utm_source=WhatsApp&utm_campaign=december_promo&email=x', {
    Referer: 'https://l.instagram.com/',
  });
  assert.equal(opened.status, 200);
  const sealed = await page.post({ _token: tokenIn(opened.body) });
  assert.equal(sealed.status, 200);
  const hostedTouch = (await latestSubmission(db, target)).attribution.converting;
  assert.deepEqual(hostedTouch, {
    channel: 'campaign',
    utm: { source: 'whatsapp', campaign: 'december_promo' },
    referrerHost: 'l.instagram.com',
    provenance: 'observed',
    basis: 'context',
  });
  // The longest names, in a script whose letters take the most room, never cost the response.
  const long = '𞤢'.repeat(100);
  const tags = ['source', 'medium', 'campaign', 'content', 'term'];
  const heavy = await page.open(
    `?${new URLSearchParams(tags.map((name) => [`utm_${name}`, long])).toString()}`,
    { Referer: `https://${'a'.repeat(60)}.${'b'.repeat(60)}.example.test/` },
  );
  assert.equal((await page.post({ _token: tokenIn(heavy.body) })).status, 200);
  assert.equal((await latestSubmission(db, target)).attribution.converting.utm.campaign, long);

  // A changed token is refused, so the sealed context can't be edited.
  const token = tokenIn((await page.open('?utm_source=a')).body);
  const forged = `${token.slice(0, 10)}${token[10] === 'A' ? 'B' : 'A'}${token.slice(11)}`;
  assert.notEqual((await page.post({ _token: forged })).status, 200);

  // Hosted, from the business's site with a consented visit: the visit wins.
  const tracked = visit({ start: { landingPath: '/', referrer: 'www.bing.com' } });
  await target.track(tracked);
  await page.post({ _token: tokenIn((await page.open()).body), _session: tracked.session });
  const linked = (await latestSubmission(db, target)).attribution.converting;
  assert.equal(linked.basis, 'session');
  assert.equal(linked.channel, 'search');
  assert.equal(linked.provenance, 'observed');

  // Embedded: the embed script's context from the business's page.
  const embedded = await page.open('?embed=1');
  await page.post(
    {
      _token: tokenIn(embedded.body),
      _channel: 'embed',
      _context: JSON.stringify({
        utm: { source: 'facebook', medium: 'paid' },
        landingPath: '/contact',
      }),
    },
    '?embed=1',
  );
  const embedTouch = (await latestSubmission(db, target)).attribution.converting;
  assert.equal(embedTouch.channel, 'paid');
  assert.equal(embedTouch.landingPath, '/contact');
  assert.equal(embedTouch.provenance, 'reported');

  // Spam on arrival keeps its snapshot; marked not spam, its conversion gets it.
  await page.post({
    _token: tokenIn((await page.open('?utm_source=sms')).body),
    _contact_preference: 'x',
  });
  const spam = await latestSubmission(db, target);
  assert.equal(spam.status, 'spam');
  assert.equal(await db.conversions.countDocuments({ submissionId: spam._id }), 0);
  await app.get(SubmissionService).review({
    orgId: target.orgId,
    userId: target.ownerId,
    formId: target.formId,
    submissionId: spam._id,
    status: 'accepted',
    requestId: randomUUID(),
  });
  const restored = await db.conversions.findOne({ submissionId: spam._id });
  assert.deepEqual(restored.attribution, spam.attribution);

  // Deleting the response keeps its conversion's snapshot, with nothing personal in it.
  const deleted = await target.dashboard(
    `/api/v1/organizations/${target.orgId}/forms/${target.formId}/submissions/${spam._id}`,
    { method: 'DELETE' },
  );
  assert.equal(deleted.status, 200);
  assert.deepEqual(
    (await db.conversions.findOne({ submissionId: spam._id })).attribution,
    spam.attribution,
  );
});

test('a failing or slow attribution lookup never fails or delays a submission for long', async (context) => {
  const { app, db, workspace, website } = await startApiFixture(context, { ANALYTICS: 'on' });
  const target = await website(await workspace());
  const key = (await target.create()).body;
  const resolver = app.get(AttributionResolver);
  const original = resolver.find;
  context.after(() => {
    resolver.find = original;
  });
  for (const failing of [() => Promise.reject(new Error('down')), () => new Promise(() => {})]) {
    resolver.find = failing;
    const started = Date.now();
    const response = await target.submit(key.secret, {
      body: { answers: { [target.emailKey]: 'api@example.test' }, attribution: { session: ref() } },
    });
    assert.equal(response.status, 201);
    assert.ok(Date.now() - started < 5_000);
    const conversion = await db.conversions.findOne({ submissionId: response.body.id });
    assert.equal(conversion.status, 'counted');
    assert.deepEqual(conversion.attribution, { first: null, converting: null });
  }
});

test('traffic and attribution reports count production only, by model, with unattributed reasons', async (context) => {
  const { db, workspace, website } = await startApiFixture(context, { ANALYTICS: 'on' });
  const owner = await workspace();
  const target = await website(owner);
  const key = (await target.create()).body;
  const visitor = ref();
  const search = visit({
    visitor,
    start: { landingPath: '/', referrer: 'google.com', device: 'mobile' },
  });
  await target.track(search);
  await pause(5);
  const campaign = visit({
    visitor,
    start: {
      landingPath: '/offer',
      utm: { source: 'whatsapp', campaign: 'promo' },
      device: 'mobile',
    },
  });
  await target.track(campaign);
  await target.track(visit({ start: { landingPath: '/', device: 'desktop' } }));

  const answer = { [target.emailKey]: 'api@example.test' };
  await target.submit(key.secret, {
    body: { answers: answer, attribution: { session: campaign.session } },
  });
  await target.submit(key.secret, { body: { answers: answer } });
  await db.conversions.insertOne({
    _id: randomUUID(),
    orgId: target.orgId,
    websiteId: target.websiteId,
    formId: target.formId,
    submissionId: randomUUID(),
    type: 'form_submission',
    status: 'counted',
    occurredAt: new Date(),
    updatedAt: new Date(),
  });

  const base = `/api/v1/organizations/${target.orgId}/reports`;
  const traffic = await target.dashboard(`${base}/traffic?days=7`, { cookie: target.member });
  assert.equal(traffic.status, 200);
  assert.equal(traffic.body.visitors, 2);
  assert.equal(traffic.body.sessions, 3);
  assert.equal(traffic.body.pageViews, 3);
  assert.equal(traffic.body.series.length, 7);
  assert.equal(traffic.body.series.at(-1).sessions, 3);
  assert.deepEqual(
    Object.fromEntries(traffic.body.channels.map(({ channel, count }) => [channel, count])),
    { campaign: 1, direct: 1, search: 1 },
  );
  assert.deepEqual(traffic.body.devices, [
    { device: 'mobile', count: 2 },
    { device: 'desktop', count: 1 },
  ]);
  assert.deepEqual(traffic.body.campaigns, [{ campaign: 'promo', count: 1 }]);
  assert.deepEqual(traffic.body.sources.map(({ source }) => source).sort(), [
    'google.com',
    'whatsapp',
  ]);

  const converting = await target.dashboard(`${base}/attribution?days=7`);
  assert.equal(converting.status, 200);
  assert.equal(converting.body.model, 'converting');
  assert.equal(converting.body.total, 3);
  assert.deepEqual(converting.body.unattributed, { noSource: 1, notRecorded: 1 });
  assert.deepEqual(converting.body.channels, [{ channel: 'campaign', count: 1 }]);
  assert.deepEqual(converting.body.campaigns, [{ campaign: 'promo', count: 1 }]);
  assert.deepEqual(converting.body.landingPages, [{ path: '/offer', count: 1 }]);
  assert.equal(converting.body.trackedConversions, 1);
  const firstTouch = await target.dashboard(`${base}/attribution?days=7&model=first`);
  assert.deepEqual(firstTouch.body.channels, [{ channel: 'search', count: 1 }]);
  assert.deepEqual(firstTouch.body.sources, [{ source: 'google.com', count: 1 }]);

  assert.equal((await target.dashboard(`${base}/attribution?model=last`)).status, 422);
  assert.equal(
    (await target.dashboard(`${base}/traffic?days=7`, { cookie: target.outsider })).status,
    404,
  );
  const foreignSite = (await website(await workspace())).websiteId;
  assert.equal((await target.dashboard(`${base}/traffic?websiteId=${foreignSite}`)).status, 404);
});
