import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { clientAddress } from './client-address.mjs';
import { databaseOf } from './database.mjs';
import { DomainLookup } from '../dist/modules/websites/domain-lookup.js';
import {
  DomainRecovery,
  RecoveryRefused,
} from '../dist/modules/websites/domain-recovery.service.js';
import { hashPassword, passwordIdentity } from '../dist/modules/auth/password-credentials.js';

const client = clientAddress();

const origin = 'http://127.0.0.1:5173';

/**
 * One API on the test database with a fake DNS: `dns` maps record names to TXT values, and
 * `during` runs inside a lookup, to land a concurrent change between lookup and commit.
 */
const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      JOB_RUNNER: 'off',
      APP_ORIGIN: origin,
      TRUST_PROXY: 'loopback',
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const db = databaseOf(app);
  const run = randomUUID();
  const password = 'synthetic websites passphrase';

  const dns = new Map();
  const fake = { during: undefined, failing: false, lookups: 0 };
  app.get(DomainLookup).txt = async (name) => {
    fake.lookups += 1;
    const during = fake.during;
    fake.during = undefined;
    await during?.();
    if (fake.failing) {
      return { kind: 'failed' };
    }
    return dns.has(name) ? { kind: 'records', values: dns.get(name) } : { kind: 'missing' };
  };

  const endpoint = (path, cookie, body, method = body ? 'POST' : 'GET') =>
    fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        Origin: origin,
        'X-Forwarded-For': client,
        'Content-Type': 'application/json',
        ...(cookie && { Cookie: cookie }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
  const person = async (label) => {
    const email = `${label}-${run}@example.test`;
    const userId = randomUUID();
    await db.users.insertOne({
      _id: userId,
      ...passwordIdentity(email),
      email,
      emailVerifiedAt: new Date(),
      firstName: 'Ada',
      lastName: label,
      password: await hashPassword(password),
    });
    const signIn = await endpoint('/auth/password/sign-in', undefined, { email, password });
    assert.equal(signIn.status, 200);
    return { userId, email, cookie: signIn.headers.getSetCookie()[0].split(';')[0] };
  };
  const workspace = async (owner, name) => {
    const created = await endpoint('/organizations', owner.cookie, {
      name,
      operationId: randomUUID(),
    });
    assert.equal(created.status, 201);
    return (await created.json()).id;
  };
  const host = (label) => `${label}-${randomUUID().slice(0, 8)}-${run.slice(0, 8)}.test`;
  const api = (orgId, cookie) => {
    const base = `/organizations/${orgId}/websites`;
    return {
      list: (query = '') => endpoint(`${base}${query}`, cookie),
      add: (body) => endpoint(base, cookie, { operationId: randomUUID(), ...body }),
      get: (websiteId) => endpoint(`${base}/${websiteId}`, cookie),
      rename: (websiteId, body) => endpoint(`${base}/${websiteId}`, cookie, body, 'PATCH'),
      setDomain: (websiteId, body) => endpoint(`${base}/${websiteId}/domain`, cookie, body, 'PUT'),
      newCode: (websiteId) => endpoint(`${base}/${websiteId}/verification`, cookie, {}),
      check: (websiteId) => endpoint(`${base}/${websiteId}/verification/check`, cookie, {}),
      archive: (websiteId) => endpoint(`${base}/${websiteId}/archive`, cookie, {}),
      restore: (websiteId) => endpoint(`${base}/${websiteId}/restore`, cookie, {}),
      release: (websiteId, domainId, confirmHostname) =>
        endpoint(`${base}/${websiteId}/domains/${domainId}/release`, cookie, { confirmHostname }),
    };
  };
  const json = async (response, status) => {
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  };
  /** Publishes the website's current record in the fake DNS. */
  const publish = (site) => {
    const { record } = site.domains[0].verification;
    dns.set(record.name, [record.value]);
  };
  const events = (orgId, action) => db.auditEvents.countDocuments({ orgId, action });

  return { app, db, dns, fake, endpoint, person, workspace, host, api, json, publish, events };
};

