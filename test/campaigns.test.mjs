import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { stateFilter, stateOf } from '../dist/modules/campaigns/campaign-state.js';
import { campaignUnassignJob } from '../dist/modules/campaigns/campaigns.service.js';
import { pageProblem, taggedUrl } from '../dist/modules/campaigns/campaign-links.service.js';
import { date, startCampaigns } from './campaigns-fixture.mjs';

test('a campaign’s state follows one order of precedence, the same in code and in queries', async (context) => {
  const { db, orgId } = await startCampaigns(context);
  const today = '2026-12-15';
  const at = new Date();
  const days = [undefined, '2026-12-10', '2026-12-15', '2026-12-20'];
  const all = [undefined, at].flatMap((archivedAt) =>
    [undefined, at].flatMap((startedAt) =>
      [undefined, at].flatMap((endedAt) =>
        days.flatMap((startsOn) =>
          days
            .filter((endsOn) => !startsOn || !endsOn || startsOn <= endsOn)
            .map((endsOn) =>
              Object.fromEntries(
                Object.entries({ archivedAt, startedAt, endedAt, startsOn, endsOn }).filter(
                  ([, value]) => value !== undefined,
                ),
              ),
            ),
        ),
      ),
    ),
  );
  const stored = all.map((times) => ({
    _id: randomUUID(),
    orgId,
    operationId: randomUUID(),
    ...times,
  }));
  await db.campaigns.insertMany(stored);
  for (const state of ['draft', 'scheduled', 'active', 'ended', 'archived']) {
    const found = await db.campaigns.find({ orgId, ...stateFilter(state, today) }).toArray();
    const expected = stored.filter((item) => stateOf(item, today) === state);
    assert.ok(expected.length > 0, state);
    assert.deepEqual(
      found.map(({ _id }) => _id).sort(),
      expected.map(({ _id }) => _id).sort(),
      state,
    );
  }
  assert.equal(stateOf({ archivedAt: at, startedAt: at }, today), 'archived');
  assert.equal(stateOf({ endsOn: '2026-12-01' }, today), 'draft', 'never started');
  assert.equal(stateOf({ startedAt: at, endsOn: '2026-12-15' }, today), 'active', 'last day');
  assert.equal(
    stateOf({ startedAt: at, endedAt: at, startsOn: '2026-12-20' }, today),
    'ended',
    'ended before it began',
  );
});

test('a campaign starts, ends, is archived and restored, and refuses dates that can’t be', async (context) => {
  const { campaign, ok, refused, db, orgId } = await startCampaigns(context);
  await refused(422, 'validation_failed', 'POST', '/campaigns', {
    name: 'Reversed',
    startsOn: date(5),
    endsOn: date(1),
    operationId: randomUUID(),
  });
  const id = await campaign({ startsOn: date(-3), endsOn: date(3) });
  const path = `/campaigns/${id}`;
  let view = await ok('GET', path);
  assert.equal(view.state, 'draft');
  await refused(409, 'conflict', 'POST', `${path}/end`);
  view = await ok('POST', `${path}/start`);
  assert.equal(view.state, 'active');
  const { revision, startedAt } = view;
  view = await ok('POST', `${path}/start`);
  assert.equal(view.revision, revision, 'starting twice changes nothing');

  // One date alone is checked against the other as stored.
  await refused(422, 'validation_failed', 'PATCH', path, { revision, endsOn: date(-5) });
  view = await ok('PATCH', path, { revision, startsOn: date(2) });
  assert.equal(view.state, 'scheduled');
  await refused(409, 'stale_campaign', 'PATCH', path, { revision, name: 'Lost update' });
  view = await ok('PATCH', path, {
    revision: view.revision,
    startsOn: date(-9),
    endsOn: date(-2),
  });
  assert.equal(view.state, 'ended', 'its last day has passed');
  await refused(422, 'validation_failed', 'POST', `${path}/start`);
  view = await ok('PATCH', path, { revision: view.revision, endsOn: date(2) });
  assert.equal(view.state, 'active', 'a later last day brings it back');
  view = await ok('POST', `${path}/end`);
  assert.equal(view.state, 'ended');
  view = await ok('PATCH', path, { revision: view.revision, endsOn: date(9) });
  assert.equal(view.state, 'ended', 'someone ended it, so dates alone don’t restart it');
  view = await ok('POST', `${path}/start`);
  assert.equal(view.state, 'active');
  assert.equal(view.startedAt, startedAt, 'when it first started stays');

  await ok('POST', `${path}/archive`);
  for (const [method, sub, body] of [
    ['PATCH', '', { revision: 99, name: 'No' }],
    ['POST', '/start'],
    ['POST', '/end'],
    ['POST', '/names', { name: 'no' }],
    ['PUT', '/budget', { revision: 99, amount: 5, currency: 'NGN' }],
  ]) {
    await refused(409, 'campaign_archived', method, `${path}${sub}`, body);
  }
  // Restored later than its last day, it is what its dates say now.
  await db.campaigns.updateOne({ _id: id }, { $set: { endsOn: date(-1) } });
  view = await ok('POST', `${path}/restore`);
  assert.equal(view.state, 'ended');

  const actions = (await db.auditEvents.find({ orgId, 'resource.id': id }).toArray()).map(
    ({ action }) => action,
  );
  assert.equal(actions.filter((action) => action === 'campaign.started').length, 2);
  assert.equal(actions.filter((action) => action === 'campaign.archived').length, 1);
});

