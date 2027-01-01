/**
 * Going back to the release before consented visits, and forward again, on one database. Not part
 * of the test suite:
 *
 *   MONGODB_URI=<disposable replica set on this machine> \
 *     node test/consent-drill.mjs <a built checkout of the release before migration 0018>
 *
 * Not across midnight UTC: reports compared before and after it cover different days.
 *
 * 1. The earlier release records visits and responses. One website's owner switches counting off.
 * 2. This version takes over: reports say the same, and visits count under the new rules.
 * 3. The earlier release comes back, as it was and again with ANALYTICS=off, while this version
 *    still runs beside it. Forms, contacts, campaigns and reports work. It must collect nothing
 *    and tie no response to a visit, whatever it is sent.
 * 4. This version goes on where it was, also with what was made meanwhile.
 * 5. A visitor's analytics are deleted, and a backup from before that is put back. The earlier
 *    release runs beside this one until then, and its own recovery tool must not be able to finish.
 *    This version's does, and the visits are gone again.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';
import { Database } from '../dist/database/database.js';
import { deletionKey, digest, formReference, message, ref } from './visits.mjs';

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
}
const print = (text) => process.stdout.write(`${text}\n`);
const promo = { source: 'whatsapp', medium: 'social', campaign: 'december-sale' };
const someone = () => `person-${randomUUID()}@example.test`;
const settings = (database) => ({
  MONGODB_DATABASE: database,
  FORMS_SECRET: 'cd'.repeat(32),
  LEDGER_MONGODB_URI: uri,
  LEDGER_MONGODB_DATABASE: `${database}_ledger`,
  LEDGER_SECRET: 'ef'.repeat(32),
  LEDGER_OPT_OUTS: 'on',
});
const migrationsOf = ({ app }) =>
  app.get(Database).db.collection('schema_migrations').find({}).toArray();
const former = (events = 1) => ({
  v: 1,
  visitor: ref(),
  session: ref(),
  start: { landingPath: '/', utm: promo },
  events: Array.from({ length: events }, () => ({ id: ref(), kind: 'page', path: '/', t: 0 })),
});

/** The requests both releases answer, for a workspace that already exists. */
const requests = ({ send, db }, about, appOrigin) => {
  const { orgId, owner, site, second } = about;
  const read = async (path, method = 'GET', body = undefined) => {
    const response = await send(`/api/v1/organizations/${orgId}${path}`, {
      method,
      body,
      host: new URL(appOrigin).host,
      headers: { Origin: appOrigin, Cookie: owner, Accept: 'application/json;v=2' },
    });
    assert.ok(response.status < 300, `${path} ${response.status} ${JSON.stringify(response.body)}`);
    return response.body;
  };
  return {
    read,
    track: (batch, { trackingId, hostname } = site) =>
      send(`/api/v1/public/analytics/${trackingId}/events`, {
        body: JSON.stringify(batch),
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          Origin: `https://${hostname}`,
          'User-Agent': 'Mozilla/5.0 (Synthetic Test Browser)',
        },
      }),
    forget: (key) =>
      send(`/api/v1/public/analytics/${site.trackingId}/forget`, {
        body: JSON.stringify({ v: 2, keys: [key] }),
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          Origin: `https://${site.hostname}`,
        },
      }),
    /** Where the response sent with this reference is said to come from. */
    respond: async (session) => {
      const { status, body } = await send(site.endpoint, {
        body: {
          answers: { [site.emailKey]: someone() },
          ...(session && { attribution: { session } }),
        },
        headers: { Authorization: `Bearer ${site.secret}`, 'Idempotency-Key': randomUUID() },
      });
      assert.ok(status < 300, JSON.stringify(body));
      const stored = await db.submissions.findOne({ _id: body.submissionId ?? body.id });
      return stored.attribution.converting?.utm.campaign ?? null;
    },
    /** What people see, without what only this version adds to it. */
    seen: async () => {
      await requests({ send, db }, about, appOrigin).settled();
      const { sharedVisitsFrom, gaps, ...traffic } = await read('/reports/traffic?days=30');
      const {
        gaps: uncounted,
        sharedVisitsFrom: shared,
        series,
        ...performance
      } = await read(`/campaigns/${about.campaignId}/performance?days=30`);
      const days = series.map(({ start, visits, conversions }) => ({ start, visits, conversions }));
      return {
        traffic,
        performance: { ...performance, series: days },
        said: [sharedVisitsFrom, gaps, uncounted, shared].length,
      };
    },
    counting: async () =>
      Promise.all(
        [site, second].map(
          async ({ websiteId }) => (await read(`/websites/${websiteId}/analytics`)).enabled,
        ),
      ),
    visits: () => db.analyticsSessions.countDocuments({ orgId }),
    /** Waits until everybody who responded is a contact. Returns how many they are. */
    settled: async () => {
      const people = (await db.submissions.distinct('email', { orgId })).length;
      for (
        let round = 0;
        (await db.contacts.countDocuments({ orgId })) < people ||
        (await db.jobs.countDocuments({
          orgId,
          status: { $in: ['pending', 'running'] },
          type: /^contact/,
        })) > 0;
        round += 1
      ) {
        assert.ok(round < 100, 'the contacts didn’t come');
        await sleep(200);
      }
      return people;
    },
  };
};

