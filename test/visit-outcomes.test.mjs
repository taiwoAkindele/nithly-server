import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MongoServerError } from 'mongodb';
import { VisitCounts } from '../dist/modules/analytics/visit-counts.js';
import { SubmissionService } from '../dist/modules/submissions/submissions.service.js';
import { VisitUpkeep } from '../dist/modules/submissions/visit-upkeep.js';
import { AnalyticsReads } from '../dist/modules/analytics/analytics-reads.service.js';
import { appOrigin, publicOrigin } from './api-fixture.mjs';
import { date, day, ref, startCampaigns } from './campaigns-fixture.mjs';

const promo = { source: 'whatsapp', medium: 'social', campaign: 'promo' };
const tokenIn = (html) => /name="_token" value="([^"]+)"/.exec(html)?.[1];
const whole = { state: 'complete', from: null };

/** A campaign that owns `promo`, and what these tests do with its visits. */
const start = async (context) => {
  const fixture = await startCampaigns(context);
  const { db, orgId, site, ok, call, performance } = fixture;
  const id = await fixture.campaign();
  await ok('POST', `/campaigns/${id}/names`, { name: 'promo' });
  const mark = (submissionId, action, method = ok) =>
    method('POST', `/forms/${site.formId}/submissions/${submissionId}/${action}`);
  /** The rate, checked to be the same everywhere it shows. */
  const rate = async () => {
    const [own, traffic, filtered, list] = await Promise.all([
      performance(id),
      ok('GET', '/reports/traffic?days=30'),
      ok('GET', `/reports/traffic?days=30&campaignId=${id}`),
      ok('GET', '/campaigns'),
    ]);
    const row = list.items.find((item) => item.id === id);
    assert.deepEqual(filtered.conversion, own.conversion, 'Reports and the campaign agree');
    assert.deepEqual(row.conversion, own.conversion, 'the list and the campaign agree');
    assert.deepEqual(traffic.conversion, own.conversion, 'all of the visits are the campaign’s');
    return [own.conversion.converted, own.conversion.measured];
  };
  const visitOf = (sessionId) => db.analyticsSessions.findOne({ orgId, sessionId });
  /** What an older server would have left: it knows neither the link nor the numbers. */
  const olderReview = async (submissionId, status) => {
    const accepted = status === 'accepted';
    await db.submissions.updateOne({ _id: submissionId }, { $set: { status } });
    await db.conversions.updateOne(
      { submissionId },
      { $set: { status: accepted ? 'counted' : 'voided' } },
    );
  };
  const upkeep = fixture.app.get(VisitUpkeep);
  return { ...fixture, id, mark, rate, visitOf, olderReview, upkeep, call };
};

test('a spam review takes the visit out of the rate, and undoing it puts it back', async (context) => {
  const { visit, respond, mark, rate, visitOf, db, performance, id } = await start(context);
  const single = await visit(promo);
  const several = await visit(promo);
  await visit(promo);
  const only = await respond('one@example.test', single);
  const pair = [
    await respond('two@example.test', several),
    await respond('three@example.test', several),
  ];
  assert.deepEqual(await rate(), [2, 3]);

  await mark(only, 'spam');
  assert.deepEqual(await rate(), [1, 3], 'its only response is spam');
  await mark(only, 'spam');
  assert.deepEqual(await rate(), [1, 3], 'marking it again changes nothing');
  await mark(pair[0], 'spam');
  assert.deepEqual(await rate(), [1, 3], 'the visit still has a valid response');
  await mark(pair[1], 'spam');
  assert.deepEqual(await rate(), [0, 3]);
  assert.equal((await performance(id)).results.conversions, 0);

  await mark(only, 'not-spam');
  await mark(pair[1], 'not-spam');
  assert.deepEqual(await rate(), [2, 3]);
  await mark(pair[0], 'not-spam');
  assert.deepEqual(await rate(), [2, 3], 'two valid responses still convert one visit');
  assert.equal((await visitOf(several)).acceptedResponses, 2);
  assert.equal((await db.conversions.findOne({ submissionId: only })).visitOutcome, 'counted');
});

