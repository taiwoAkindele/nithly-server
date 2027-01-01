import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  hidesSomething,
  normalisePath,
  pathRules,
  samePath,
} from '../dist/modules/analytics/path-rules.js';
import { AddressCleanup } from '../dist/modules/reports/address-cleanup.js';
import { start } from './consent-fixture.mjs';
import { digest, formReference, message, ref } from './visits.mjs';

/** Page addresses keep what names a page and nothing that names a person or lets somebody in. */
const addresses = {
  'a secret hides everything after it, wherever it stands': [
    ['/reset/abc', '/reset/:id'],
    ['/reset/abc/def/ghi', '/reset/:id'],
    ['/en/account/verify/short/next', '/en/account/:id/:id'],
    ['/confirm/ada/obi', '/confirm/:id'],
    ['/invite/Zk3/lagos', '/invite/:id'],
    ['/token/x', '/token/:id'],
    ['/reset-password/abc', '/reset-password/:id'],
    ['/resetPassword/abc', '/resetPassword/:id'],
    ['/RESET/abc', '/RESET/:id'],
    ['/accept-invite/abc', '/accept-invite/:id'],
    ['/verify_email/abc', '/verify_email/:id'],
    ['/reset.php/abc', '/reset.php/:id'],
    ['/%72eset/abc', '/reset/:id'],
    ['/%2572eset/abc', '/reset/:id'],
    ['/ｒｅｓｅｔ/abc', '/ｒｅｓｅｔ/:id'],
    ['/reset%2Fabc', '/reset/:id'],
    ['/reset%252Fabc', '/reset/:id'],
    ['//reset//abc//', '/reset/:id'],
    ['/reset', '/reset'],
    ['/reset/', '/reset'],
  ],
  'a person’s page hides who it is, and not what it is': [
    ['/customers/ada-obi', '/customers/:id'],
    ['/customers/ada-obi/notes', '/customers/:id/notes'],
    ['/orders/A12/track', '/orders/:id/track'],
    ['/order-10452', '/:id'],
    ['/my-account/ada', '/my-account/:id'],
    ['/customer-service/opening-hours', '/customer-service/opening-hours'],
    ['/customersuccess/stories', '/customersuccess/stories'],
  ],
  'details of people and codes go wherever they are': [
    ['/hello/ada@example.test', '/hello/:id'],
    ['/hello/ada%40example.test', '/hello/:id'],
    ['/hello/ada%2540example.test', '/hello/:id'],
    ['/hello/ada＠example.test', '/hello/:id'],
    ['/call/0803 123 4567', '/call/:id'],
    ['/call/0803%20123%204567', '/call/:id'],
    ['/call/٠٨٠٣١٢٣٤٥٦٧', '/call/:id'],
    ['/p/12', '/p/:id'],
    ['/t/3f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', '/t/:id'],
    ['/go/eyJhbGciOiJIUzI1NiJ9', '/go/:id'],
    ['/2026/january/news', '/2026/january/news'],
  ],
  'nothing after a question mark, a hash or a semicolon stays, encoded or not': [
    ['/offers?email=ada@example.test', '/offers'],
    ['/offers#ada', '/offers'],
    ['/offers;jsessionid=ABC', '/offers'],
    ['/offers%3Femail=ada', '/offers'],
    ['/offers%23ada/more', '/offers'],
    ['/offers%253Femail=ada', '/offers'],
  ],
  'what can’t be read isn’t kept, or what comes after it': [
    ['/a/%E0%A4%A/b', '/a/:id'],
    ['/a/%FF/ada', '/a/:id'],
    ['/a/%2525252525252541/ada', '/a/:id'],
    ['/a/../b', '/a/:id/b'],
    ['/a/b\u0000c', '/a/:id'],
    ['/a/<script>', '/a/:id'],
    ['/50%-off', '/50%-off'],
  ],
  'pages keep their names in any language, and their capital letters': [
    ['/Offers/Summer', '/Offers/Summer'],
    ['/pricing/', '/pricing'],
    ['/blog/how-to-grow-a-small-business-in-lagos', '/blog/how-to-grow-a-small-business-in-lagos'],
    ['/ọjà/ẹ̀dinwó-ọdún', '/ọjà/ẹ̀dinwó-ọdún'],
    ['/%E1%BB%8Dj%C3%A0', '/ọjà'],
    ['/ahịa/ọnụ-ahịa-ọhụrụ', '/ahịa/ọnụ-ahịa-ọhụrụ'],
    ['/kasuwa/rangwamen-ƙarshen-shekara', '/kasuwa/rangwamen-ƙarshen-shekara'],
    ['/fr/événements/été', '/fr/événements/été'],
    ['/ar/عروض-رمضان', '/ar/عروض-رمضان'],
    ['/am/የገና-ቅናሽ', '/am/የገና-ቅናሽ'],
  ],
};
for (const [name, cases] of Object.entries(addresses)) {
  test(`page addresses: ${name}`, () => {
    for (const [raw, kept] of cases) {
      assert.equal(normalisePath(raw), kept.normalize('NFC'), raw);
      assert.equal(normalisePath(kept), kept.normalize('NFC'), `${kept} cleaned again`);
    }
  });
}