/** In a process of its own, with the earlier release's code. */
const earlier = async (directory, database, phase, about) => {
  const from = (path) => import(pathToFileURL(resolve(directory, path)).href);
  const { startCampaigns } = await from('test/campaigns-fixture.mjs');
  const { appOrigin, startApiFixture } = await from('test/api-fixture.mjs');
  const closers = [];
  const context = { after: (close) => closers.unshift(close) };
  const environment = {
    ...settings(database),
    ANALYTICS: phase === 'off' ? 'off' : 'on',
    JOB_RUNNER: 'on',
    JOB_POLL_MS: '100',
  };
  let result;
  try {
    if (phase === 'first') {
      const kit = await startCampaigns(context, environment);
      const other = await kit.website(kit);
      const pick = ({ websiteId, hostname, tracking, endpoint, emailKey, formId, publicId }) => ({
        ...{ websiteId, hostname, endpoint, emailKey, formId, publicId },
        trackingId: tracking.production,
      });
      const campaignId = await kit.campaign();
      const link = await kit.link(campaignId);
      const made = {
        orgId: kit.orgId,
        owner: kit.owner,
        campaignId,
        link,
        site: { ...pick(kit.site), secret: (await kit.site.create('production')).body.secret },
        second: pick(other),
      };
      const does = requests(kit, made, appOrigin);
      await does.read(`/websites/${other.websiteId}/analytics`, 'PUT', {
        enabled: false,
        arrivalContext: false,
      });
      const visit = former(3);
      await does.track(visit);
      await does.track(former());
      assert.equal(await does.respond(visit.session), promo.campaign);
      assert.equal(await does.respond(), null);
      result = { about: made, visit: visit.session, visits: await does.visits() };
      result.seen = await does.seen();
      result.counting = await does.counting();
    } else {
      const kit = await startApiFixture(context, environment);
      const does = requests(kit, about, appOrigin);
      const before = await does.visits();
      const outside = { method: 'GET' };
      result = {
        seen: await does.seen(),
        counting: await does.counting(),
        page: (await kit.send(`/f/${about.site.publicId}`, outside)).status,
        sources: [],
      };
      for (const batch of [former(), message()]) {
        for (const site of [about.site, about.second]) {
          await does.track(batch, site);
        }
      }
      // The browser's reference as it is, one made for a form, its digest, and an old visit's.
      for (const reference of about.references) {
        result.sources.push(await does.respond(reference));
      }
      result.collected = (await does.visits()) - before;
      result.found = (await does.read('/contacts/search', 'POST', { q: 'person-' })).items.length;
    }
  } finally {
    for (const close of closers) {
      await close();
    }
  }
  print(`RESULT ${JSON.stringify(result)}`);
};