test('retries and simultaneous responses and reviews leave the visit exactly right', async (context) => {
  const { visit, respond, mark, rate, visitOf, call } = await start(context);
  const session = await visit(promo);
  const key = randomUUID();
  const repeated = await Promise.all(
    Array.from({ length: 4 }, () => respond('same@example.test', session, key)),
  );
  assert.equal(new Set(repeated).size, 1);
  assert.equal((await visitOf(session)).acceptedResponses, 1, 'one response, however often sent');

  const ids = [
    repeated[0],
    ...(await Promise.all(
      Array.from({ length: 5 }, (_, index) => respond(`p${index}@example.test`, session)),
    )),
  ];
  assert.equal((await visitOf(session)).acceptedResponses, 6);

  // Every response reviewed at once, while another arrives; some reviewed twice, by two people.
  const reviews = [...ids, ...ids].map((item) => mark(item, 'spam', call));
  const [arrived, ...answers] = await Promise.all([
    respond('late@example.test', session),
    ...reviews,
  ]);
  assert.ok(answers.every(({ status }) => status === 200));
  assert.equal((await visitOf(session)).acceptedResponses, 1);
  assert.deepEqual(await rate(), [1, 1]);
  await mark(arrived, 'spam');
  assert.deepEqual(await rate(), [0, 1]);

  // Opposite reviews at once: whichever is last, the visit and the conversion agree.
  await Promise.all([mark(arrived, 'not-spam', call), mark(arrived, 'spam', call)]);
  const { status } = await call('GET', '/campaigns');
  assert.equal(status, 200);
  const visited = await visitOf(session);
  const [converted] = await rate();
  assert.equal(converted, visited.acceptedResponses > 0 ? 1 : 0);
});

test('spam on arrival never counts, until a member finds it genuine', async (context) => {
  const { send, site, visit, db, mark, rate, orgId } = await start(context);
  const session = await visit(promo);
  const page = await send(`/f/${site.publicId}`, { method: 'GET' });
  await send(`/f/${site.publicId}`, {
    body: new URLSearchParams({
      [site.emailKey]: 'trap@example.test',
      _token: tokenIn(page.body),
      _session: session,
      _contact_preference: 'x',
    }).toString(),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: publicOrigin },
  });
  const spam = await db.submissions.findOne({ orgId, status: 'spam' });
  assert.ok(spam);
  assert.deepEqual(await rate(), [0, 1]);
  await mark(spam._id, 'not-spam');
  assert.deepEqual(await rate(), [1, 1]);
  await mark(spam._id, 'spam');
  assert.deepEqual(await rate(), [0, 1]);
});

test('deleting a response, the visitor’s analytics or the person removes the link', async (context) => {
  const { app, visit, respond, mark, rate, db, orgId, site, ok, visitOf } = await start(context);
  const session = await visit(promo);
  const response = await respond('one@example.test', session);
  const links = () => db.visitOutcomes.countDocuments({ orgId });
  assert.equal(await links(), 1);

  // The conversion of a deleted response still counts, so its visit does too.
  await ok('DELETE', `/forms/${site.formId}/submissions/${response}`);
  assert.equal(await links(), 0);
  assert.deepEqual(await rate(), [1, 1]);

  // A visit that is gone takes its links along; a later review finds none and says so.
  const gone = await visit(promo);
  const kept = await respond('two@example.test', gone);
  const visited = await visitOf(gone);
  const deletionKey = ref() + ref();
  await site.track({
    v: 1,
    visitor: visited.visitorId,
    session: gone,
    deletionKey: deletionKey.slice(0, 43),
    events: [{ id: ref(), kind: 'page', path: '/', t: 0 }],
  });
  await site.track({ v: 1, keys: [deletionKey.slice(0, 43)] }, { kind: 'forget' });
  assert.equal(await visitOf(gone), null);
  assert.equal(await links(), 0);
  await mark(kept, 'spam');
  assert.equal((await db.conversions.findOne({ submissionId: kept })).visitOutcome, 'none');
  assert.deepEqual(await rate(), [1, 1]);
  await mark(kept, 'not-spam');
  assert.deepEqual(await rate(), [1, 1], 'a deleted visit never comes back');

  // The link never leaves the database: not in the response, its copy, a report or a log.
  const third = await visit(promo);
  const shown = await respond('three@example.test', third);
  const { _id: visitId } = await visitOf(third);
  const seen = JSON.stringify([
    await ok('GET', `/forms/${site.formId}/submissions/${shown}`),
    await ok('GET', `/forms/${site.formId}/submissions`),
    await ok('POST', '/contacts/search', {}),
    await ok('GET', '/reports/traffic?days=30'),
    await ok('GET', '/reports/attribution?days=30'),
  ]);
  for (const secret of [visitId, third, 'visitLinked', 'visitOutcome', 'acceptedResponses']) {
    assert.ok(!seen.includes(secret), secret);
  }
  const link = await db.visitOutcomes.findOne({ _id: shown });
  assert.deepEqual(Object.keys(link).sort(), ['_id', 'counted', 'expiresAt', 'orgId', 'visitId']);
  assert.equal(link.expiresAt.getTime(), (await visitOf(third)).expiresAt.getTime());
  assert.ok(app);
});

