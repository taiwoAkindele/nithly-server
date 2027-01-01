/**
 * How long campaign pages take with a lot recorded, measured on this machine. Not part of the test
 * suite:
 *
 *   pnpm build && MONGODB_URI=<disposable replica set on this machine> node test/campaign-capacity.mjs
 *
 * Like test/capacity.mjs, it works in a throwaway database that it removes, with synthetic records
 * only. Results and how to read them: docs/performance.md.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { campaignCollectionIndexes } from '../dist/migrations/0010-campaign-indexes.js';
import { appOrigin } from './api-fixture.mjs';
import { startCampaigns } from './campaigns-fixture.mjs';

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
}
const campaigns = Number(process.env.CAPACITY_CAMPAIGNS ?? 1_000);
const conversions = Number(process.env.CAPACITY_CONVERSIONS ?? 100_000);
const visits = Number(process.env.CAPACITY_VISITS ?? 300_000);
/** Other workspaces' records with the same campaign names, which must cost this one nothing. */
const neighbours = Number(process.env.CAPACITY_NEIGHBOURS ?? 4);
const database = `nithly_capacity_${randomUUID().slice(0, 8)}`;
const print = (text) => process.stdout.write(`${text}\n`);
const day = 86_400_000;
const now = Date.now();

const closers = [];
const fixture = await startCampaigns(
  { after: (close) => closers.push(close) },
  { MONGODB_DATABASE: database },
);
const { db, ok, orgId } = fixture;
try {
  // One real visit, response and contact give the shape every copy has.
  const utm = { source: 'whatsapp', medium: 'social', campaign: 'name-0' };
  const session = await fixture.visit(utm);
  await fixture.respond('template@example.test', session);
  await fixture.settle();
  const visit = await db.analyticsSessions.findOne({ orgId });
  const conversion = await db.conversions.findOne({ orgId });
  const entry = await db.contactActivity.findOne({ orgId, converting: { $exists: true } });
  const contact = await db.contacts.findOne({ orgId });
  const first = await fixture.campaign({ name: 'Campaign 0' });
  await ok('POST', `/campaigns/${first}/names`, { name: 'name-0' });
  const campaign = await db.campaigns.findOne({ _id: first });
  const name = await db.campaignNames.findOne({ campaignId: first });

  const fill = async (collection, count, make) => {
    for (let from = 0; from < count; from += 10_000) {
      const size = Math.min(10_000, count - from);
      await db.collection(collection).insertMany(
        Array.from({ length: size }, (_, offset) => make(from + offset)),
        { ordered: false },
      );
    }
  };
  // A quarter of everything belongs to one busy campaign; the rest is spread over all of them.
  const nameOf = (index) => `name-${index % 4 === 0 ? 0 : index % campaigns}`;
  const at = (index) => new Date(now - (index % 365) * day - (index % 80_000));
  const others = Array.from({ length: campaigns - 1 }, (_, index) => ({
    id: randomUUID(),
    index: index + 1,
  }));
  await db.campaigns.insertMany(
    others.map(({ id, index }) => ({
      ...campaign,
      _id: id,
      name: `Campaign ${index}`,
      operationId: randomUUID(),
      createdAt: new Date(now - index * 60_000),
    })),
  );
  await db.campaignNames.insertMany(
    others.map(({ id, index }) => ({
      ...name,
      _id: randomUUID(),
      campaignId: id,
      name: `name-${index}`,
    })),
  );
  const people = conversions;
  const ids = Array.from({ length: people }, () => randomUUID());
  const touch = (given, index) => ({ ...given, utm: { ...given.utm, campaign: nameOf(index) } });
  const strangers = Array.from({ length: neighbours }, () => randomUUID());
  const whose = (index) => strangers[index % strangers.length];
  const filled = performance.now();
  await Promise.all([
    neighbours > 0 &&
      fill('analytics_sessions', visits / 2, (index) => ({
        ...visit,
        _id: randomUUID(),
        orgId: whose(index),
        environmentId: whose(index),
        sessionId: randomBytes(32).toString('hex'),
        handle: randomBytes(32).toString('hex'),
        visitorId: randomBytes(32).toString('hex'),
        startedAt: at(index),
        utm: { ...visit.utm, campaign: nameOf(index) },
      })),
    neighbours > 0 &&
      fill('conversions', conversions / 2, (index) => ({
        ...conversion,
        _id: randomUUID(),
        orgId: whose(index),
        submissionId: randomUUID(),
        occurredAt: at(index),
        attribution: {
          ...conversion.attribution,
          converting: touch(conversion.attribution.converting, index),
        },
      })),
    fill('analytics_sessions', visits, (index) => ({
      ...visit,
      _id: randomUUID(),
      sessionId: randomBytes(32).toString('hex'),
      handle: randomBytes(32).toString('hex'),
      visitorId: randomBytes(32).toString('hex'),
      startedAt: at(index),
      lastSeenAt: at(index),
      converted: index % 20 === 0,
      acceptedResponses: index % 20 === 0 ? 1 : 0,
      utm: { ...visit.utm, campaign: nameOf(index) },
    })),
    fill('conversions', conversions, (index) => ({
      ...conversion,
      _id: randomUUID(),
      submissionId: randomUUID(),
      occurredAt: at(index),
      attribution: {
        ...conversion.attribution,
        first: touch(conversion.attribution.first, index),
        converting: touch(conversion.attribution.converting, index),
      },
    })),
    fill('contacts', people, (index) => ({
      ...contact,
      _id: ids[index],
      email: `person${index}@example.test`,
    })),
    fill('contact_activity', people, (index) => ({
      ...entry,
      _id: randomUUID(),
      contactId: ids[index],
      submissionId: randomUUID(),
      at: at(index),
      first: { ...entry.first, campaign: nameOf(index) },
      converting: { ...entry.converting, campaign: nameOf(index) },
    })),
  ]);
  print(
    `${campaigns} campaigns, ${visits} visits, ${conversions} conversions and contacts, and half as many again in ${neighbours} other workspaces, made in ` +
      `${((performance.now() - filled) / 1000).toFixed(0)} s. Milliseconds, 20 requests each:`,
  );

  const timed = async (label, request, runs = 20) => {
    const times = [];
    let answer;
    for (let run = 0; run < runs; run += 1) {
      const from = performance.now();
      answer = await request(run);
      times.push(performance.now() - from);
    }
    times.sort((one, other) => one - other);
    const point = (share) => times[Math.floor(share * (times.length - 1))].toFixed(0).padStart(5);
    print(`  ${label.padEnd(44)} median ${point(0.5)}  p95 ${point(0.95)}`);
    return answer;
  };
  const small = others[500 % others.length].id;
  await timed('campaign list, first page', () => ok('GET', '/campaigns'));
  await timed('campaign list, page 50', () => ok('GET', '/campaigns?page=50'));
  await timed('busy campaign, last 30 days', () => fixture.performance(first, 'days=30'));
  await timed('busy campaign, everything', () => fixture.performance(first, 'all=true'));
  await timed('ordinary campaign, everything', () => fixture.performance(small, 'all=true'));
  await timed('busy campaign’s contacts, last 30 days', () =>
    ok('POST', '/contacts/search', { campaign: { id: first, model: 'converting', days: 30 } }),
  );
  await timed('busy campaign’s contacts, ever', () =>
    ok('POST', '/contacts/search', { campaign: { id: first, model: 'converting' } }),
  );
  await timed('its new contacts, ever', () =>
    ok('POST', '/contacts/search', {
      campaign: { id: first, model: 'converting', contact: 'new' },
    }),
  );
  await timed('Reports: traffic, last year', () => ok('GET', '/reports/traffic?days=366'), 5);
  await timed(
    'Reports: traffic of the busy campaign, year',
    () => ok('GET', `/reports/traffic?days=366&campaignId=${first}`),
    5,
  );
  await timed(
    'export of every campaign',
    async () => {
      const { ticket } = await ok('POST', '/campaign-exports', {});
      const file = await fixture.send('/api/v1/exports/download', {
        body: { ticket },
        host: new URL(appOrigin).host,
        headers: { Origin: appOrigin, Cookie: fixture.owner },
      });
      const rows = file.body.trim().split('\n').length - 1;
      if (file.status !== 200 || rows !== campaigns) {
        throw new Error(`export: ${rows} rows`);
      }
    },
    3,
  );
  await timed('names nobody claimed', () => ok('GET', '/campaign-names/unclaimed'), 5);

  // Sending a form writes to the indexes campaigns added: the same with and without them.
  const samples = { with: [], without: [] };
  const send = async (kind, count) => {
    for (let index = 0; index < count; index += 1) {
      const from = performance.now();
      await fixture.respond(`${kind}${randomUUID().slice(0, 8)}@example.test`, session);
      samples[kind].push(performance.now() - from);
    }
  };
  await send('with', 10);
  samples.with.length = 0;
  await send('with', 60);
  for (const collection of ['analytics_sessions', 'conversions', 'contact_activity']) {
    for (const [keys, options] of campaignCollectionIndexes[collection]) {
      await db.collection(collection).dropIndex(options.name ?? keys);
    }
  }
  await send('without', 60);
  for (const [kind, times] of Object.entries(samples)) {
    times.sort((one, other) => one - other);
    print(
      `  sending a form ${kind.padEnd(7)} the new indexes      ` +
        `median ${times[30].toFixed(1)}  p95 ${times[56].toFixed(1)}`,
    );
  }
} finally {
  await Promise.all(closers.map((close) => close()));
  const client = new MongoClient(uri);
  await client.db(database).dropDatabase();
  await client.close();
}