/** Every document, and a way to put them back, as a restored backup would be. */
const copyOf = async ({ app }) => {
  const { db } = app.get(Database);
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  return Promise.all(
    collections.map(async ({ name }) => [name, await db.collection(name).find({}).toArray()]),
  );
};
const putBack = async (database, kept) => {
  const client = await new MongoClient(uri).connect();
  const db = client.db(database);
  for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
    await db.collection(name).deleteMany({});
  }
  for (const [name, documents] of kept) {
    if (documents.length > 0) {
      await db.collection(name).insertMany(documents);
    }
  }
  await client.close();
};
/** A release's own support:recovery, as an operator runs it. */
const tool = (directory, database, ...options) =>
  new Promise((done) => {
    execFile(
      process.execPath,
      [
        resolve(directory, 'dist/scripts/recovery.js'),
        ...options,
        ...['--operator', 'synthetic-operator', '--reference', 'DRILL-1'],
      ],
      {
        timeout: 60_000,
        env: {
          ...process.env,
          ...settings(database),
          MONGODB_URI: uri,
          LOG_LEVEL: 'error',
          APP_ORIGIN: 'http://localhost:5173',
          PUBLIC_ORIGIN: 'http://forms.localhost:3000',
          AUTH_CODE_SECRET: 'ab'.repeat(32),
        },
      },
      (error, stdout, stderr) =>
        done({
          code: error ? error.code : 0,
          report: stdout.trim() ? JSON.parse(stdout) : null,
          errors: stderr,
        }),
    );
  });

