/**
 * Capacity of contacts and background jobs, measured on this machine. Not part of the test suite:
 *
 *   pnpm build && MONGODB_URI=<disposable replica set on this machine> node test/capacity.mjs
 *
 * It fills a throwaway database with synthetic people and removes it afterwards, so it accepts only
 * a MongoDB on this machine. Results and how to read them: docs/performance.md.
 */
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { derived } from '../dist/modules/contacts/contact-text.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { startApiFixture } from './api-fixture.mjs';

const uri = process.env.MONGODB_URI ?? '';
if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(uri)) {
  throw new Error('Set MONGODB_URI to a disposable MongoDB on this machine.');
}
const people = Number(process.env.CAPACITY_CONTACTS ?? 100_000);
const responses = Number(process.env.CAPACITY_RESPONSES ?? 1_000);
const importRows = Number(process.env.CAPACITY_IMPORT ?? 1_000);
const concurrency = Number(process.env.JOB_CONCURRENCY ?? 4);
const database = `nithly_capacity_${randomUUID().slice(0, 8)}`;
const print = (text) => process.stdout.write(`${text}\n`);

const first = ['Ada', 'Bola', 'Chidi', 'Dayo', 'Efe', 'Funke', 'Gozie', 'Halima', 'Ife', 'Jide'];
const last = ['Adeyemi', 'Bello', 'Chukwu', 'Danjuma', 'Eze', 'Falana', 'Garba', 'Hassan', 'Idowu'];
const pick = (list, index) => list[index % list.length];
const day = 86_400_000;