test('a website goes from added to verified, archived, released and re-verified', async (context) => {
  const { db, dns, fake, person, workspace, host, api, json, publish, events } =
    await start(context);
  const owner = await person('journey-owner');
  const member = await person('journey-member');
  const orgId = await workspace(owner, 'Journey Workspace');
  await db.memberships.insertOne({
    _id: randomUUID(),
    orgId,
    userId: member.userId,
    role: 'member',
    joinedAt: new Date(),
  });
  const sites = api(orgId, owner.cookie);
  const asMember = api(orgId, member.cookie);
  const hostname = host('journey');

  // Added: a pasted page address is reduced to its host; the website starts unverified.
  const operationId = randomUUID();
  const added = await json(
    await sites.add({
      name: ' Lagos Shop ',
      domain: `https://${hostname}/pricing?x=1`,
      operationId,
    }),
    201,
  );
  assert.equal(added.name, 'Lagos Shop');
  assert.equal(added.status, 'active');
  assert.equal(added.domains.length, 1);
  assert.equal(added.domains[0].hostname, hostname);
  assert.equal(added.domains[0].status, 'unverified');
  assert.deepEqual(added.readiness, {
    domainVerified: false,
    productionEligible: false,
    blockers: ['domain_unverified'],
  });
  assert.deepEqual(added.createdBy, {
    id: owner.userId,
    name: 'Ada journey-owner',
    email: owner.email,
  });
  assert.deepEqual(
    added.environments.map((item) => item.environment),
    ['production', 'development'],
  );
  const { record } = added.domains[0].verification;
  assert.equal(record.name, `_nithly-verification.${hostname}`);
  assert.match(record.value, /^nithly-verification=[A-Za-z0-9_-]{43}$/);

  // Idempotent create: the same request replays; the same key with other details is refused.
  const replayed = await json(
    await sites.add({ name: 'Lagos Shop', domain: hostname, operationId }),
    200,
  );
  assert.equal(replayed.id, added.id);
  const reused = await json(await sites.add({ name: 'Other', domain: hostname, operationId }), 409);
  assert.equal(reused.code, 'operation_conflict');
  assert.equal(await events(orgId, 'website.created'), 1);

  // A member can see the website, but not the DNS record that would let them verify it.
  const seenByMember = await json(await asMember.get(added.id), 200);
  assert.equal(seenByMember.domains[0].verification.record, null);
  assert.equal(seenByMember.domains[0].verification.expired, false);
  assert.equal((await asMember.check(added.id)).status, 403);

  // Each lookup outcome is a result, not an error, and is remembered.
  let checked = await json(await sites.check(added.id), 200);
  assert.equal(checked.result, 'not_found');
  assert.equal(checked.website.domains[0].verification.lastResult, 'not_found');
  dns.set(record.name, ['nithly-verification=someone-elses-code']);
  assert.equal((await json(await sites.check(added.id), 200)).result, 'mismatch');
  fake.failing = true;
  assert.equal((await json(await sites.check(added.id), 200)).result, 'lookup_failed');
  fake.failing = false;

  // Verified: production becomes eligible and the code is no longer shown.
  dns.set(record.name, ['unrelated=1', record.value]);
  checked = await json(await sites.check(added.id), 200);
  assert.equal(checked.result, 'verified');
  assert.equal(checked.website.domains[0].status, 'verified');
  assert.equal(checked.website.domains[0].verification, null);
  assert.deepEqual(checked.website.readiness, {
    domainVerified: true,
    productionEligible: true,
    blockers: [],
  });
  assert.ok(!JSON.stringify(checked).includes(record.value.split('=')[1]));
  assert.equal((await json(await sites.check(added.id), 200)).result, 'verified');
  assert.equal(await events(orgId, 'website.domain_verified'), 1);

  // A verified domain is not swapped silently; it has to be released first.
  const swap = await json(
    await sites.setDomain(added.id, { revision: checked.website.revision, domain: host('other') }),
    409,
  );
  assert.equal(swap.code, 'domain_verified');

  // Rename against a stale page is refused; the current revision works and is audited once.
  const stale = await json(await sites.rename(added.id, { revision: 0, name: 'Stale Name' }), 409);
  assert.equal(stale.code, 'stale_website');
  const renamed = await json(
    await sites.rename(added.id, { revision: checked.website.revision, name: 'Lagos Store' }),
    200,
  );
  assert.equal(renamed.name, 'Lagos Store');
  assert.equal(await events(orgId, 'website.renamed'), 1);

  // Archived: production stops, edits stop, the verified claim stays.
  const archived = await json(await sites.archive(added.id), 200);
  assert.equal(archived.status, 'archived');
  assert.deepEqual(archived.readiness.blockers, ['archived']);
  assert.equal(archived.domains[0].status, 'verified');
  assert.equal((await json(await sites.archive(added.id), 200)).status, 'archived');
  assert.equal(await events(orgId, 'website.archived'), 1);
  const editArchived = await json(
    await sites.rename(added.id, { revision: archived.revision, name: 'Archived Edit' }),
    409,
  );
  assert.equal(editArchived.code, 'website_archived');
  assert.equal((await json(await sites.check(added.id), 409)).code, 'website_archived');

  // Released while archived, after typing the domain to confirm. No domain is left.
  const domainId = archived.domains[0].id;
  const mistyped = await json(await sites.release(added.id, domainId, 'wrong.test'), 422);
  assert.deepEqual(Object.keys(mistyped.fields), ['confirmHostname']);
  const released = await json(await sites.release(added.id, domainId, hostname.toUpperCase()), 200);
  assert.deepEqual(released.domains, []);
  assert.deepEqual(released.readiness.blockers, ['archived', 'no_domain']);
  assert.equal(released.releasedDomains[0].hostname, hostname);
  assert.equal(released.releasedDomains[0].reason, 'owner_released');
  await json(await sites.release(added.id, domainId, hostname), 200);
  assert.equal(await events(orgId, 'website.domain_released'), 1);

  // Restored with no domain: a new code can't be issued until a domain is set.
  const restored = await json(await sites.restore(added.id), 200);
  assert.equal(restored.status, 'active');
  assert.deepEqual(restored.readiness.blockers, ['no_domain']);
  assert.equal((await json(await sites.newCode(added.id), 409)).code, 'domain_missing');

  // Set a domain, correct it while unverified, then return to the original host and re-verify it.
  const first = await json(
    await sites.setDomain(added.id, { revision: restored.revision, domain: host('typo') }),
    200,
  );
  const corrected = await json(
    await sites.setDomain(added.id, { revision: first.revision, domain: hostname }),
    200,
  );
  assert.equal(corrected.domains.length, 1);
  assert.equal(corrected.domains[0].hostname, hostname);
  assert.equal(corrected.releasedDomains[0].reason, 'domain_changed');
  assert.notEqual(corrected.domains[0].verification.record.value, record.value);
  dns.set(record.name, [record.value]);
  assert.equal((await json(await sites.check(added.id), 200)).result, 'mismatch');
  publish(corrected);
  assert.equal((await json(await sites.check(added.id), 200)).result, 'verified');
  assert.equal(await events(orgId, 'website.domain_set'), 2);
});