test('another workspace’s responses and visits are never linked or settled', async (context) => {
  const one = await start(context);
  const other = await one.workspace();
  const session = await one.visit(promo);
  const response = await one.respond('one@example.test', session);
  await assert.rejects(
    one.app.get(SubmissionService).review({
      orgId: other.orgId,
      userId: other.ownerId,
      formId: one.site.formId,
      submissionId: response,
      status: 'spam',
      requestId: randomUUID(),
    }),
  );
  assert.deepEqual(await one.rate(), [1, 1]);
  assert.equal(await one.db.visitOutcomes.countDocuments({ orgId: other.orgId }), 0);
});

test('visits from before the link say so, and are never shown as a rate', async (context) => {
  const { visit, respond, mark, db, orgId, performance, id, rate, ok } = await start(context);
  const empty = await performance(id);
  assert.equal(empty.availability.visits.state, 'unavailable', 'nothing recorded isn’t none');
  assert.equal(empty.availability.rate.state, 'unavailable');

  // As a server from before left them: converted or not, with no number behind it.
  const old = await visit(promo);
  const response = await respond('old@example.test', old);
  const began = new Date(Date.now() - 10 * day);
  await db.analyticsSessions.updateMany(
    { orgId },
    { $set: { startedAt: began }, $unset: { acceptedResponses: true } },
  );
  await db.visitOutcomes.deleteMany({ orgId });
  await db.submissions.updateOne({ _id: response }, { $unset: { visitLinked: true } });
  await db.conversions.updateOne(
    { submissionId: response },
    { $set: { occurredAt: began }, $unset: { visitOutcome: true } },
  );
  let result = await performance(id);
  assert.equal(result.results.visits, 1, 'the visit itself still counts');
  assert.deepEqual(result.conversion, { measured: 0, converted: 0 });
  assert.deepEqual(result.availability.visits, { state: 'partial', from: date(-10) });
  assert.deepEqual(result.availability.rate, { state: 'partial', from: date(-10) });
  assert.equal(
    (await performance(id, `from=${date(-20)}&to=${date(-12)}`)).availability.visits.state,
    'unavailable',
  );

  // From the first new visit on, the rate covers what it can and nothing before.
  await visit(promo);
  assert.deepEqual(await rate(), [0, 1]);
  await mark(response, 'spam');
  assert.deepEqual(await rate(), [0, 1]);
  result = await performance(id, 'days=5');
  assert.deepEqual(result.availability.visits, whole);
  assert.deepEqual(result.availability.rate, whole);
  const report = await ok('GET', '/reports/traffic?days=30');
  assert.deepEqual(report.availability.rate, { state: 'partial', from: date(-10) });
});

