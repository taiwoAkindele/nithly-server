import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { CONFIG } from '../dist/config/config.js';
import { AttributionResolver } from '../dist/modules/analytics/attribution.js';
import { SubmissionService } from '../dist/modules/submissions/submissions.service.js';
import { publicOrigin, startApiFixture } from './api-fixture.mjs';
import { digest, formReference, message as visit, ref } from './visits.mjs';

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
  const { db, workspace, website } = await startApiFixture(context);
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
  const reference = formReference(second.session);
  const linked = await target.submit(key.secret, {
    key: idempotency,
    body: body({ session: reference }),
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
    assert.ok(!stored.includes(digest(value)), 'nor its digest');
  }
  assert.ok(!stored.includes(reference));

  // A retry with other attribution is the same submission, with its first snapshot.
  const replay = await target.submit(key.secret, {
    key: idempotency,
    body: body({ session: formReference(first.session) }),
  });
  assert.equal(replay.status, 200);
  assert.deepEqual(
    (await db.conversions.findOne({ submissionId: linked.body.id })).attribution,
    conversion.attribution,
  );

  const none = { first: null, converting: null };
  const cases = [
    [{ session: formReference(foreign.session) }, 'another website’s visit'],
    [{ session: second.session }, 'the visit’s own reference, as earlier scripts gave it'],
    [{ session: ref() }, 'a visit that does not exist'],
    [{ context: { utm: { source: 'newsletter' } } }, 'how they arrived, without a visit'],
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
    { sessionId: digest(second.session) },
    { $set: { lastSeenAt: new Date(Date.now() - 25 * 3_600_000) } },
  );
  const stale = await target.submit(key.secret, {
    body: body({ session: formReference(second.session) }),
  });
  assert.deepEqual(
    (await db.conversions.findOne({ submissionId: stale.body.id })).attribution,
    none,
  );
});

test('without a consented visit nothing about how someone arrived is kept, whoever sends it', async (context) => {
  // Also with the setting that used to allow it.
  const { app, db, send, workspace, website } = await startApiFixture(context, {
    ANALYTICS_ARRIVAL_CONTEXT: 'on',
  });
  const target = await website(await workspace(), { consent: false });
  const page = hosted(send, target);
  const key = (await target.create()).body;
  const none = { first: null, converting: null };
  const arrival = {
    utm: { source: 'canary-source', medium: 'email', campaign: 'canary-campaign' },
    landingPath: '/canary-path',
    referrer: 'canary.example.test',
  };
  const answers = { [target.emailKey]: 'api@example.test' };

  // The API takes it, says that it was ignored, and stores the response.
  const api = await target.submit(key.secret, {
    body: { answers, attribution: { context: arrival } },
  });
  assert.equal(api.status, 201);
  assert.equal(api.headers['nithly-attribution'], 'ignored');
  assert.deepEqual((await db.conversions.findOne({ submissionId: api.body.id })).attribution, none);

  // A hosted page seals nothing in its token, and asks for nothing.
  const opened = await page.open('?utm_source=canary-source&utm_campaign=canary-campaign', {
    Referer: 'https://canary.example.test/',
  });
  const token = tokenIn(opened.body);
  assert.ok(!Buffer.from(token.split('.')[0], 'base64url').toString().includes('canary'));
  assert.ok(!opened.body.includes('data-context'));
  assert.equal((await page.post({ _token: token })).status, 200);
  assert.deepEqual((await latestSubmission(db, target)).attribution, none);

  // The embed script sends nothing about the page around the form, and a page that is still open
  // with the former one is ignored.
  const script = await send('/assets/forms/embed.js', { method: 'GET' });
  for (const word of ['referrer', 'utm', 'location', 'context', 'cookie']) {
    assert.ok(!String(script.body).includes(word), word);
  }
  const embedded = await page.open('?embed=1');
  const posted = await page.post(
    {
      _token: tokenIn(embedded.body),
      _channel: 'embed',
      _context: JSON.stringify(arrival),
    },
    '?embed=1',
  );
  assert.equal(posted.status, 200);
  assert.deepEqual((await latestSubmission(db, target)).attribution, none);

  // So is a token that an earlier server sealed it in: the response is taken in all the same.
  const claims = JSON.parse(
    Buffer.from(tokenIn((await page.open()).body).split('.')[0], 'base64url').toString(),
  );
  const payload = Buffer.from(JSON.stringify({ ...claims, c: arrival })).toString('base64url');
  const mac = createHmac('sha256', Buffer.from(app.get(CONFIG).surfaces.formsSecret, 'hex'))
    .update(`attempt.v1.${payload}`)
    .digest('base64url');
  assert.equal((await page.post({ _token: `${payload}.${mac}` })).status, 200);
  assert.deepEqual((await latestSubmission(db, target)).attribution, none);
  for (const name of ['submissions', 'conversions', 'submission_events', 'jobs']) {
    const stored = JSON.stringify(
      await db.collection(name).find({ orgId: target.orgId }).toArray(),
    );
    assert.ok(!stored.includes('canary'), name);
  }

  // A changed token is refused.
  const forged = `${token.slice(0, 10)}${token[10] === 'A' ? 'B' : 'A'}${token.slice(11)}`;
  assert.notEqual((await page.post({ _token: forged })).status, 200);

  // Sent in a consented visit, the visit says where it came from.
  const tracked = visit({ start: { landingPath: '/', referrer: 'www.bing.com' } });
  await target.track(tracked);
  const embed = async (fields = {}) =>
    page.post(
      {
        _token: tokenIn((await page.open('?embed=1')).body),
        _channel: 'embed',
        _session: formReference(tracked.session),
        ...fields,
      },
      '?embed=1',
    );
  await embed();
  const linked = (await latestSubmission(db, target)).attribution.converting;
  assert.deepEqual(
    [linked.basis, linked.channel, linked.provenance],
    ['session', 'search', 'observed'],
  );

  // Spam on arrival keeps its snapshot; marked not spam, its conversion gets it.
  await embed({ _contact_preference: 'x' });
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
  const { app, db, workspace, website } = await startApiFixture(context);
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
  const { db, workspace, website } = await startApiFixture(context);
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
    body: { answers: answer, attribution: { session: formReference(campaign.session) } },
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