const closers = [];
const fixture = await startApiFixture(
  { after: (close) => closers.push(close) },
  { MONGODB_DATABASE: database, JOB_CONCURRENCY: String(concurrency), JOB_POLL_MS: '2000' },
);
const { app, db } = fixture;
const runner = app.get(JobRunner);
try {
  const workspace = await fixture.workspace();
  const { orgId, ownerId } = workspace;
  const site = await fixture.website(workspace);
  const call = async (method, path, body, headers) => {
    const response = await site.dashboard(`/api/v1/organizations/${orgId}${path}`, {
      method,
      body,
      headers,
    });
    if (response.status >= 300) {
      throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(response.body)}`);
    }
    return response.body;
  };

  const now = Date.now();
  const tagIds = Array.from({ length: 20 }, () => randomUUID());
  for (let from = 0; from < people; from += 5_000) {
    const contacts = Array.from({ length: Math.min(5_000, people - from) }, (_, offset) => {
      const index = from + offset;
      const at = new Date(now - (index % 700) * day - index);
      const email = `person${index}@example.test`;
      const given = (value) => ({ value, by: 'response', at });
      const values = {
        fullName: given(`${pick(first, index)} ${pick(last, Math.floor(index / 10))}`),
        phone: given(`+234 80${String(10_000_000 + index)}`),
        company: given(`Synthetic ${index % 997} Ltd`),
      };
      const source = {
        at,
        channel: pick(['social', 'search', 'direct', 'referral'], index),
        source: 'synthetic',
        medium: null,
        campaign: index % 5_000 === 0 ? 'rare-campaign' : 'common-campaign',
        referrerHost: null,
      };
      return {
        _id: randomUUID(),
        orgId,
        email,
        values,
        suggestions: {},
        status: pick(['new', 'contacted', 'qualified', 'customer', 'not_a_fit'], index),
        ...(index % 3 === 0 && { ownerId }),
        tagIds: index % 4 === 0 ? [pick(tagIds, index / 4)] : [],
        origin: 'form',
        original: source,
        latest: source,
        formIds: [site.formId],
        websiteIds: [site.websiteId],
        submissionCount: 1,
        marketing: { status: index % 2_000 === 0 ? 'subscribed' : 'not_set' },
        ...derived({ email, values }),
        createdAt: at,
        lastActivityAt: at,
        revision: 0,
        lockSequence: 0,
        state: 'active',
      };
    });
    await db.contacts.insertMany(contacts, { ordered: false });
  }
  print(`${people} contacts in one workspace. Milliseconds, 20 requests each:`);

  const timed = async (name, body) => {
    const times = [];
    let total;
    for (let run = 0; run < 20; run += 1) {
      const from = performance.now();
      const page = await call('POST', '/contacts/search', body);
      times.push(performance.now() - from);
      total = `${page.total}${page.more ? '+' : ''}`;
    }
    times.sort((one, other) => one - other);
    const at = (share) => times[Math.floor(share * (times.length - 1))].toFixed(0).padStart(5);
    print(`  ${name.padEnd(38)} median ${at(0.5)}  p95 ${at(0.95)}  found ${total}`);
  };
  await timed('first page', {});
  await timed('page 500 of 20', { page: 500 });
  await timed('sorted by name', { sort: 'name', direction: 'asc' });
  await timed('search: one common word', { q: 'ada' });
  await timed('search: two words', { q: 'ada adey' });
  await timed('search: one person’s email', { q: 'person4242@example.test' });
  await timed('search: phone number', { q: '+234 8010004242' });
  await timed('search: nothing found', { q: 'zzzzzz' });
  await timed('filter: status and owner', { filters: { status: ['customer'], owner: 'me' } });
  await timed('filter: tag', { filters: { tagIds: [tagIds[3]] } });
  await timed('filter: a rare campaign', { filters: { campaign: 'rare-campaign' } });
  await timed('filter: subscribed (rare)', { filters: { marketing: 'subscribed' } });
  await timed('filter: rare campaign, by name', {
    filters: { campaign: 'rare-campaign' },
    sort: 'name',
    direction: 'asc',
  });

  // A burst of accepted responses: half from new people, half from people already there.
  const key = (await site.create('production')).body.secret;
  await site.submit(key, { body: { answers: { [site.emailKey]: 'template@example.test' } } });
  const template = await db.submissions.findOne({ orgId });
  const job = await db.jobs.findOne({ orgId, type: 'contacts.sync' });
  await db.jobs.deleteMany({ orgId });
  const burst = Array.from({ length: responses }, (_, index) => ({
    ...template,
    _id: randomUUID(),
    email: index % 2 ? `person${index}@example.test` : `burst${index}@example.test`,
    receivedAt: new Date(),
  }));
  // Some submission indexes are unique per attempt: each copy needs its own.
  for (const copy of burst) {
    for (const name of ['attemptId', 'receiptId', 'idempotencyKey']) {
      if (name in copy) {
        copy[name] = randomUUID();
      }
    }
  }
  await db.submissions.insertMany(burst);
  await db.jobs.insertMany(
    burst.map(({ _id }) => ({
      ...job,
      _id: randomUUID(),
      key: `contacts.sync:${_id}`,
      payload: { ...job.payload, submissionId: _id },
      nextRunAt: new Date(),
      createdAt: new Date(),
    })),
  );
  const drain = async (type) => {
    const from = performance.now();
    runner.start();
    while (
      (await db.jobs.countDocuments({ orgId, type, status: { $in: ['pending', 'running'] } })) > 0
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const seconds = (performance.now() - from) / 1000;
    await runner.stop();
    return seconds;
  };
  const seconds = await drain('contacts.sync');
  const made = await db.contacts.countDocuments({ orgId, email: /^burst/ });
  const failed = await db.jobs.countDocuments({ orgId, status: 'failed' });
  print(
    `Queue, ${concurrency} at once: ${responses} responses in ${seconds.toFixed(1)} s ` +
      `(${(responses / seconds).toFixed(0)} a second); ${made} contacts made, ${failed} failed.`,
  );

  const csv = [
    'Email,Full name,Phone',
    ...Array.from(
      { length: importRows },
      (_, index) =>
        `import${index}@example.test,${pick(first, index)} Import,+23480${20_000_000 + index}`,
    ),
  ].join('\r\n');
  const uploaded = await fixture.send(`/api/v1/organizations/${orgId}/contact-imports`, {
    host: '127.0.0.1:5173',
    body: csv,
    headers: {
      'Content-Type': 'text/csv',
      Origin: 'http://127.0.0.1:5173',
      Cookie: workspace.owner,
    },
  });
  if (uploaded.status >= 300) {
    throw new Error(`Upload: ${JSON.stringify(uploaded.body)}`);
  }
  const file = uploaded.body;
  await call('PUT', `/contact-imports/${file.id}/options`, file.options);
  await call('POST', `/contact-imports/${file.id}/start`, {});
  const importSeconds = await drain('contacts.import');
  const { counts, state } = await call('GET', `/contact-imports/${file.id}`);
  print(
    `Import: ${importRows} rows in ${importSeconds.toFixed(1)} s; ${state}, ${counts.created} added.`,
  );
} finally {
  await Promise.all(closers.map((close) => close()));
  const client = new MongoClient(uri);
  await client.db(database).dropDatabase();
  await client.close();
}