test('reviews and responses an older server handled are carried over, or kept out of the rate', async (context) => {
  const fixture = await start(context);
  const { visit, respond, rate, olderReview, upkeep, orgId, performance, id, db } = fixture;
  const [one, two] = [await visit(promo), await visit(promo)];
  const first = await respond('one@example.test', one);
  const second = await respond('two@example.test', two);
  await fixture.mark(second, 'spam');
  assert.deepEqual(await rate(), [1, 2]);

  // After a rollback, an older server reviews both ways.
  await olderReview(first, 'spam');
  await olderReview(second, 'accepted');
  assert.equal((await performance(id)).availability.rate.state, 'processing');
  assert.equal(await upkeep.reconcile({ orgId }), 2);
  assert.equal(await upkeep.reconcile({ orgId }), 0, 'run again, it has nothing left');
  assert.deepEqual((await performance(id, 'days=1')).availability.rate, whole);
  assert.deepEqual(await rate(), [1, 2]);
  assert.equal((await fixture.visitOf(one)).converted, false);
  assert.equal((await fixture.visitOf(two)).converted, true);

  // Interrupted halfway, the rest is done next time.
  await olderReview(first, 'accepted');
  const stopped = new AbortController();
  stopped.abort();
  assert.equal(await upkeep.reconcile({ orgId, signal: stopped.signal }), 0);
  assert.equal(await upkeep.reconcile({ orgId }), 1);
  assert.deepEqual(await rate(), [2, 2]);

  // It reviewed one and the response was then erased: nobody can say which visit to correct, so
  // nothing is made up and the rate starts after it.
  await olderReview(first, 'spam');
  await db.visitOutcomes.deleteOne({ _id: first });
  await db.submissions.deleteOne({ _id: first });
  await upkeep.reconcile({ orgId });
  assert.equal((await db.conversions.findOne({ submissionId: first })).visitOutcome, undefined);
  const after = await performance(id, 'days=1');
  assert.equal(after.availability.rate.state, 'partial');
  assert.ok(after.conversion.measured < 2);
});

test('a period is compared only when both parts of it can be relied on', async (context) => {
  const { app, visit, respond, settle, db, orgId, performance, id, ownerId, mark } =
    await start(context);
  const move = async (sessionId, submissionId, at) => {
    await db.analyticsSessions.updateOne({ sessionId }, { $set: { startedAt: at } });
    await db.conversions.updateOne({ submissionId }, { $set: { occurredAt: at } });
  };
  const now = Date.now();
  // One visit long ago, so records go back further than both periods.
  const early = await visit();
  await db.analyticsSessions.updateOne(
    { sessionId: early },
    { $set: { startedAt: new Date(now - 60 * day) } },
  );
  for (const [ago, email] of [
    [10, 'a'],
    [9, 'b'],
    [2, 'c'],
  ]) {
    const session = await visit(promo);
    const response = await respond(`${email}@example.test`, session);
    await settle();
    await move(session, response, new Date(now - ago * day));
    if (email === 'b') {
      await mark(response, 'spam');
    }
  }
  assert.equal((await performance(id, 'days=7')).previous, null, 'the campaign is newer than that');
  await db.campaigns.updateOne({ _id: id }, { $set: { createdAt: new Date(now - 40 * day) } });

  const { previous, results } = await performance(id, 'days=7');
  assert.deepEqual([results.visits, results.conversions], [1, 1]);
  assert.deepEqual(previous, {
    from: date(-13),
    to: date(-7),
    soFar: true,
    visits: 2,
    conversions: 1,
    newContacts: 1,
    conversion: { measured: 2, converted: 1 },
  });
  const closed = await performance(id, `from=${date(-5)}&to=${date(-1)}`);
  assert.deepEqual([closed.previous.from, closed.previous.to], [date(-10), date(-6)]);
  assert.equal(closed.previous.soFar, false);
  assert.equal((await performance(id, 'all=true')).previous, null);
  assert.equal((await performance(id, `from=${date(1)}&to=${date(3)}`)).previous, null);

  // Contacts nobody can tell apart in either period: that result alone isn't compared.
  await db.conversions.updateOne(
    { orgId, occurredAt: { $gt: new Date(now - 3 * day) } },
    { $set: { contact: 'unknown' } },
  );
  const unsure = (await performance(id, 'days=7')).previous;
  assert.equal(unsure.newContacts, null);
  assert.equal(unsure.visits, 2);

  // Visits that stopped being reliable partway: no rate, and still the visits.
  await db.analyticsSessions.updateOne(
    { sessionId: early },
    {
      $set: { startedAt: new Date(now - 8 * day), utm: promo },
      $unset: { acceptedResponses: true },
    },
  );
  await db.analyticsSessions.insertOne({
    ...(await db.analyticsSessions.findOne({ sessionId: early })),
    _id: ref(),
    sessionId: ref(),
    startedAt: new Date(now - 60 * day),
  });
  const partly = (await performance(id, 'days=7')).previous;
  assert.equal(partly.conversion, null);
  assert.equal(partly.visits, 3);
  const report = await app.get(AnalyticsReads).traffic(orgId, ownerId, { days: 7 });
  assert.equal(report.availability.rate.state, 'complete');
});