const drill = async (directory) => {
  const database = `nithly_consent_${randomUUID().slice(0, 8)}`;
  const run = async (phase, about = {}) => {
    const output = await new Promise((done, failed) => {
      execFile(
        process.execPath,
        [
          fileURLToPath(import.meta.url),
          ...['--earlier', directory, database, phase, JSON.stringify(about)],
        ],
        { env: process.env, timeout: 120_000 },
        (error, stdout, stderr) =>
          error ? failed(new Error(`${stdout}\n${stderr}`)) : done(stdout),
      );
    });
    return JSON.parse(/^RESULT (.*)$/m.exec(output)?.[1] ?? 'null');
  };
  const closers = [];
  try {
    const first = await run('first');
    const { about } = first;
    assert.deepEqual(first.counting, [true, false]);
    print(`1. The earlier release recorded ${first.visits} visits, one with a response.`);

    const { appOrigin, startApiFixture } = await import('./api-fixture.mjs');
    const start = () =>
      startApiFixture(
        { after: (close) => closers.unshift(close) },
        { ...settings(database), JOB_RUNNER: 'on', JOB_POLL_MS: '100' },
      );
    const kit = await start();
    const does = requests(kit, about, appOrigin);
    assert.deepEqual(await does.counting(), [true, false], 'the owner’s choice was kept');
    assert.deepEqual(await does.seen(), first.seen, 'reports say the same');
    const key = deletionKey();
    const visitor = ref();
    const visit = message({ visitor, key, start: { landingPath: '/', utm: promo } });
    await does.track(visit);
    await does.track(message(), about.second);
    await does.track(former());
    assert.equal(await does.visits(), first.visits + 1);
    assert.equal(await does.respond(formReference(visit.session)), promo.campaign);
    assert.equal(await does.respond(first.visit), null, 'an old visit can’t be proved any more');
    const { visits, conversions } = (await does.seen()).performance.results;
    assert.deepEqual([visits, conversions], [first.visits + 1, 2]);
    print('2. This version: same reports, same choices, and its own visit counts.');

    const history = () => migrationsOf(kit);
    const applied = await history();
    for (const phase of ['on', 'off']) {
      const seen = await does.seen();
      const responses = await kit.db.submissions.countDocuments({ orgId: about.orgId });
      const references = [
        visit.session,
        formReference(visit.session),
        digest(visit.session),
        digest(visit.session).slice(0, 22),
      ].filter((reference) => reference.length === 22);
      const back = await run(phase, { ...about, references });
      assert.deepEqual(back.seen, seen);
      assert.deepEqual(back.counting, [false, false], 'its own switch is off for every website');
      assert.equal(back.page, 200);
      assert.equal(back.collected, 0);
      assert.deepEqual(
        back.sources,
        references.map(() => null),
      );
      assert.ok(back.found > 0, 'contacts are found');
      assert.equal(
        await kit.db.submissions.countDocuments({ orgId: about.orgId }),
        responses + references.length,
      );
      assert.equal(await does.respond(formReference(visit.session)), promo.campaign);
      print(
        `3. Earlier release, ANALYTICS=${phase}: ${references.length} responses taken, no visit collected, no source; reports the same.`,
      );
    }

    for (const close of closers.splice(0)) {
      await close();
    }
    const again = await start();
    const on = requests(again, about, appOrigin);
    assert.deepEqual(await migrationsOf(again), applied);
    assert.deepEqual(await on.counting(), [true, false]);
    assert.equal(await on.respond(formReference(visit.session)), promo.campaign);
    await on.track(message({ visitor, key }));
    assert.equal(await on.visits(), first.visits + 2);
    const people = await on.settled();
    print(`4. This version again: it goes on, and all ${people} people are contacts.`);

    const kept = await copyOf(again);
    const gone = await on.forget(key);
    assert.equal(gone.status, 204);
    assert.equal(await on.visits(), first.visits);
    const beside = await run('off', { ...about, references: [] });
    assert.deepEqual([beside.page, beside.collected], [200, 0]);
    for (const close of closers.splice(0)) {
      await close();
    }
    const recover = (from, action, ...rest) =>
      tool(from, database, '--action', action, '--apply', '--confirm', database, ...rest);
    const here = fileURLToPath(new URL('..', import.meta.url));
    await putBack(database, kept);
    assert.equal((await recover(here, 'begin')).code, 0);
    const theirs = await recover(directory, 'reconcile');
    assert.equal(theirs.report.result.missing, 'backup_before_ledger');
    for (const handled of [[], ['--deletions-handled']]) {
      const refused = await recover(directory, 'finish', ...handled);
      assert.equal(refused.code, 2, refused.errors);
      assert.match(refused.errors, /can’t be used/);
    }
    const early = await recover(here, 'finish', '--deletions-handled');
    assert.equal(early.code, 2, early.errors);
    assert.match(early.errors, /earlier release/);
    // What it took away for want of knowing better comes back with the backup.
    await putBack(database, kept);
    assert.equal((await recover(here, 'begin')).code, 0);
    const { report, errors } = await recover(here, 'reconcile');
    assert.equal(report?.result.results.visitDeletions.done.visitorsDeletedAgain, 1, errors);
    // The old database wasn't closed, so a person has to say that nothing was left waiting.
    const finished = await recover(here, 'finish', '--deletions-handled');
    assert.equal(finished.code, 0, finished.errors);
    const last = requests(await start(), about, appOrigin);
    assert.equal(await last.visits(), first.visits);
    print('5. The earlier release could run, and couldn’t finish the recovery. This one did.');
  } finally {
    for (const close of closers) {
      await close();
    }
    const client = await new MongoClient(uri).connect();
    await client.db(database).dropDatabase();
    await client.db(`${database}_ledger`).dropDatabase();
    await client.close();
  }
};

const [first, ...others] = process.argv.slice(2);
if (first === '--earlier') {
  const [directory, database, phase, about] = others;
  await earlier(directory, database, phase, JSON.parse(about));
} else {
  assert.ok(first, 'Name the directory of the earlier release, built.');
  await drill(first);
}