test('limits, replays and the same host are safe under concurrency', async (context) => {
  const { db, person, workspace, host, api, json } = await start(context);
  const owner = await person('limits-owner');
  const orgId = await workspace(owner, 'Limits Workspace');
  const sites = api(orgId, owner.cookie);
  await db.organizations.updateOne({ _id: orgId }, { $set: { websiteLimit: 2 } });

  // Five parallel adds against a limit of two: exactly two succeed.
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      sites.add({ name: `Parallel ${index}`, domain: host(`parallel-${index}`) }),
    ),
  );
  const statuses = results.map((response) => response.status).sort();
  assert.deepEqual(statuses, [201, 201, 409, 409, 409]);
  const refused = await results.find((response) => response.status === 409).json();
  assert.equal(refused.code, 'website_limit');
  const page = await json(await sites.list(), 200);
  assert.equal(page.total, 2);
  assert.deepEqual(page.usage, { limit: 2, active: 2, available: 0 });

  // Archiving frees a place; restoring at the limit is refused.
  const [firstRow] = page.items;
  await json(await sites.archive(firstRow.id), 200);
  const replacement = await json(
    await sites.add({ name: 'Replacement', domain: host('replacement') }),
    201,
  );
  assert.equal((await json(await sites.restore(firstRow.id), 409)).code, 'website_limit');
  const archivedTab = await json(await sites.list('?status=archived'), 200);
  assert.deepEqual(
    archivedTab.items.map((row) => row.id),
    [firstRow.id],
  );
  assert.equal(archivedTab.items[0].productionEligible, false);

  // Search covers the name and the host; sorting by name works on the server.
  const found = await json(
    await sites.list(`?q=${replacement.domains[0].hostname.slice(0, 18)}`),
    200,
  );
  assert.deepEqual(
    found.items.map((row) => row.id),
    [replacement.id],
  );
  const byName = await json(await sites.list('?sort=name&direction=asc'), 200);
  assert.deepEqual(
    byName.items.map((row) => row.name),
    [...byName.items.map((row) => row.name)].sort((a, b) => a.localeCompare(b)),
  );

  // The same operation sent twice at once creates one website.
  await db.organizations.updateOne({ _id: orgId }, { $set: { websiteLimit: 10 } });
  const operationId = randomUUID();
  const same = { name: 'Twice', domain: host('twice'), operationId };
  const twice = await Promise.all([sites.add(same), sites.add(same)]);
  const ids = await Promise.all(twice.map((response) => response.json()));
  assert.deepEqual(twice.map((response) => response.status).sort(), [200, 201]);
  assert.equal(ids[0].id, ids[1].id);
  assert.equal(await db.websites.countDocuments({ orgId, operationId }), 1);

  // The same host added twice at once: one website, one refusal.
  const shared = host('shared');
  const pair = await Promise.all([
    sites.add({ name: 'Shared One', domain: shared }),
    sites.add({ name: 'Shared Two', domain: shared }),
  ]);
  assert.deepEqual(pair.map((response) => response.status).sort(), [201, 409]);
  const clash = await pair.find((response) => response.status === 409).json();
  assert.equal(clash.code, 'website_exists');

  // A limit lowered by an operator while an add is in flight is honoured.
  const client = new MongoClient(process.env.MONGODB_URI);
  context.after(() => client.close());
  const active = await db.websites.countDocuments({ orgId, status: 'active' });
  const operator = client.startSession();
  operator.startTransaction();
  await client
    .db('nithly_marketing_test')
    .collection('organizations')
    .updateOne({ _id: orgId }, { $set: { websiteLimit: active } }, { session: operator });
  const adding = sites.add({ name: 'During Limit Change', domain: host('limit-change') });
  await sleep(300);
  await operator.commitTransaction();
  await operator.endSession();
  assert.equal((await json(await adding, 409)).code, 'website_limit');

  // Bad domains are refused by the server with the shared wording.
  const invalid = await json(
    await sites.add({ name: 'Bad Domain', domain: 'localhost:3000' }),
    422,
  );
  assert.ok(invalid.fields.domain);
});