test('creating twice with one key makes one campaign, and lists filter, sort and page', async (context) => {
  const { campaign, ok, db, orgId, ownerId } = await startCampaigns(context);
  const operationId = randomUUID();
  const [one, two] = await Promise.all([campaign({ operationId }), campaign({ operationId })]);
  assert.equal(one, two);
  assert.equal(await db.campaigns.countDocuments({ orgId }), 1);

  const summer = await campaign({
    name: 'Été à Lagos',
    ownerId,
    startsOn: '2026-06-01',
    endsOn: '2026-06-30',
  });
  const open = await campaign({ name: 'Newsletter', startsOn: '2026-07-01' });
  await ok('POST', `/campaigns/${one}/archive`);
  const names = async (query) => (await ok('GET', `/campaigns?${query}`)).items.map(({ id }) => id);
  assert.deepEqual(await names('sort=name&direction=asc'), [summer, open]);
  assert.deepEqual(await names('q=ete'), [summer], 'accents don’t matter');
  assert.deepEqual(await names('state=archived'), [one]);
  assert.equal((await names('state=all')).length, 3);
  assert.deepEqual(await names('owner=me'), [summer]);
  assert.deepEqual(await names('owner=none'), [open]);
  assert.deepEqual(await names('from=2026-06-30&to=2026-06-30'), [summer]);
  assert.deepEqual(await names('from=2027-01-01&to=2027-02-01'), [open], 'without an end');
  const page = await ok('GET', '/campaigns?pageSize=1&page=2&sort=name&direction=asc');
  assert.deepEqual([page.total, page.items.length, page.items[0].id], [2, 1, open]);
});