test('whatever it is given, cleaning is finished after one time and never longer than allowed', () => {
  const pieces = ['/', '%', '%2F', '%25', '%3F', ':id', 'reset', 'customers', 'Ọjà', 'é', 'عروض'];
  pieces.push('a', '-', '_', ' ', '2026', '12', '@', ';', '\\', '..', '%C3', '%A9', '😀', '\u202e');
  const bytes = randomBytes(200_000);
  let at = 0;
  const next = (most) => bytes[at++ % bytes.length] % most;
  const rules = pathRules(['/customers', '/Ọjà/a']);
  for (let round = 0; round < 10_000; round += 1) {
    const raw = `/${Array.from({ length: 1 + next(14) }, () => pieces[next(pieces.length)]).join('')}`;
    for (const own of [[], rules]) {
      const once = normalisePath(raw, own);
      assert.equal(normalisePath(once, own), once, JSON.stringify(raw));
      assert.ok(once.length <= 200 && !/[?#;@]/.test(once), JSON.stringify(raw));
    }
  }
});

test('a website’s own rule hides what follows whole parts of an address only', () => {
  const rules = pathRules(['/staff', '/customers/:id/notes']);
  for (const [raw, kept] of [
    ['/staff/ada/2026', '/staff/:id'],
    ['/Staff/ada', '/Staff/:id'],
    ['/staff%2Fada', '/staff/:id'],
    ['/staff/', '/staff'],
    ['/staff', '/staff'],
    ['/staff-area/opening', '/staff-area/opening'],
    ['/en/staff/ada', '/en/staff/ada'],
    ['/customers/ada/notes/first', '/customers/:id/notes/:id'],
  ]) {
    assert.equal(normalisePath(raw, rules), kept, raw);
    assert.equal(normalisePath(kept, rules), kept);
  }
  assert.ok(samePath('/Ọjà', '/ọjà'.normalize('NFD')));
  assert.ok(hidesSomething('/a/:id') && !hidesSomething('/a/id'));
});

const secrets = ['canary-reset-code', 'canary-member', 'canary-query', 'canary-hash', 'canary-ref'];
const visitWith = (kit, path, landingPath = path) => {
  const batch = message({
    path,
    start: { landingPath, referrer: 'www.google.com', utm: { source: 'whatsapp' } },
  });
  return kit.site.track(batch).then((answer) => ({ ...answer, ...batch }));
};
const change = (kit, action, path, cookie) =>
  kit.call(
    'PUT',
    `/websites/${kit.site.websiteId}/analytics/hidden-paths`,
    { action, path },
    cookie,
  );

test('a private first page counts as a visit, is linked to its response, and is kept nowhere', async (context) => {
  const kit = await start(context, { LOG_LEVEL: 'debug' });
  const { db, orgId, ok, logs, site } = kit;
  assert.equal((await change(kit, 'add', '/staff')).status, 200);
  const [reset, member] = [
    await visitWith(kit, `/reset/${secrets[0]}?next=${secrets[2]}#${secrets[3]}`),
    await visitWith(kit, `/staff/${secrets[1]}`),
  ];
  assert.deepEqual([reset.status, member.status], [204, 204]);
  const visit = await kit.visitOf(reset.session);
  assert.deepEqual([visit.landingPath, visit.pageViews], ['/reset/:id', 1]);
  assert.equal(
    reset.headers['access-control-allow-origin'],
    kit.own,
    'registered: the visitor can have it deleted',
  );
  const source = await kit.page(formReference(reset.session), { embedded: true });
  assert.equal(source.converting.landingPath, '/reset/:id');
  assert.equal((await kit.api(formReference(member.session))).converting.landingPath, '/staff/:id');
  // Everything that is wrong on purpose is answered and logged without the address.
  const broken = [
    { ...message({ path: `/reset/${secrets[0]}` }), sent: -1 },
    message({ path: `//${secrets[0]}@example.test:80/`, start: { landingPath: secrets[0] } }),
  ];
  const answers = [];
  for (const body of broken) {
    answers.push(await site.track(body));
  }
  answers.push(await change(kit, 'add', `reset/${secrets[0]}`));
  answers.push(await change(kit, 'add', `/x${secrets[0]}`.repeat(30)));
  const campaignId = await kit.campaign();
  const asset = { type: 'page', websiteId: site.websiteId, path: `/staff/${secrets[1]}` };
  answers.push(await kit.call('POST', `/campaigns/${campaignId}/assets`, asset));
  assert.deepEqual(
    answers.map(({ status }) => status),
    [204, 204, 422, 422, 422],
  );
  const pages = [
    `/websites/${site.websiteId}/analytics`,
    '/reports/traffic?days=7',
    '/reports/attribution?days=7',
    `/campaigns/${campaignId}/performance?days=7`,
  ];
  for (const path of pages) {
    answers.push(await ok('GET', path));
  }
  const everything = [];
  for (const { name } of await db.db.listCollections({}, { nameOnly: true }).toArray()) {
    const own = { $or: [{ orgId }, { orgId: { $exists: false } }] };
    everything.push(await db.db.collection(name).find(own).toArray());
  }
  const text = JSON.stringify([everything, answers, logs]);
  assert.ok(text.includes('/reset/:id'));
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('owners hide parts of addresses, see first what it does, and nobody else can', async (context) => {
  const kit = await start(context);
  const { db, orgId, site, ok, member, outsider } = kit;
  const campaignId = await kit.campaign();
  const page = (path) => ({ type: 'page', websiteId: site.websiteId, path });
  await ok('POST', `/campaigns/${campaignId}/assets`, page('/staff/welcome'));
  await ok('POST', `/campaigns/${campaignId}/assets`, page('/offers'));
  await visitWith(kit, '/staff/ada');
  await visitWith(kit, '/offers');
  const stored = async () => (await db.websites.findOne({ _id: site.websiteId })).hiddenPaths ?? [];

  const checked = await change(kit, 'check', '/staff/*');
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  const would = { recentPages: ['/staff/ada'], campaignPages: ['/staff/welcome'] };
  assert.deepEqual(checked.body, { path: '/staff', hiddenPaths: [], ...would });
  assert.deepEqual(await stored(), [], 'a check changes nothing');

  // Twice, in other letters, and all at once: one rule each.
  const added = await Promise.all(
    ['/staff', '/Staff/', '/staff', '/clients/ada/notes'].map((path) => change(kit, 'add', path)),
  );
  assert.deepEqual(
    added.map(({ status }) => status),
    [200, 200, 200, 200],
  );
  const rules = await stored();
  assert.equal(rules.length, 2, JSON.stringify(rules));
  assert.ok(rules.includes('/clients/:id/notes'), 'what a rule itself says is cleaned');
  assert.deepEqual((await ok('GET', `/websites/${site.websiteId}/analytics`)).hiddenPaths, rules);

  // From now on, and only what comes: the page stays on its campaign and counts no new visit.
  await visitWith(kit, '/staff/welcome');
  const paths = (await db.analyticsPageViews.find({ orgId }).toArray()).map(({ path }) => path);
  assert.deepEqual(paths.sort(), ['/offers', '/staff/:id', '/staff/ada']);
  const assets = await ok('GET', `/campaigns/${campaignId}/assets`);
  assert.deepEqual(
    assets.map(({ label, all }) => [label, all]),
    [
      ['/staff/welcome', 0],
      ['/offers', 1],
    ],
  );

  for (const path of ['/', 'staff', 'https://shop.example.test/staff', '/?a=b']) {
    assert.equal((await change(kit, 'add', path)).status, 422, path);
  }
  for (let index = rules.length; index < 20; index += 1) {
    assert.equal((await change(kit, 'add', `/area-${'abcdefghijklmnopqrst'[index]}`)).status, 200);
  }
  const full = await change(kit, 'add', '/one-more');
  assert.equal(full.status, 422);
  assert.match(full.body.message, /can have 20/);
  assert.equal((await change(kit, 'remove', '/STAFF')).status, 200);
  assert.equal((await stored()).length, 19);

  // A member may not, another workspace's owner finds nothing, and an older dashboard sees nothing new.
  const another = await kit.workspace();
  const before = await stored();
  assert.equal((await change(kit, 'add', '/x', member)).status, 403);
  assert.equal((await change(kit, 'check', '/x', member)).status, 403);
  assert.equal((await change(kit, 'add', '/x', outsider)).status, 404);
  assert.equal((await change(kit, 'add', '/x', another.owner)).status, 404);
  const foreign = await site.dashboard(
    `/api/v1/organizations/${another.orgId}/websites/${site.websiteId}/analytics/hidden-paths`,
    { method: 'PUT', body: { action: 'add', path: '/x' }, cookie: another.owner },
  );
  assert.equal(foreign.status, 404);
  assert.deepEqual(await stored(), before);
  const older = await kit.call(
    'GET',
    `/websites/${site.websiteId}/analytics`,
    undefined,
    undefined,
    1,
  );
  assert.equal('hiddenPaths' in older.body, false);
  assert.equal('missedDays' in older.body.environments[0], false);

  const audit = await db.auditEvents
    .find({ orgId, action: 'website.hidden_paths_changed' })
    .toArray();
  assert.equal(audit.length, 2 + 18 + 1, 'each change once');
  assert.ok(!/staff|clients|area-/.test(JSON.stringify(audit)), 'without the address');
  await db.websites.updateOne({ _id: site.websiteId }, { $set: { status: 'archived' } });
  assert.equal((await change(kit, 'remove', '/clients/ada/notes')).status, 409);
});

/** What an earlier release recorded: addresses it didn't clean, on everything that has one. */
const earlier = async (kit, websiteId = kit.site.websiteId) => {
  const { db, orgId } = kit;
  const session = await kit.visit({ source: 'whatsapp' }, { landingPath: '/pricing' });
  const submissionId = await kit.respond(`${randomUUID()}@example.test`, session);
  const visit = await kit.visitOf(session);
  const view = await db.analyticsPageViews.findOne({ sessionId: digest(session) });
  const old = ['/staff/ada-obi', '/staff/ben-eze', '/reset/abc', '/offers'];
  const own = { orgId, websiteId };
  await db.analyticsPageViews.insertMany(
    Array.from({ length: 1_200 }, (_, index) => ({
      ...{ ...view, ...own, _id: randomUUID(), eventId: ref() },
      path: old[index % old.length],
    })),
  );
  await db.analyticsSessions.insertMany(
    old.map((landingPath) => ({
      ...{ ...visit, ...own, _id: randomUUID(), sessionId: ref(), landingPath },
      handle: ref(),
    })),
  );
  const touched = {
    $set: {
      websiteId,
      'attribution.first.landingPath': '/staff/ada-obi',
      'attribution.converting.landingPath': '/offers',
    },
  };
  await db.submissions.updateOne({ _id: submissionId }, touched);
  await db.conversions.updateOne({ submissionId }, touched);
  return { submissionId };
};

test('earlier addresses are cleaned everywhere, and nothing is lost, doubled or counted otherwise', async (context) => {
  const kit = await start(context);
  const { app, db, orgId, site, ok } = kit;
  const other = await kit.website({ orgId, ownerId: kit.ownerId, owner: kit.owner });
  const { submissionId } = await earlier(kit);
  const untouched = await earlier(kit, other.websiteId);
  const campaigns = [await kit.campaign(), await kit.campaign({ name: 'Another' })];
  const asset = (campaignId, path, minutes) => ({
    ...{ _id: randomUUID(), orgId, campaignId, type: 'page', ref: `${site.websiteId}:${path}` },
    ...{ addedBy: kit.ownerId, addedAt: new Date(Date.UTC(2026, 0, 1, 0, minutes)) },
  });
  const assets = [
    asset(campaigns[0], '/staff/ben-eze', 2),
    asset(campaigns[0], '/staff/ada-obi', 1),
    asset(campaigns[0], '/offers', 3),
    asset(campaigns[1], '/staff/ada-obi', 4),
  ];
  await db.campaignAssets.insertMany(assets);
  // What each campaign says of its pages, and everything it counts apart from them.
  const pagesOf = async (campaignId) =>
    (await ok('GET', `/campaigns/${campaignId}/assets?days=7`)).map(
      ({ label, all, fromCampaign, availability }) => [
        label,
        all,
        fromCampaign,
        availability.state,
      ],
    );
  const resultsOf = async () =>
    Promise.all(
      campaigns.map(async (id) => {
        const { results, conversion, goals } = await kit.performance(id, 'days=7');
        return { results, conversion, goals };
      }),
    );
  const pagesBefore = await pagesOf(campaigns[1]);
  assert.ok(pagesBefore[0][1] > 0, 'its own visits');
  const resultsBefore = await resultsOf();
  await db.websites.updateOne({ _id: site.websiteId }, { $set: { hiddenPaths: ['/staff'] } });
  // Hidden from now on: what it had is its own, and the number no longer covers the whole time.
  assert.deepEqual(await pagesOf(campaigns[1]), [
    ['/staff/ada-obi', pagesBefore[0][1], pagesBefore[0][2], 'partial'],
  ]);
  const cleanup = app.get(AddressCleanup);
  const input = { orgId, websiteId: site.websiteId, operator: 'staff-1', reference: 'T-9' };
  const counted = async () => {
    const traffic = await ok('GET', '/reports/traffic?days=7');
    const { total, trackedConversions } = await ok('GET', '/reports/attribution?days=7');
    const { visitors, sessions, pageViews, conversion } = traffic;
    return { visitors, sessions, pageViews, conversion, total, trackedConversions };
  };
  const before = await counted();
  const dry = await cleanup.run({ ...input, apply: false });
  assert.deepEqual(
    Object.values(dry.found).map(({ changed }) => changed),
    [900, 3, 1, 1, 3],
  );
  assert.equal(await db.analyticsPageViews.countDocuments({ orgId, path: '/staff/ada-obi' }), 600);

  // Stopped in the middle, as by a lost connection, then run twice at once beside new visits.
  let stopped = false;
  const views = Object.getPrototypeOf(app.get(AddressCleanup).recorded.analytics);
  const { sessions } = views;
  views.sessions = function (scope) {
    if (!stopped) {
      stopped = true;
      throw new Error('synthetic interruption');
    }
    return sessions.call(this, scope);
  };
  await assert.rejects(cleanup.run({ ...input, apply: true }), /synthetic interruption/);
  views.sessions = sessions;
  // Three at a time: no more than a server takes of one website at once.
  const arriving = Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let count = 0; count < 10; count += 1) {
        await visitWith(kit, '/staff/late', '/staff/late');
      }
    }),
  );
  const runs = await Promise.allSettled([
    cleanup.run({ ...input, apply: true }),
    cleanup.run({ ...input, apply: true }),
  ]);
  await arriving;
  assert.ok(runs.some(({ status }) => status === 'fulfilled'));
  const again = await cleanup.run({ ...input, apply: true });
  assert.ok(
    Object.values(again.found).every(({ changed }) => changed === 0),
    'nothing is left to do',
  );
  assert.equal(again.remaining, 0);
  assert.deepEqual(again.rules, ['/staff']);

  const own = { orgId, websiteId: site.websiteId };
  for (const [name, field] of [
    ['analyticsPageViews', 'path'],
    ['analyticsSessions', 'landingPath'],
  ]) {
    const kept = await db[name].distinct(field, own);
    assert.ok(!/ada|ben|abc|late/.test(kept.join()), kept.join());
    assert.ok(
      (await db[name].distinct(field, { ...own, websiteId: other.websiteId })).includes(
        '/staff/ada-obi',
      ),
      'another website’s stay',
    );
  }
  const attribution = async (id) => [
    (await db.submissions.findOne({ _id: id })).attribution,
    (await db.conversions.findOne({ submissionId: id })).attribution,
  ];
  for (const { first, converting } of await attribution(submissionId)) {
    assert.deepEqual([first.landingPath, converting.landingPath], ['/staff/:id', '/offers']);
  }
  assert.equal((await attribution(untouched.submissionId))[0].first.landingPath, '/staff/ada-obi');

  // The two pages that became one are one, by its first record; each campaign keeps its own.
  const left = await db.campaignAssets.find({ orgId }).sort({ addedAt: 1 }).toArray();
  assert.deepEqual(
    left.map(({ _id, ref: kept }) => [_id, kept.split(':').slice(1).join(':')]),
    [
      [assets[1]._id, '/staff/:id'],
      [assets[2]._id, '/offers'],
      [assets[3]._id, '/staff/:id'],
    ],
  );
  // Every page under /staff has that address now. None of their visits is a campaign's for it, also
  // not those of people who came from elsewhere to pages that no campaign ever used.
  assert.ok(
    (await db.analyticsSessions.countDocuments({ ...own, landingPath: '/staff/:id' })) > 30,
  );
  assert.deepEqual(await pagesOf(campaigns[1]), [['/staff/:id', 0, 0, 'unavailable']]);
  assert.deepEqual((await pagesOf(campaigns[0]))[0], ['/staff/:id', 0, 0, 'unavailable']);
  assert.equal((await pagesOf(campaigns[0]))[1][0], '/offers');
  assert.deepEqual(await resultsOf(), resultsBefore, 'campaigns count by their links, as before');
  const after = await counted();
  const late = await db.analyticsSessions.countDocuments({
    ...own,
    pageViews: 1,
    startedAt: { $gte: new Date(Date.now() - 60_000) },
    referrerHost: 'google.com',
  });
  assert.equal(late, 30, 'every visit that came meanwhile is there');
  assert.deepEqual(after, {
    ...before,
    visitors: before.visitors + 30,
    sessions: before.sessions + 30,
    pageViews: before.pageViews + 30,
    conversion: { ...before.conversion, measured: before.conversion.measured + 30 },
  });
  const audit = await db.auditEvents
    .find({ orgId, action: 'website.recorded_paths_cleaned' })
    .toArray();
  assert.ok(audit.some(({ details }) => details.stage === 'started'));
  assert.ok(!/\/staff|ada-obi/.test(JSON.stringify(audit)));
});