test('a check commits only if nothing changed while DNS was read', async (context) => {
  const { db, fake, person, workspace, host, api, json, publish, events } = await start(context);
  const owner = await person('race-owner');
  const orgId = await workspace(owner, 'Race Workspace');
  const sites = api(orgId, owner.cookie);
  const fresh = async (label) =>
    json(await sites.add({ name: `Race ${label}`, domain: host(label) }), 201);

  // A new code issued during the lookup: the old code can no longer verify.
  let site = await fresh('new-code');
  publish(site);
  fake.during = async () => json(await sites.newCode(site.id), 201);
  let checked = await json(await sites.check(site.id), 200);
  assert.equal(checked.result, 'code_replaced');
  assert.equal(checked.website.domains[0].status, 'unverified');

  // The code expires during the lookup.
  site = await fresh('expiry');
  publish(site);
  fake.during = () =>
    db.domainVerifications.updateOne(
      { websiteId: site.id, state: 'active' },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
  checked = await json(await sites.check(site.id), 200);
  assert.equal(checked.result, 'expired');
  assert.equal(checked.website.domains[0].verification.expired, true);
  assert.equal(checked.website.domains[0].verification.record, null);
  assert.equal((await json(await sites.check(site.id), 200)).result, 'expired');
  const renewed = await json(await sites.newCode(site.id), 201);
  assert.equal(renewed.domains[0].verification.expired, false);

  // The website is archived during the lookup.
  site = await fresh('archive');
  publish(site);
  fake.during = async () => json(await sites.archive(site.id), 200);
  assert.equal((await json(await sites.check(site.id), 409)).code, 'website_archived');
  assert.equal((await db.websiteDomains.findOne({ websiteId: site.id })).status, 'unverified');

  // The domain is released during the lookup.
  site = await fresh('release');
  publish(site);
  fake.during = async () =>
    json(await sites.release(site.id, site.domains[0].id, site.domains[0].hostname), 200);
  checked = await json(await sites.check(site.id), 200);
  assert.equal(checked.result, 'code_replaced');
  assert.deepEqual(checked.website.domains, []);

  // The caller loses the permission during the lookup.
  site = await fresh('permission');
  publish(site);
  fake.during = () =>
    db.memberships.updateOne({ orgId, userId: owner.userId }, { $set: { role: 'member' } });
  assert.equal((await json(await sites.check(site.id), 403)).code, 'forbidden');
  await db.memberships.updateOne({ orgId, userId: owner.userId }, { $set: { role: 'owner' } });
  assert.equal((await db.websiteDomains.findOne({ websiteId: site.id })).status, 'unverified');

  // Two checks at once: both report verified, and it is recorded once.
  site = await fresh('parallel');
  publish(site);
  const before = await events(orgId, 'website.domain_verified');
  const both = await Promise.all([sites.check(site.id), sites.check(site.id)]);
  for (const response of both) {
    assert.equal((await json(response, 200)).result, 'verified');
  }
  assert.equal(await events(orgId, 'website.domain_verified'), before + 1);
});

test('a domain verified elsewhere needs support recovery, with fresh proof', async (context) => {
  const { app, db, dns, person, workspace, host, api, json, publish, events } =
    await start(context);
  const first = await person('holder');
  const second = await person('claimant');
  const holderOrg = await workspace(first, 'Holder Workspace');
  const claimantOrg = await workspace(second, 'Claimant Workspace');
  const holder = api(holderOrg, first.cookie);
  const claimant = api(claimantOrg, second.cookie);
  const hostname = host('contested');

  const held = await json(await holder.add({ name: 'Holder Site', domain: hostname }), 201);
  publish(held);
  assert.equal((await json(await holder.check(held.id), 200)).result, 'verified');

  // The same host can be added elsewhere, but not verified while another workspace holds it.
  const wanted = await json(await claimant.add({ name: 'Claimant Site', domain: hostname }), 201);
  publish(wanted);
  const refused = await json(await claimant.check(wanted.id), 200);
  assert.equal(refused.result, 'claimed_elsewhere');
  assert.equal(refused.website.domains[0].verification.lastResult, 'claimed_elsewhere');

  // Neither workspace can reach the other's website, domain or code by ID.
  assert.equal((await claimant.get(held.id)).status, 404);
  assert.equal(
    (await api(holderOrg, second.cookie).get(held.id)).status,
    404,
    'a non-member gets 404 for the holder workspace',
  );
  assert.equal(
    (await claimant.release(wanted.id, held.domains[0].id, hostname)).status,
    404,
    'another website’s domain is not found',
  );
  assert.equal((await claimant.archive(held.id)).status, 404);

  const recovery = app.get(DomainRecovery);
  const request = {
    hostname,
    claimantWebsiteId: wanted.id,
    reference: 'SUP-1001',
    operator: 'support-operator-7',
  };

  // Without the claimant's record in DNS now, nothing happens.
  dns.delete(`_nithly-verification.${hostname}`);
  await assert.rejects(recovery.recover({ ...request, apply: true }), RecoveryRefused);
  publish(wanted);

  // A dry run reports and changes nothing.
  const dryRun = await recovery.recover({ ...request, apply: false });
  assert.equal(dryRun.applied, false);
  assert.equal((await db.websiteDomains.findOne({ _id: held.domains[0].id })).status, 'verified');

  // Applied: only the domain claim moves. The holder keeps its website and everything else.
  const applied = await recovery.recover({ ...request, apply: true });
  assert.deepEqual(applied.releasedFrom, { orgId: holderOrg, websiteId: held.id });
  const holderView = await json(await holder.get(held.id), 200);
  assert.equal(holderView.name, 'Holder Site');
  assert.equal(holderView.status, 'active');
  assert.deepEqual(holderView.domains, []);
  assert.equal(holderView.releasedDomains[0].reason, 'support_recovery');
  const claimantView = await json(await claimant.get(wanted.id), 200);
  assert.equal(claimantView.domains[0].status, 'verified');
  assert.equal(await events(holderOrg, 'website.domain_released'), 1);
  assert.equal(await events(claimantOrg, 'website.domain_recovered'), 1);
  await assert.rejects(recovery.recover({ ...request, apply: true }), RecoveryRefused);
});
