import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ContactUpkeep } from '../dist/modules/contacts/contact-upkeep.js';
import { contactHistoryKey } from '../dist/modules/contacts/contact-engagement.js';
import { ContactSync } from '../dist/modules/contacts/contact-sync.js';
import { date, day, ref, startCampaigns } from './campaigns-fixture.mjs';

const promo = { source: 'whatsapp', medium: 'social', campaign: 'promo' };

/** A campaign that owns `promo`. */
const withPromo = async (fixture, input = {}) => {
  const id = await fixture.campaign(input);
  await fixture.ok('POST', `/campaigns/${id}/names`, { name: 'promo' });
  return id;
};

test('results are what was recorded under the campaign’s names, by either touch', async (context) => {
  const fixture = await startCampaigns(context);
  const { visit, respond, settle, performance, link, ok, site } = fixture;
  const id = await withPromo(fixture);
  const shared = await link(id, { tags: { campaign: 'promo' } });
  const visitor = ref();
  const first = await visit(promo, { visitor });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const later = await visit({ source: 'google', medium: 'cpc' }, { visitor });
  await respond('one@example.test', first);
  await respond('two@example.test', later);
  await visit({ ...promo, content: 'unlisted' });
  await respond('three@example.test');
  await settle();

  const converting = await performance(id);
  assert.deepEqual(converting.results, {
    visits: 2,
    conversions: 1,
    newContacts: 1,
    existingContacts: 0,
    contactsUnknown: 0,
  });
  assert.equal(converting.contactsReady, true);
  assert.equal(converting.series.length, 30);
  assert.deepEqual(converting.series.at(-1), { start: date(), visits: 2, conversions: 1 });
  assert.deepEqual(converting.channels, [
    { source: 'whatsapp', medium: 'social', visits: 2, conversions: 1, newContacts: 1 },
  ]);
  assert.equal(converting.links[0].id, shared.id);
  assert.equal(converting.links[0].visits, 1);
  assert.equal(converting.links[0].leadsTo, shared.destination.type);
  assert.deepEqual(converting.otherLinks, { visits: 1, conversions: 0, newContacts: 0 });
  assert.deepEqual(converting.forms, [
    { id: site.formId, name: 'Contact', conversions: 1, newContacts: 1 },
  ]);
  // By first touch, the later visit's response is the campaign's too. Visits don't change.
  const firstTouch = await performance(id, 'days=30&model=first');
  assert.equal(firstTouch.results.conversions, 2);
  assert.equal(firstTouch.results.visits, 2);
  assert.deepEqual(firstTouch.conversion, converting.conversion);

  const everything = await performance(id, 'all=true');
  assert.equal(everything.all, true);
  assert.equal(everything.results.conversions, 1);
  const before = await performance(id, `from=${date(-9)}&to=${date(-5)}`);
  assert.equal(before.results.visits, 0);
  assert.equal(
    (await fixture.call('GET', `/campaigns/${id}/performance?all=true&days=3`)).status,
    422,
  );

  const listed = (await ok('GET', '/campaign-links')).items[0];
  assert.deepEqual(listed.results, { visits: 1, conversions: 1, newContacts: 1 });
});

test('the conversion rate counts visits that converted, once each, and never exceeds them', async (context) => {
  const fixture = await startCampaigns(context);
  const { visit, respond, performance, ok, db, orgId, site } = fixture;
  const id = await withPromo(fixture);
  const busy = await visit(promo);
  const key = randomUUID();
  await respond('one@example.test', busy, key);
  await respond('one@example.test', busy, key);
  await respond('two@example.test', busy);
  await respond('three@example.test', busy);
  await visit(promo);
  await visit(promo);
  await visit(promo, { where: 'development' });
  // A visit from before this was recorded can't say whether it converted.
  const [stored] = await db.analyticsSessions
    .find({ orgId }, { sort: { startedAt: 1 } })
    .limit(1)
    .toArray();
  delete stored.converted;
  delete stored.acceptedResponses;
  await db.analyticsSessions.insertOne({
    ...stored,
    _id: ref(),
    sessionId: ref(),
    environment: 'production',
    utm: promo,
    startedAt: new Date(stored.startedAt.getTime() - 1),
  });

  const result = await performance(id);
  assert.equal(result.results.conversions, 3);
  assert.equal(result.results.visits, 4);
  assert.deepEqual(result.conversion, { measured: 3, converted: 1 });
  const traffic = await ok('GET', '/reports/traffic?days=30');
  assert.deepEqual(traffic.conversion, { measured: 3, converted: 1 }, 'Reports says the same');
  const filtered = await ok('GET', `/reports/traffic?days=30&campaignId=${id}`);
  assert.deepEqual(filtered.conversion, { measured: 3, converted: 1 });
  assert.equal(filtered.sessions, 4);

  // The visit knows only that it converted, never by which response or when.
  const visited = await db.analyticsSessions.findOne({ orgId, converted: true });
  assert.ok(!Object.keys(visited).some((name) => /submission|convertedAt|email/i.test(name)));
  const conversions = JSON.stringify(await db.conversions.find({ orgId }).toArray());
  assert.ok(!conversions.includes(busy) && !conversions.includes(visited._id));
  assert.ok(site.formId);
});