test('a campaign shared only through form links has no number of visits, rather than none', async (context) => {
  const { campaign, link, ok, performance, visit } = await startCampaigns(context);
  await visit();
  const id = await campaign({ goals: [{ metric: 'visits', target: 10 }] });
  await link(id);
  const result = await performance(id);
  assert.equal(result.availability.visits.state, 'unavailable');
  // Nobody can be credited either, and that isn't nought.
  assert.equal(result.availability.conversions.state, 'unavailable');
  assert.equal(result.availability.newContacts.state, 'unavailable');
  assert.equal(result.goals[0].availability.state, 'unavailable');
  const [row] = (await ok('GET', '/campaigns')).items;
  assert.equal(row.availability.visits.state, 'unavailable');
  assert.equal(row.availability.conversions.state, 'unavailable');
  const [shared] = (await ok('GET', '/campaign-links')).items;
  assert.equal(shared.availability.visits.state, 'unavailable');
  assert.equal(shared.availability.conversions.state, 'unavailable');
});

test('an export says what each number covers, and leaves out what isn’t known', async (context) => {
  const { visit, respond, ok, send, owner, call } = await start(context);
  const session = await visit(promo);
  await respond('one@example.test', session);
  await visit(promo);
  const read = async () => {
    const { ticket } = await ok('POST', '/campaign-exports', {});
    const file = await send('/api/v1/exports/download', {
      body: { ticket },
      host: new URL(appOrigin).host,
      headers: { Cookie: owner, Origin: appOrigin },
    });
    const [head, ...rows] = String(file.body)
      .replace(/^\uFEFF/u, '')
      .trim()
      .split(/\r?\n/)
      .map((line) => line.split(',').map((cell) => cell.replace(/^"|"$/g, '')));
    return rows.map((row) => Object.fromEntries(head.map((name, index) => [name, row[index]])));
  };
  const [row] = await read();
  assert.equal(row.Visits, '2');
  assert.equal(row['Conversion rate (%)'], '50.0');
  assert.equal(row['Conversion rate covers'], 'All');
  assert.equal((await call('GET', '/campaigns')).status, 200);
});

test('a result that takes too long to count is an error that says so, never a zero', async (context) => {
  const { visit, call, id, app, ok, send, owner } = await start(context);
  await visit(promo);
  const { ticket } = await ok('POST', '/campaign-exports', {});
  const counts = app.get(VisitCounts);
  const { byTags, byCampaign } = counts;
  counts.byTags = counts.byCampaign = async () => {
    // What the driver raises when MongoDB stops a query at its time limit.
    throw new MongoServerError({ code: 50, codeName: 'MaxTimeMSExpired', message: 'synthetic' });
  };
  const answer = await call('GET', `/campaigns/${id}/performance?days=30`);
  assert.equal(answer.status, 503);
  assert.equal(answer.body.code, 'unavailable');
  assert.match(answer.body.message, /shorter period/);
  assert.ok(!JSON.stringify(answer.body).includes('synthetic'));
  // An export answers the same way, instead of a file that breaks off or shows nothing.
  const file = await send('/api/v1/exports/download', {
    body: { ticket },
    host: new URL(appOrigin).host,
    headers: { Cookie: owner, Origin: appOrigin },
  });
  assert.equal(file.status, 503);
  assert.equal(file.body.code, 'unavailable');
  assert.equal(file.headers['content-disposition'], undefined);
  Object.assign(counts, { byTags, byCampaign });
  assert.equal((await call('GET', `/campaigns/${id}/performance?days=30`)).status, 200);
});