test('budgets are hidden and refused field by field without their own permission', async (context) => {
  const { campaign, ok, call, refused, setMember, member, performance, db, orgId, send } =
    await startCampaigns(context);
  const id = await campaign({
    name: 'Secret budget',
    budget: { amount: 5_000_050, currency: 'NGN' },
  });
  await ok('POST', `/campaigns/${id}/expenses`, {
    amount: 1_234_500,
    date: date(),
    description: 'Synthetic boost',
    operationId: randomUUID(),
  });
  const fetchFile = (ticket, cookie) =>
    send('/api/v1/exports/download', {
      body: { ticket },
      host: '127.0.0.1:5173',
      headers: { Origin: 'http://127.0.0.1:5173', Cookie: cookie },
    });
  const download = async (cookie) =>
    fetchFile((await ok('POST', '/campaign-exports', {}, cookie)).ticket, cookie);

  await setMember({ campaignAccess: ['campaigns.read', 'campaigns.manage'] });
  const secrets = /5000050|1234500|NGN|Synthetic boost|50000|12345/;
  for (const path of [
    '/campaigns',
    `/campaigns/${id}`,
    `/campaigns/${id}/performance?days=7`,
    `/campaigns/${id}/assets?days=7`,
  ]) {
    const answer = await call('GET', path, undefined, member);
    assert.equal(answer.status, 200);
    assert.doesNotMatch(JSON.stringify(answer.body), secrets, path);
  }
  assert.equal((await performance(id, 'days=7', member)).costs, null);
  await refused(
    403,
    'forbidden',
    'POST',
    '/campaigns',
    { name: 'Sneaky', budget: { amount: 1, currency: 'NGN' }, operationId: randomUUID() },
    member,
  );
  assert.equal(await db.campaigns.countDocuments({ orgId, name: 'Sneaky' }), 0);
  // A budget slipped into an ordinary change isn't ignored in silence.
  await refused(
    422,
    'validation_failed',
    'PATCH',
    `/campaigns/${id}`,
    { revision: 0, budget: 1 },
    member,
  );
  await refused(
    403,
    'forbidden',
    'PUT',
    `/campaigns/${id}/budget`,
    { revision: 0, amount: 1 },
    member,
  );
  await refused(403, 'forbidden', 'GET', `/campaigns/${id}/expenses`, undefined, member);
  const plain = await download(member);
  assert.match(plain.body, /Secret budget/);
  assert.doesNotMatch(plain.body, /Budget"|Spent|Currency|50000\.50/);

  await setMember({ campaignAccess: ['campaigns.read', 'campaigns.budget.read'] });
  const seen = await ok('GET', `/campaigns/${id}`, undefined, member);
  assert.deepEqual(seen.money, {
    currency: { code: 'NGN', digits: 2 },
    budget: 5_000_050,
    spent: 1_234_500,
    remaining: 3_765_550,
  });
  await refused(
    403,
    'forbidden',
    'POST',
    `/campaigns/${id}/expenses`,
    { amount: 5, date: date(), operationId: randomUUID() },
    member,
  );
  assert.match((await download(member)).body, /"NGN","50000\.50","12345\.00"/);

  // What was allowed when a file was asked for is checked again when it is made.
  const { ticket } = await ok('POST', '/campaign-exports', {}, member);
  await setMember({ campaignAccess: ['campaigns.read'] });
  const late = await fetchFile(ticket, member);
  assert.match(late.body, /Secret budget/);
  assert.doesNotMatch(late.body, /50000\.50/);

  await setMember({ campaignAccess: [] });
  for (const path of ['/campaigns', `/campaigns/${id}`, '/campaigns/options', '/campaign-links']) {
    await refused(403, 'forbidden', 'GET', path, undefined, member);
  }
  const audited = JSON.stringify(await db.auditEvents.find({ orgId }).toArray());
  assert.doesNotMatch(audited, /5000050|1234500|Synthetic boost/, 'the trail has no amounts');
});

test('money is in a currency someone chose, never one Nithly assumed', async (context) => {
  const { campaign, ok, refused, setMember, member, db, orgId } = await startCampaigns(context);
  const currencyOf = async () => (await db.organizations.findOne({ _id: orgId })).currency;
  const id = await campaign();
  assert.equal((await ok('GET', '/campaigns/options')).currency, null);
  await refused(422, 'validation_failed', 'PUT', `/campaigns/${id}/budget`, {
    revision: 0,
    amount: 100,
  });
  await refused(422, 'validation_failed', 'PUT', `/campaigns/${id}/budget`, {
    revision: 0,
    amount: 100,
    currency: 'ZZZ',
  });

  // Someone who can't change the workspace settles it for their campaign only.
  await setMember({
    campaignAccess: [
      'campaigns.read',
      'campaigns.manage',
      'campaigns.budget.read',
      'campaigns.budget.manage',
    ],
  });
  const shillings = await ok(
    'PUT',
    `/campaigns/${id}/budget`,
    { revision: 0, amount: 100, currency: 'UGX' },
    member,
  );
  assert.deepEqual(shillings.money.currency, { code: 'UGX', digits: 0 });
  assert.equal(await currencyOf(), undefined);

  const second = await campaign();
  await ok('PUT', `/campaigns/${second}/budget`, { revision: 0, amount: 100, currency: 'NGN' });
  assert.deepEqual(await currencyOf(), { code: 'NGN', digits: 2 });
  // The workspace's change later leaves amounts already recorded in what they were.
  await ok('PUT', '/reporting-settings', { reportingTimeZone: 'UTC', currency: 'KES' });
  const cleared = await ok('PUT', `/campaigns/${second}/budget`, { revision: 1, amount: null });
  assert.deepEqual(cleared.money, {
    currency: { code: 'NGN', digits: 2 },
    budget: null,
    spent: 0,
    remaining: null,
  });
  await refused(422, 'validation_failed', 'PUT', `/campaigns/${second}/budget`, {
    revision: 2,
    amount: 1,
    currency: 'KES',
  });
  const third = await campaign({ budget: { amount: 7 } });
  assert.equal((await ok('GET', `/campaigns/${third}`)).money.currency.code, 'KES');
});

test('expenses are added once, changed, removed and summed', async (context) => {
  const { campaign, ok, refused, call } = await startCampaigns(context);
  const id = await campaign({ budget: { amount: 1_000, currency: 'NGN' } });
  const path = `/campaigns/${id}/expenses`;
  const input = { amount: 700, date: date(-1), channel: 'facebook', operationId: randomUUID() };
  const [one, two] = await Promise.all([ok('POST', path, input), ok('POST', path, input)]);
  assert.equal(one.id, two.id, 'a retry adds nothing');
  await ok('POST', path, { amount: 600, date: date(), operationId: randomUUID() });
  let list = await ok('GET', path);
  assert.deepEqual([list.total, list.money.spent, list.money.remaining], [2, 1_300, -300]);
  await ok('PATCH', `${path}/${one.id}`, { amount: 100, channel: null });
  list = await ok('GET', path);
  assert.equal(list.money.spent, 700);
  assert.equal(list.items.find((item) => item.id === one.id).channel, null);
  await ok('DELETE', `${path}/${one.id}`);
  await refused(404, 'not_found', 'DELETE', `${path}/${one.id}`);
  for (const amount of [0, -5, 1.5, 10 ** 13]) {
    const answer = await call('POST', path, { amount, date: date(), operationId: randomUUID() });
    assert.equal(answer.status, 422, `${amount}`);
  }
});

test('a campaign name belongs to one campaign, however many claim it at once', async (context) => {
  const { campaign, ok, call, refused, db, orgId, visit, respond } = await startCampaigns(context);
  const [one, two] = [await campaign(), await campaign({ name: 'Other' })];
  await visit({ source: 'instagram', campaign: 'Old_Promo' });
  await respond('past@example.test', await visit({ source: 'x', campaign: 'old_promo' }));
  await visit({ source: 'x', campaign: 'only-a-test' }, { where: 'development' });

  const unclaimed = await ok('GET', '/campaign-names/unclaimed');
  assert.deepEqual(
    unclaimed.items.map(({ name, results }) => [name, results.visits, results.conversions]),
    [['old_promo', 2, 1]],
    'visits from the earlier test mode never appear',
  );
  assert.deepEqual((await ok('GET', '/campaign-names/unclaimed?q=PROMO')).items.length, 1);
  assert.deepEqual((await ok('GET', '/campaign-names/unclaimed?q=.*')).items, []);

  const claims = await Promise.all(
    [one, two, one, two].map((id) =>
      call('POST', `/campaigns/${id}/names`, { name: 'OLD_promo ' }),
    ),
  );
  const stored = await db.campaignNames.find({ orgId, name: 'old_promo' }).toArray();
  assert.equal(stored.length, 1);
  for (const { status, body } of claims) {
    assert.ok(status === 201 || (status === 409 && body.code === 'campaign_name_taken'), status);
  }
  const winner = stored[0].campaignId;
  const listed = (await ok('GET', '/campaigns')).items;
  assert.equal(listed.find(({ id }) => id === winner).results.visits, 2, 'past results at once');

  const preview = await ok('POST', '/campaign-names/preview', {
    names: ['Old_Promo', 'someone@example.test', 'fresh'],
  });
  assert.deepEqual(
    preview.items.map(({ name, problem, results }) => [name, problem, results.visits]),
    [
      ['old_promo', 'claimed', 2],
      ['', 'unusable', 0],
      ['fresh', null, 0],
    ],
  );
  assert.equal(preview.items[0].claimedBy.id, winner);
  await refused(422, 'validation_failed', 'POST', `/campaigns/${one}/names`, {
    name: 'someone@example.test',
  });

  await ok('DELETE', `/campaigns/${winner}/names/${stored[0]._id}`);
  const after = (await ok('GET', '/campaigns')).items.find(({ id }) => id === winner);
  assert.deepEqual(after.results, { visits: 0, conversions: 0, newContacts: 0 });
  assert.equal(await db.conversions.countDocuments({ orgId }), 1, 'nothing recorded changed');
});

test('tracking links lead to verified pages and published forms, with tags that never change', async (context) => {
  const { campaign, link, linkInput, ok, refused, call, site, db, orgId, publicId } =
    await startCampaigns(context);
  assert.equal(publicId, undefined);
  const id = await campaign({ name: 'Côte d’Ivoire launch!' });
  const made = await link(id);
  assert.deepEqual(made.tags, {
    source: 'whatsapp',
    medium: 'social',
    campaign: 'cote-d-ivoire-launch',
    content: null,
    term: null,
  });
  const url = new URL(made.url);
  assert.ok(url.pathname.endsWith(site.publicId));
  assert.equal(url.searchParams.get('utm_campaign'), 'cote-d-ivoire-launch');
  const detail = await ok('GET', `/campaigns/${id}`);
  assert.deepEqual(
    detail.names.map(({ name, linked }) => [name, linked]),
    [['cote-d-ivoire-launch', true]],
  );
  await refused(409, 'conflict', 'DELETE', `/campaigns/${id}/names/${detail.names[0].id}`);

  // The same five tags are one link, however many ask at once.
  const same = { tags: { content: 'banner' } };
  const answers = await Promise.all(
    [1, 2, 3].map(() => call('POST', '/campaign-links', linkInput(id, same))),
  );
  assert.equal(await db.campaignLinks.countDocuments({ orgId, 'tags.content': 'banner' }), 1);
  assert.deepEqual(answers.map(({ status }) => status).sort(), [201, 409, 409]);
  assert.ok(
    answers.every(({ status, body }) => status === 201 || body.code === 'campaign_link_exists'),
  );
  const input = linkInput(id, { tags: { content: 'retry' } });
  const [first, retry] = [
    await ok('POST', '/campaign-links', input),
    await ok('POST', '/campaign-links', input),
  ];
  assert.equal(first.id, retry.id);

  const other = await campaign({ name: 'Other' });
  await refused(
    409,
    'campaign_name_taken',
    'POST',
    '/campaign-links',
    linkInput(other, { tags: { campaign: 'cote-d-ivoire-launch', content: 'z' } }),
  );
  assert.equal((await link(await campaign({ name: '???' }))).tags.campaign, 'campaign');

  const page = (address) => ({ destination: { type: 'page', url: address } });
  const host = `https://${site.hostname}`;
  const good = await link(id, {
    ...page(`${host}/offers?size=large#top`),
    tags: { content: 'page' },
  });
  assert.equal(
    good.url,
    `${host}/offers?size=large&utm_source=whatsapp&utm_medium=social&utm_campaign=cote-d-ivoire-launch&utm_content=page#top`,
  );
  for (const address of [
    'https://elsewhere.example.test/',
    `http://${site.hostname}/`,
    `https://user:pass@${site.hostname}/`,
    `https://${site.hostname}:8443/`,
    `${host}/?UTM_source=x`,
    `${host}/?to=someone%40example.test`,
    `${host}/#+234%20801%20234%205678`,
  ]) {
    await refused(
      422,
      'validation_failed',
      'POST',
      '/campaign-links',
      linkInput(id, { ...page(address), tags: { content: 'bad' } }),
    );
  }
  for (const tags of [{ source: 'a/b' }, { content: 'someone@example.test' }, { term: 'x  y' }]) {
    await refused(422, 'validation_failed', 'POST', '/campaign-links', linkInput(id, { tags }));
  }
  await db.forms.updateOne({ _id: site.formId }, { $set: { status: 'archived' } });
  await refused(
    422,
    'validation_failed',
    'POST',
    '/campaign-links',
    linkInput(id, { tags: { content: 'gone' } }),
  );

  await refused(422, 'validation_failed', 'PATCH', `/campaign-links/${good.id}`, {
    tags: { source: 'x' },
  });
  const renamed = await ok('PATCH', `/campaign-links/${good.id}`, {
    name: 'Offer page',
    archived: true,
  });
  assert.equal(renamed.name, 'Offer page');
  assert.ok(renamed.archivedAt);
  assert.deepEqual(renamed.tags, good.tags);
  const active = await ok('GET', `/campaign-links?campaignId=${id}`);
  assert.ok(!active.items.some((item) => item.id === good.id));
  assert.equal((await ok('GET', '/campaign-links?state=archived')).total, 1);
  assert.equal((await ok('GET', '/campaign-links?q=BANNER')).total, 1);
});

test('a name with results isn’t taken for a new campaign without asking', async (context) => {
  const { campaign, link, visit } = await startCampaigns(context);
  await visit({ source: 'x', campaign: 'december-sale' });
  assert.equal((await link(await campaign())).tags.campaign, 'december-sale-2');
});

test('page addresses are read strictly, and tags follow what the address had', () => {
  const hosts = new Set(['shop.example.test']);
  assert.equal(pageProblem('https://shop.example.test/a?b=c', hosts), null);
  assert.ok(pageProblem('shop.example.test', hosts));
  assert.ok(pageProblem('javascript:alert(1)', hosts));
  assert.ok(pageProblem('https://sub.shop.example.test/', hosts), 'only the verified name itself');
  assert.equal(
    taggedUrl('https://shop.example.test/?q=a%20b', {
      source: 'été',
      medium: 'social',
      campaign: 'a b',
      content: null,
      term: null,
    }),
    'https://shop.example.test/?q=a+b&utm_source=%C3%A9t%C3%A9&utm_medium=social&utm_campaign=a+b',
  );
});

test('an owner can see campaigns, and stops owning them when they leave', async (context) => {
  const { campaign, ok, refused, setMember, settle, db, orgId } = await startCampaigns(context);
  const membership = await db.memberships.findOne({ orgId, role: 'member' });
  await setMember({ campaignAccess: [] });
  await refused(422, 'validation_failed', 'POST', '/campaigns', {
    name: 'Unseen',
    ownerId: membership.userId,
    operationId: randomUUID(),
  });
  await setMember({ campaignAccess: ['campaigns.read'] });
  const id = await campaign({ ownerId: membership.userId });
  assert.equal((await ok('GET', `/campaigns/${id}`)).owner.id, membership.userId);
  await ok('DELETE', `/members/${membership._id}`);
  await settle([campaignUnassignJob]);
  assert.equal((await ok('GET', `/campaigns/${id}`)).owner, null);
});