test('new contacts are counted once, whatever order or how often responses are processed', async (context) => {
  const fixture = await startCampaigns(context);
  const { app, respond, settle, scope, conversionOf, db, orgId, visit, performance } = fixture;
  const id = await withPromo(fixture);
  const sync = app.get(ContactSync);
  const session = await visit(promo);

  // Six first responses from one person, processed at once and out of order, twice.
  const ids = [];
  for (let count = 0; count < 6; count += 1) {
    ids.push(await respond('ada@example.test', session));
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  await Promise.all([...ids].reverse().map((item) => sync.sync(scope, item)));
  await Promise.all(ids.map((item) => sync.sync(scope, item)));
  await settle();
  const marks = async () =>
    Promise.all(ids.map(async (item) => (await conversionOf(item)).contact ?? null));
  assert.deepEqual(await marks(), ['new', ...Array(5).fill('existing')]);
  assert.equal(await db.contacts.countDocuments({ orgId }), 1);
  let results = (await performance(id)).results;
  assert.deepEqual(
    [results.conversions, results.newContacts, results.existingContacts],
    [6, 1, 0],
    'gained by the campaign, so not also a known contact it reached',
  );

  // The first is spam after all: the next one is what made the contact. Undone, it is again.
  const spam = (item, action) =>
    fixture.ok('POST', `/forms/${fixture.site.formId}/submissions/${item}/${action}`);
  await spam(ids[0], 'spam');
  await settle();
  assert.deepEqual(await marks(), [null, 'new', ...Array(4).fill('existing')]);
  await spam(ids[0], 'not-spam');
  await settle();
  assert.deepEqual(await marks(), ['new', ...Array(5).fill('existing')]);

  // Someone the team already had is known, and reached by the campaign once.
  await fixture.ok('POST', '/contacts', {
    email: 'known@example.test',
    operationId: randomUUID(),
  });
  const known = [
    await respond('known@example.test', session),
    await respond('known@example.test', session),
  ];
  await settle();
  for (const item of known) {
    assert.equal((await conversionOf(item)).contact, 'existing');
  }
  results = (await performance(id)).results;
  assert.deepEqual([results.newContacts, results.existingContacts], [1, 1]);

  // A restricted contact isn't changed, but its response is still told apart.
  const restricted = await db.contacts.findOne({ orgId, email: 'known@example.test' });
  await fixture.ok('POST', `/contacts/${restricted._id}/restrict`);
  const third = await respond('known@example.test', session);
  await settle();
  assert.equal((await conversionOf(third)).contact, 'existing');
});

test('earlier responses are gone through once, and stay unknown where a record is missing', async (context) => {
  const fixture = await startCampaigns(context);
  const { app, respond, settle, conversionOf, db, orgId, scope, performance, visit } = fixture;
  const id = await withPromo(fixture);
  const session = await visit(promo);
  const early = await respond('early@example.test', session);
  const lost = await respond('lost@example.test', session);
  const late = [
    await respond('late@example.test', session),
    await respond('late@example.test', session),
  ];
  await settle();
  // As it was before contacts were told apart: no marks, and one response gone for good, with
  // no contact left to say whose it was.
  const at = Date.now();
  const moments = [early, lost, ...late].map((item, index) => [
    item,
    new Date(at - 40 * day + index * day),
  ]);
  for (const [item, occurredAt] of moments) {
    await db.conversions.updateOne(
      { submissionId: item },
      { $set: { occurredAt }, $unset: { contact: true } },
    );
    await db.contactActivity.updateOne(
      { submissionId: item },
      { $set: { at: occurredAt }, $unset: { acquisition: true } },
    );
  }
  const gone = await db.contacts.findOne({ orgId, email: 'lost@example.test' });
  await db.contacts.deleteOne({ _id: gone._id });
  await db.contactActivity.deleteMany({ contactId: gone._id });
  await db.submissions.deleteOne({ _id: lost });
  await db.conversions.updateOne(
    { submissionId: lost },
    { $set: { responseDeletedAt: new Date() } },
  );
  for (const [email, [, createdAt]] of [
    ['early@example.test', moments[0]],
    ['late@example.test', moments[2]],
  ]) {
    await db.contacts.updateOne(
      { orgId, email },
      { $set: { createdAt }, $unset: { acquisition: true } },
    );
  }
  const now = new Date();
  await db.jobs.insertOne({
    _id: randomUUID(),
    key: contactHistoryKey(orgId),
    type: 'contacts.history',
    orgId,
    payload: {},
    status: 'pending',
    attempts: 0,
    maxAttempts: 10,
    nextRunAt: now,
    createdAt: now,
    updatedAt: now,
  });
  assert.equal((await performance(id, 'days=60')).contactsReady, false);

  // Someone new arriving before that is done may be the person whose response is gone.
  const during = await respond('during@example.test', session);
  await settle();
  assert.equal((await conversionOf(during)).contact, 'unknown');

  const upkeep = app.get(ContactUpkeep);
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(upkeep.history(scope, stopped.signal), /left to go through/);
  await settle(['contacts.history']);
  const marks = async () =>
    Promise.all([early, lost, ...late].map(async (item) => (await conversionOf(item)).contact));
  assert.deepEqual(await marks(), ['new', 'unknown', 'unknown', 'existing']);
  assert.equal(await upkeep.history(scope), 0, 'run again, it has nothing left');
  assert.deepEqual(await marks(), ['new', 'unknown', 'unknown', 'existing']);
  const result = await performance(id, 'days=60');
  assert.equal(result.contactsReady, true);
  assert.deepEqual([result.results.newContacts, result.results.contactsUnknown], [1, 3]);

  // From now on, nothing is lost without a mark, so people who are new are new.
  const after = await respond('after@example.test', session);
  await settle();
  assert.equal((await conversionOf(after)).contact, 'new');
});

test('erasing a person keeps the counts and leaves nothing that leads back to them', async (context) => {
  const fixture = await startCampaigns(context);
  const { respond, settle, performance, db, orgId, visit, ok, site, conversionOf } = fixture;
  const id = await withPromo(fixture);
  const session = await visit(promo);
  const people = ['by-contact@example.test', 'by-request@example.test'];
  const ids = [];
  for (const email of people) {
    // One response deleted on its own first: it is theirs too.
    const early = await respond(email, session);
    const kept = await respond(email, session);
    await settle();
    await ok('DELETE', `/forms/${site.formId}/submissions/${early}`);
    ids.push(early, kept);
  }
  const stays = await respond('stays@example.test', session);
  await settle();
  const before = (await performance(id)).results;
  assert.equal(before.newContacts, 3);
  const [first] = await db.contacts.find({ orgId, email: people[0] }).toArray();

  await ok('POST', `/contacts/${first._id}/erase`, { confirm: people[0] });
  await ok('POST', '/personal-data/delete', { email: people[1], confirm: people[1] });
  await settle();

  const after = await performance(id);
  assert.deepEqual(after.results, before, 'nothing is lost from the counts');
  const conversions = await db.conversions.find({ orgId }).toArray();
  assert.equal(conversions.length, 5);
  const text = JSON.stringify(conversions);
  for (const item of ids) {
    assert.ok(!text.includes(item), 'no conversion names an erased response');
  }
  for (const conversion of conversions.filter(({ submissionId }) => submissionId !== stays)) {
    assert.equal(conversion.occurredAt.getTime() % (15 * 60_000), 0);
    assert.equal(conversion.responseDeletedAt.getTime() % day, 0);
    assert.equal(conversion.history, undefined);
    assert.ok(conversion.contact);
  }
  assert.ok((await conversionOf(stays)).occurredAt);
  assert.equal(await db.contactActivity.countDocuments({ orgId }), 1, 'only the other person’s');
});

test('a campaign’s contacts are the people its page counts, for those allowed to see both', async (context) => {
  const fixture = await startCampaigns(context);
  const { respond, settle, visit, ok, refused, setMember, member, performance, db, orgId } =
    fixture;
  const id = await withPromo(fixture);
  await ok('POST', '/contacts', { email: 'known@example.test', operationId: randomUUID() });
  const visitor = ref();
  const session = await visit(promo, { visitor });
  await respond('fresh@example.test', session);
  await respond('known@example.test', session);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await respond('first-only@example.test', await visit({ source: 'google' }, { visitor }));
  await respond('elsewhere@example.test');
  await settle();
  const found = async (campaign, cookie) =>
    (await ok('POST', '/contacts/search', { campaign: { id, ...campaign } }, cookie)).items
      .map(({ email }) => email.split('@')[0])
      .sort();
  assert.deepEqual(await found({}), ['fresh', 'known']);
  assert.deepEqual(await found({ contact: 'new' }), ['fresh']);
  assert.deepEqual(await found({ contact: 'existing' }), ['known']);
  assert.deepEqual(await found({ model: 'first' }), ['first-only', 'fresh', 'known']);
  assert.deepEqual(await found({ from: date(-9), to: date(-1) }), []);
  assert.deepEqual(await found({ from: date(), to: date() }), ['fresh', 'known']);
  const { results } = await performance(id, 'days=7');
  assert.deepEqual([results.newContacts, results.existingContacts], [1, 1]);
  assert.equal(
    (await ok('POST', '/contact-exports', { campaign: { id, contact: 'new' } })).rows,
    1,
  );
  const searched = await ok('POST', '/contacts/search', { q: 'fresh', campaign: { id } });
  assert.equal(searched.total, 1);

  const contact = await db.contacts.findOne({ orgId, email: 'fresh@example.test' });
  const timeline = async (cookie) =>
    (await ok('GET', `/contacts/${contact._id}/activity`, undefined, cookie)).items.find(
      ({ type }) => type === 'response',
    );
  assert.deepEqual((await timeline()).campaign, { id, name: 'December Sale' });

  const contactAccess = ['contacts.read'];
  await setMember({ contactAccess, campaignAccess: [] });
  await refused(403, 'forbidden', 'POST', '/contacts/search', { campaign: { id } }, member);
  const plain = await timeline(member);
  assert.equal(plain.campaign, null);
  assert.equal(plain.source.campaign, 'promo', 'the recorded tag is not campaign metadata');
  await setMember({ contactAccess: [], campaignAccess: ['campaigns.read'] });
  await refused(403, 'forbidden', 'POST', '/contacts/search', { campaign: { id } }, member);
});

test('reports show recorded names to everyone, and whose they are only to those allowed', async (context) => {
  const fixture = await startCampaigns(context);
  const { respond, visit, ok, refused, setMember, member } = fixture;
  const id = await withPromo(fixture, { name: 'Confidential launch' });
  await respond('one@example.test', await visit(promo));
  await respond('two@example.test', await visit({ source: 'x', campaign: 'nobody-s' }));
  const row = (report, name) => report.campaigns.find(({ campaign }) => campaign === name);
  for (const report of ['traffic', 'attribution']) {
    const full = await ok('GET', `/reports/${report}?days=7`);
    assert.deepEqual(row(full, 'promo').record, { id, name: 'Confidential launch' });
    assert.equal(row(full, 'nobody-s').record, null);
  }
  for (const [report, total] of [
    ['conversions', 'total'],
    ['attribution', 'total'],
    ['traffic', 'pageViews'],
  ]) {
    assert.equal((await ok('GET', `/reports/${report}?days=7`))[total], 2);
    assert.equal((await ok('GET', `/reports/${report}?days=7&campaignId=${id}`))[total], 1);
  }
  await setMember({ campaignAccess: [] });
  for (const report of ['traffic', 'attribution']) {
    const plain = await ok('GET', `/reports/${report}?days=7`, undefined, member);
    assert.equal(row(plain, 'promo').count, 1, 'the raw name stays');
    assert.equal(row(plain, 'promo').record, null);
    assert.doesNotMatch(JSON.stringify(plain), new RegExp(`Confidential|${id}`));
  }
  for (const report of ['traffic', 'attribution', 'conversions']) {
    const path = `/reports/${report}?days=7&campaignId=`;
    await refused(403, 'forbidden', 'GET', `${path}${id}`, undefined, member);
    // The same answer for one that doesn't exist, so it doesn't say which do.
    await refused(403, 'forbidden', 'GET', `${path}${randomUUID()}`, undefined, member);
  }
});

test('records left from the earlier test mode count nowhere, before or after they expire', async (context) => {
  const fixture = await startCampaigns(context);
  const { visit, settle, performance, ok, db, orgId, site, app, scope } = fixture;
  const id = await withPromo(fixture);
  await visit(promo, { where: 'development', landingPath: '/offer' });
  const submissionId = randomUUID();
  const touch = { channel: 'campaign', utm: promo, provenance: 'observed', basis: 'session' };
  await db.submissions.insertOne({
    _id: submissionId,
    orgId,
    websiteId: site.websiteId,
    formId: site.formId,
    versionId: site.versionId,
    version: 1,
    environment: 'development',
    source: 'test',
    status: 'accepted',
    email: 'tester@example.test',
    answers: { [site.emailKey]: 'tester@example.test' },
    attribution: { first: touch, converting: touch },
    signals: [],
    receivedAt: new Date(),
    retainUntil: new Date(Date.now() + day),
  });
  await app.get(ContactSync).sync(scope, submissionId);
  await app.get(ContactUpkeep).history(scope);
  await settle();
  await ok('POST', `/campaigns/${id}/assets`, {
    type: 'page',
    websiteId: site.websiteId,
    path: '/offer',
  });

  const check = async (label) => {
    const result = await performance(id, 'all=true&model=first');
    assert.deepEqual(
      result.results,
      { visits: 0, conversions: 0, newContacts: 0, existingContacts: 0, contactsUnknown: 0 },
      label,
    );
    assert.deepEqual(result.conversion, { measured: 0, converted: 0 }, label);
    assert.deepEqual((await ok('GET', '/campaign-names/unclaimed')).items, [], label);
    assert.equal((await ok('GET', `/campaigns/${id}/assets?all=true`))[0].all, 0, label);
    assert.equal((await ok('POST', '/contacts/search', { campaign: { id } })).total, 0, label);
    assert.equal((await ok('GET', '/campaigns')).items[0].results.visits, 0, label);
  };
  await check('while they are still stored');
  await db.analyticsSessions.deleteMany({ orgId, environment: 'development' });
  await db.submissions.deleteOne({ _id: submissionId });
  await check('after they are gone');
});

test('goals count the campaign’s own days, whatever happens around them', async (context) => {
  const fixture = await startCampaigns(context);
  const { visit, respond, settle, performance, ok, refused, db, orgId, site } = fixture;
  await refused(422, 'validation_failed', 'POST', '/campaigns', {
    name: 'Someone else’s form',
    goals: [{ metric: 'conversions', target: 1, formIds: [randomUUID()] }],
    operationId: randomUUID(),
  });
  const goals = [
    { metric: 'visits', target: 10 },
    { metric: 'conversions', target: 5, label: 'Demo requests', formIds: [site.formId] },
    { metric: 'conversions', target: 5 },
    { metric: 'new_contacts', target: 2 },
  ];
  const id = await withPromo(fixture, { startsOn: date(-10), endsOn: date(-5), goals });
  const place = async (email, offset) => {
    const at = new Date(`${date(offset)}T12:00:00.000Z`);
    const submissionId = await respond(email, await visit(promo));
    await settle();
    await db.conversions.updateOne({ submissionId }, { $set: { occurredAt: at } });
    const [latest] = await db.analyticsSessions
      .find({ orgId })
      .sort({ startedAt: -1 })
      .limit(1)
      .toArray();
    await db.analyticsSessions.updateOne({ _id: latest._id }, { $set: { startedAt: at } });
  };
  await place('early@example.test', -11);
  await place('first-day@example.test', -10);
  await place('last-day@example.test', -5);
  await place('late@example.test', -4);
  const values = async (query = 'days=2') =>
    (await performance(id, query)).goals.map(({ value }) => value);
  assert.deepEqual(await values(), [2, 2, 2, 2], 'both ends included, whatever period is shown');
  assert.deepEqual(await values('days=30&model=first'), [2, 2, 2, 2], 'always by the same touch');
  const shown = await performance(id, 'days=30');
  assert.equal(shown.results.conversions, 4, 'late responses still show in the results');
  assert.deepEqual([shown.goals[0].from, shown.goals[0].to], [date(-10), date(-5)]);
  assert.equal(shown.goals[1].label, 'Demo requests');

  const { revision } = await ok('GET', `/campaigns/${id}`);
  await ok('PATCH', `/campaigns/${id}`, { revision, startsOn: null, endsOn: date(-4) });
  assert.deepEqual(await values(), [4, 4, 4, 4], 'new dates count again at once');
  await ok('POST', `/campaigns/${id}/archive`);
  assert.deepEqual(await values(), [4, 4, 4, 4], 'its state never changes them');

  // Visits older than the workspace keeps them are gone, and the goal says so.
  assert.equal((await performance(id)).goals[0].incomplete, false);
  await db.campaigns.updateOne({ _id: id }, { $set: { startsOn: date(-500) } });
  const [visitsGoal, conversionsGoal] = (await performance(id)).goals;
  assert.equal(visitsGoal.incomplete, true);
  assert.equal(conversionsGoal.incomplete, false, 'conversions are kept');
});

test('costs divide what was spent in the period, and say nothing when they can’t', async (context) => {
  const fixture = await startCampaigns(context);
  const { visit, respond, settle, performance, ok } = fixture;
  const id = await withPromo(fixture);
  assert.equal((await performance(id)).costs, null);
  const spend = (amount, offset) =>
    ok('POST', `/campaigns/${id}/expenses`, {
      amount,
      date: date(offset),
      currency: 'NGN',
      operationId: randomUUID(),
    });
  await spend(1_000, 0);
  await spend(5_000, -20);
  assert.deepEqual((await performance(id, 'days=7')).costs, {
    currency: { code: 'NGN', digits: 2 },
    spent: 1_000,
    perConversion: null,
    perNewContact: null,
  });
  const session = await visit(promo);
  for (const name of ['a', 'b', 'b']) {
    await respond(`${name}@example.test`, session);
  }
  await settle();
  const { costs } = await performance(id, 'days=7');
  assert.deepEqual([costs.spent, costs.perConversion, costs.perNewContact], [1_000, 333, 500]);
  assert.equal((await performance(id, 'all=true')).costs.spent, 6_000);
});

test('assets show everything they received beside the campaign’s own part', async (context) => {
  const fixture = await startCampaigns(context);
  const { visit, respond, ok, refused, site } = fixture;
  const id = await withPromo(fixture);
  const add = (input) => ok('POST', `/campaigns/${id}/assets`, input);
  const form = await add({ type: 'form', formId: site.formId });
  assert.equal((await add({ type: 'form', formId: site.formId })).id, form.id, 'once');
  await add({ type: 'page', websiteId: site.websiteId, path: '/Offer/' });
  await refused(422, 'validation_failed', 'POST', `/campaigns/${id}/assets`, {
    type: 'page',
    websiteId: site.websiteId,
    path: '/orders/2348012345678',
  });
  await respond('one@example.test', await visit(promo, { landingPath: '/offer' }));
  await respond('two@example.test', await visit(undefined, { landingPath: '/offer' }));
  await visit(promo, { landingPath: '/elsewhere' });
  const assets = await ok('GET', `/campaigns/${id}/assets?days=7`);
  assert.deepEqual(
    assets.map(({ type, label, unit, all, fromCampaign }) => [
      type,
      label,
      unit,
      all,
      fromCampaign,
    ]),
    [
      ['form', 'Contact', 'conversions', 2, 1],
      ['page', '/offer', 'visits', 2, 1],
    ],
  );
  const used = await ok('GET', `/campaigns/for-asset?type=form&ref=${site.formId}`);
  assert.deepEqual(used.items[0].campaign, { id, name: 'December Sale' });
  await ok('DELETE', `/campaigns/${id}/assets/${form.id}`);
  assert.equal((await ok('GET', `/campaigns/${id}/assets?days=7`)).length, 1);
});

test('a response sent from a campaign is counted without analytics, when its form may say how it came', async (context) => {
  // Attribution the business's settings allow, and no visit at all: no consent, no script.
  const fixture = await startCampaigns(context, { ANALYTICS_ARRIVAL_CONTEXT: 'on' });
  const { performance, send, site, db } = fixture;
  const id = await withPromo(fixture);
  const post = async (email) => {
    const page = await send(
      `/f/${site.publicId}?utm_source=whatsapp&utm_medium=social&utm_campaign=promo`,
      { method: 'GET' },
    );
    const token = /name="_token" value="([^"]+)"/.exec(page.body)[1];
    const sent = await send(`/f/${site.publicId}`, {
      body: new URLSearchParams({ [site.emailKey]: email, _token: token }).toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'http://forms.nithly.localhost:3001',
      },
    });
    assert.ok(sent.status < 400, `${sent.status}`);
  };
  await post('hosted@example.test');
  const result = await performance(id);
  assert.deepEqual([result.results.visits, result.results.conversions], [0, 1]);
  assert.deepEqual(result.conversion, { measured: 0, converted: 0 }, 'no visit, so no rate');

  // The business turned it off for this website: nothing is recorded, or guessed.
  await db.websites.updateOne(
    { _id: site.websiteId },
    { $set: { analytics: { enabled: false, arrivalContext: false } } },
  );
  await post('silent@example.test');
  assert.equal((await performance(id)).results.conversions, 1);
});

test('finding a campaign’s results uses an index, not every record', async (context) => {
  const { db, orgId } = await startCampaigns(context);
  const names = { $in: ['promo', 'other'] };
  // Enough other records that reading them all is clearly the worse way.
  const rows = (make) =>
    Array.from({ length: 1_000 }, (_, index) => ({
      _id: randomUUID(),
      orgId,
      ...make(index % 100 === 0 ? 'promo' : `name-${index % 50}`, new Date(Date.now() - index)),
    }));
  await db.analyticsSessions.insertMany(
    rows((campaign, startedAt) => ({
      environmentId: randomUUID(),
      sessionId: ref(),
      environment: 'production',
      startedAt,
      utm: { campaign },
      expiresAt: new Date(Date.now() + day),
    })),
  );
  await db.conversions.insertMany(
    rows((campaign, occurredAt) => ({
      submissionId: randomUUID(),
      status: 'counted',
      occurredAt,
      attribution: { first: { utm: { campaign } }, converting: { utm: { campaign } } },
    })),
  );
  await db.contactActivity.insertMany(
    rows((campaign, moment) => ({
      type: 'response',
      contactId: randomUUID(),
      at: moment,
      converting: { campaign },
    })),
  );
  const at = { $gte: new Date(0), $lt: new Date() };
  const stages = (plan) =>
    JSON.stringify(plan.queryPlanner.winningPlan).match(/"indexName":"[^"]+"/g) ?? [];
  for (const [collection, filter] of [
    ['analyticsSessions', { 'utm.campaign': names, environment: 'production', startedAt: at }],
    [
      'conversions',
      { 'attribution.converting.utm.campaign': names, status: 'counted', occurredAt: at },
    ],
    ['conversions', { 'attribution.first.utm.campaign': names, status: 'counted' }],
    ['contactActivity', { type: 'response', 'converting.campaign': names, at }],
    ['campaignNames', { name: names }],
  ]) {
    const [found] = stages(await db[collection].find({ orgId, ...filter }).explain());
    assert.match(found ?? 'none', /campaign/, `${collection}: ${found}`);
  }
  // Counting visits reads the index alone, never the visits.
  const explained = await db.analyticsSessions
    .aggregate([
      { $match: { orgId, 'utm.campaign': names, environment: 'production', startedAt: at } },
      { $group: { _id: { source: '$utm.source', converted: '$converted' }, visits: { $sum: 1 } } },
    ])
    .explain('executionStats');
  assert.match(JSON.stringify(explained), /"totalDocsExamined":0[,}]/);
});
