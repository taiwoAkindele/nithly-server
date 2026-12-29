import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ContactSync, contactSyncJob } from '../dist/modules/contacts/contact-sync.js';
import { ContactUpkeep, unassignJob } from '../dist/modules/contacts/contact-upkeep.js';
import { untagJob } from '../dist/modules/contacts/contact-organising.js';
import { CONFIG } from '../dist/config/config.js';
import { issueAttempt } from '../dist/modules/submissions/attempt-token.js';
import { SubmissionService } from '../dist/modules/submissions/submissions.service.js';
import { suppressionId } from '../dist/modules/suppressions/index.js';
import { systemScope } from '../dist/platform/access/scopes.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { startApiFixture } from './api-fixture.mjs';

const day = 86_400_000;
const field = () => `fld_${randomBytes(12).toString('base64url')}`;

/** A workspace with a live form asking for a name, an email, a phone number and a company. */
const start = async (context) => {
  const fixture = await startApiFixture(context);
  const { app, db } = fixture;
  const workspace = await fixture.workspace();
  const openSite = async (mapped = true) => {
    const site = await fixture.website(workspace);
    const ids = { name: field(), email: site.emailKey, phone: field(), company: field() };
    const definition = {
      ...site.definition,
      fields: [
        { id: ids.name, type: 'short_text', label: 'What should we call you?', required: false },
        ...site.definition.fields.map((item) => ({ ...item, required: false })),
        { id: ids.phone, type: 'phone', label: 'Reach me on', required: false },
        { id: ids.company, type: 'short_text', label: 'Where do you work?', required: false },
      ],
    };
    const contactMapping = {
      [ids.name]: 'fullName',
      [ids.phone]: 'phone',
      [ids.company]: 'company',
    };
    await db.formVersions.updateOne(
      { _id: site.versionId },
      { $set: { definition, ...(mapped && { contactMapping }) } },
    );
    const key = (await site.create('production')).body.secret;
    /** Sends a response through the API and returns its ID. */
    const answer = async (given, extra = {}) => {
      const answers = Object.fromEntries(
        Object.entries(given).map(([name, value]) => [ids[name], value]),
      );
      const response = await site.submit(key, { body: { answers, ...extra } });
      assert.equal(response.status, 201, JSON.stringify(response.body));
      return response.body.submissionId ?? response.body.id;
    };
    return { ...site, ids, answer };
  };
  const site = await openSite();
  const { orgId } = workspace;
  const scope = systemScope(orgId, 'job');
  const sync = app.get(ContactSync);
  const runner = app.get(JobRunner);
  const jobs = async (types = [contactSyncJob]) => {
    // Only this workspace's jobs: other tests share the database.
    const pending = await db.jobs
      .find({ orgId, type: { $in: types }, status: 'pending' })
      .toArray();
    if (pending.length > 0) {
      await runner.runOnce({ keys: pending.map(({ key }) => key) });
    }
    return pending.length;
  };
  const settle = async (types) => {
    while ((await jobs(types)) > 0) {
      // Until nothing it caused is waiting either.
    }
  };
  const base = `/api/v1/organizations/${orgId}`;
  const call = (method, path, body, cookie) =>
    site.dashboard(`${base}${path}`, {
      method,
      body,
      ...(cookie && { cookie }),
    });
  const ok = async (method, path, body, cookie) => {
    const response = await call(method, path, body, cookie);
    assert.ok(response.status < 300, `${method} ${path}: ${JSON.stringify(response.body)}`);
    return response.body;
  };
  const contactOf = (email) => db.contacts.findOne({ orgId, email });
  const search = (body = {}, cookie) => ok('POST', '/contacts/search', body, cookie);
  const add = async (input) =>
    (await ok('POST', '/contacts', { operationId: randomUUID(), ...input })).id;
  return {
    ...fixture,
    ...workspace,
    site,
    openSite,
    scope,
    sync,
    settle,
    call,
    ok,
    contactOf,
    search,
    add,
    upkeep: app.get(ContactUpkeep),
  };
};

test('a response becomes a contact by its email, with the details its form maps', async (context) => {
  const { site, openSite, settle, ok, contactOf, db, orgId } = await start(context);
  const first = await site.answer({
    name: ' Funke   Adeyemi ',
    email: 'Funke@Example.test',
    phone: '+234 801 234 5678',
  });
  assert.equal(await db.contacts.countDocuments({ orgId }), 0, 'intake never waits for contacts');
  await settle();
  const contact = await contactOf('funke@example.test');
  const view = await ok('GET', `/contacts/${contact._id}`);
  assert.equal(view.name, 'Funke Adeyemi');
  assert.equal(view.phone, '+234 801 234 5678');
  assert.equal(view.origin, 'form');
  assert.equal(view.submissionCount, 1);
  assert.equal(view.values.fullName.provenance.by, 'response');
  assert.equal(view.values.fullName.provenance.submissionId, first);
  assert.equal(view.values.fullName.provenance.form.name, 'Contact');
  assert.equal(view.originalSource, null);

  // A second website, the same address: the same person.
  const other = await openSite();
  await other.answer({ email: 'funke@example.test', company: 'Adeyemi Foods' });
  // The same phone number and name at another address: someone else.
  await site.answer({ name: 'Funke Adeyemi', email: 'other@example.test', phone: '08012345678' });
  await settle();
  assert.equal(await db.contacts.countDocuments({ orgId }), 2);
  const again = await ok('GET', `/contacts/${contact._id}`);
  assert.equal(again.submissionCount, 2);
  assert.equal(again.company, 'Adeyemi Foods');
  assert.equal(again.name, 'Funke Adeyemi', 'an answer left out clears nothing');
  assert.equal((await contactOf('funke@example.test')).websiteIds.length, 2);

  const { items } = await ok('GET', `/contacts/${contact._id}/activity`);
  assert.deepEqual(
    items.map(({ type }) => type),
    ['response', 'response'],
  );
});

test('hosted, embedded and API responses give the same contact', async (context) => {
  const { app, site, settle, db, orgId, contactOf } = await start(context);
  const secret = app.get(CONFIG).surfaces.formsSecret;
  const given = { name: 'Same Person', phone: '+234 801 000 1111', company: 'Same Ltd' };
  await site.answer({ ...given, email: 'api@example.test' });
  for (const channel of ['hosted', 'embed']) {
    const receivedAt = new Date();
    await app.get(SubmissionService).submitPublic({
      channel,
      publicId: site.publicId,
      token: issueAttempt(
        secret,
        site.formId,
        site.versionId,
        new Date(receivedAt.getTime() - 60_000),
      ),
      answers: {
        [site.ids.name]: given.name,
        [site.ids.phone]: given.phone,
        [site.ids.company]: given.company,
        [site.ids.email]: `${channel}@example.test`,
      },
      client: `synthetic-${randomUUID()}`,
      receivedAt,
    });
  }
  await settle();
  const seen = await Promise.all(
    ['api', 'hosted', 'embed'].map(async (name) => {
      const { values, status, origin, submissionCount } = await contactOf(`${name}@example.test`);
      const texts = Object.entries(values).map(([key, item]) => [key, item.value, item.by]);
      return { texts: texts.sort(), status, origin, submissionCount };
    }),
  );
  assert.equal(await db.contacts.countDocuments({ orgId }), 3);
  assert.deepEqual(seen[1], seen[0]);
  assert.deepEqual(seen[2], seen[0]);
  assert.equal(seen[0].texts.length, 3);
});

test('without a mapping only the question types speak: email and a single phone', async (context) => {
  const { openSite, settle, contactOf } = await start(context);
  const site = await openSite(false);
  await site.answer({ name: 'Ada', email: 'typed@example.test', phone: '08012345678' });
  await settle();
  const contact = await contactOf('typed@example.test');
  assert.equal(contact.values.phone.value, '08012345678');
  assert.equal(contact.values.fullName, undefined, 'labels are never used to guess');
});

test('simultaneous first responses, repeats and any order give one same contact', async (context) => {
  const { site, sync, scope, contactOf, db, orgId, settle } = await start(context);
  const ids = [];
  for (let index = 0; index < 12; index += 1) {
    ids.push(await site.answer({ email: 'burst@example.test', name: `Name ${index}` }));
  }
  await Promise.all(ids.map((id) => sync.sync(scope, id)));
  const contact = await contactOf('burst@example.test');
  assert.equal(await db.contacts.countDocuments({ orgId }), 1);
  assert.equal(contact.submissionCount, 12);
  assert.equal(contact.values.fullName.value, 'Name 11', 'the newest answer');

  // Their own jobs, later, in reverse and twice.
  await settle();
  for (const id of [...ids].reverse()) {
    await sync.sync(scope, id);
    await sync.sync(scope, id);
  }
  const comparable = (contact) => ({ ...contact, lockSequence: undefined });
  assert.deepEqual(comparable(await contactOf('burst@example.test')), comparable(contact));
  assert.equal(await db.contactActivity.countDocuments({ contactId: contact._id }), 12);
});

test('members’ values are never replaced: a different answer is suggested', async (context) => {
  const { site, settle, ok, call, contactOf } = await start(context);
  await site.answer({ email: 'kept@example.test', phone: '08011111111' });
  await settle();
  const { _id } = await contactOf('kept@example.test');
  const edited = await ok('PATCH', `/contacts/${_id}`, {
    revision: 0,
    values: { phone: '08022222222', fullName: 'Kemi Bello' },
  });
  assert.equal(edited.revision, 1);
  const stale = await call('PATCH', `/contacts/${_id}`, { revision: 0, values: { company: 'X' } });
  assert.equal(stale.body.code, 'stale_contact');

  await site.answer({ email: 'kept@example.test', phone: '08033333333', name: 'kemi  bello' });
  await settle();
  let view = await ok('GET', `/contacts/${_id}`);
  assert.equal(view.phone, '08022222222');
  assert.equal(view.suggestions.phone.value, '08033333333');
  assert.equal(view.suggestions.fullName, undefined, 'the same name in other letters isn’t news');
  assert.equal(view.revision, 1, 'responses don’t interrupt someone editing');

  view = await ok('POST', `/contacts/${_id}/suggestions/phone`, { use: false });
  assert.equal(view.suggestions.phone, undefined);
  await site.answer({ email: 'kept@example.test', phone: '08044444444' });
  await settle();
  view = await ok('POST', `/contacts/${_id}/suggestions/phone`, { use: true });
  assert.equal(view.phone, '08044444444');
  assert.equal(view.values.phone.provenance.by, 'member');
  await site.answer({ email: 'kept@example.test', phone: '08055555555' });
  await settle();
  assert.equal((await ok('GET', `/contacts/${_id}`)).phone, '08044444444');
});

test('spam, restriction and correction always leave what the remaining responses say', async (context) => {
  const { site, settle, ok, contactOf } = await start(context);
  const responses = `/forms/${site.formId}/submissions`;
  const older = await site.answer({ email: 'change@example.test', name: 'Older' });
  const newer = await site.answer({ email: 'change@example.test', name: 'Newer' });
  await settle();
  const seen = async () => {
    await settle();
    const contact = await contactOf('change@example.test');
    return contact && [contact.values.fullName?.value, contact.submissionCount];
  };
  assert.deepEqual(await seen(), ['Newer', 2]);
  await ok('POST', `${responses}/${newer}/spam`);
  assert.deepEqual(await seen(), ['Older', 1]);
  await ok('POST', `${responses}/${newer}/not-spam`);
  assert.deepEqual(await seen(), ['Newer', 2]);
  await ok('POST', `${responses}/${newer}/restrict`);
  assert.deepEqual(await seen(), ['Older', 1]);
  await ok('POST', `${responses}/${newer}/unrestrict`);
  assert.deepEqual(await seen(), ['Newer', 2]);
  await ok('PATCH', `${responses}/${newer}/answers`, { fieldId: site.ids.name, value: 'Correct' });
  assert.deepEqual(await seen(), ['Correct', 2]);

  // A corrected address moves the response to the right person.
  await ok('PATCH', `${responses}/${newer}/answers`, {
    fieldId: site.ids.email,
    value: 'moved@example.test',
  });
  assert.deepEqual(await seen(), ['Older', 1]);
  assert.equal((await contactOf('moved@example.test')).submissionCount, 1);

  // Nobody worked on it, and nothing real is left: it was only ever spam.
  await ok('POST', `${responses}/${older}/spam`);
  assert.equal(await seen(), null);
});

test('deleting a response keeps the contact, its details, its count and its consent', async (context) => {
  const { site, settle, ok, contactOf, db } = await start(context);
  const id = await site.answer(
    { email: 'outlives@example.test', name: 'Outlives' },
    { marketingConsent: true, consentVersion: 1 },
  );
  await settle();
  await ok('DELETE', `/forms/${site.formId}/submissions/${id}`);
  await settle();
  const { _id } = await contactOf('outlives@example.test');
  const view = await ok('GET', `/contacts/${_id}`);
  assert.equal(view.name, 'Outlives');
  assert.equal(view.submissionCount, 1);
  assert.equal(view.values.fullName.provenance.responseDeleted, true);
  assert.equal(view.values.fullName.provenance.submissionId, null);
  assert.equal(view.marketing.status, 'subscribed');
  assert.equal(view.marketing.evidence, 'Send me synthetic news.');
  const [entry] = (await ok('GET', `/contacts/${_id}/activity`)).items;
  assert.equal(entry.responseDeleted, true);
  assert.equal(entry.submissionId, null);

  // A later response still works everything out, and keeps the older name.
  await site.answer({ email: 'outlives@example.test', company: 'Later Ltd' });
  await settle();
  const later = await ok('GET', `/contacts/${_id}`);
  assert.deepEqual(
    [later.name, later.company, later.submissionCount],
    ['Outlives', 'Later Ltd', 2],
  );

  // Withdrawing now, when no response holds the consent, still unsubscribes the person.
  await ok('POST', '/personal-data/withdraw-consent', { email: 'outlives@example.test' });
  assert.equal((await ok('GET', `/contacts/${_id}`)).marketing.status, 'unsubscribed');
  assert.equal(await db.consentRecords.countDocuments({ contactId: _id, status: 'given' }), 0);
});

test('an opt-out outlives the response, the contact and erasure; only a member lifts it', async (context) => {
  const { site, settle, ok, call, contactOf, db, orgId, add } = await start(context);
  const email = 'optout@example.test';
  const consent = { marketingConsent: true, consentVersion: 1 };
  const id = await site.answer({ email }, consent);
  await settle();
  assert.equal((await contactOf(email)).marketing.status, 'subscribed');
  await ok('POST', `/forms/${site.formId}/submissions/${id}/withdraw-consent`);
  assert.equal((await contactOf(email)).marketing.status, 'unsubscribed');

  const erased = await ok('POST', '/personal-data/delete', { email, confirm: email });
  // This dashboard names no contract, so it is answered as an older one.
  assert.deepEqual(erased, { deleted: 1 });
  assert.equal(await contactOf(email), null);
  const kept = await db.contactSuppressions.findOne({ _id: suppressionId(orgId, email) });
  assert.ok(kept, 'the opt-out stays');
  assert.ok(!JSON.stringify(kept).includes('optout'), 'and holds no address');

  // Ticking the box again is recorded, and shown for someone to confirm. It isn't enough.
  await site.answer({ email }, consent);
  await settle();
  const contact = await contactOf(email);
  let view = await ok('GET', `/contacts/${contact._id}`);
  assert.equal(view.marketing.status, 'unsubscribed');
  assert.equal(view.marketing.reviewNeeded, true);
  const path = `/contacts/${contact._id}/marketing`;
  assert.equal((await call('POST', path, { status: 'subscribed' })).status, 422, 'needs a note');
  view = await ok('POST', path, { status: 'subscribed', note: 'Confirmed by phone.' });
  assert.equal(view.marketing.status, 'subscribed');
  assert.equal(view.marketing.evidence, 'Confirmed by phone.');

  // Moving an unsubscribed person to a new address takes the opt-out along.
  await ok('POST', path, { status: 'unsubscribed' });
  await ok('PATCH', `/contacts/${contact._id}`, { revision: 0, email: 'newer@example.test' });
  assert.equal((await contactOf('newer@example.test')).marketing.status, 'unsubscribed');
  await ok('DELETE', `/contacts/${contact._id}`);
  const readded = await call('POST', '/contacts', {
    email: 'newer@example.test',
    operationId: randomUUID(),
  });
  assert.equal(readded.body.code, 'contact_exists');
  assert.equal(readded.body.fields.contactId, contact._id);
  const fresh = await add({ email });
  assert.equal((await ok('GET', `/contacts/${fresh}`)).marketing.status, 'unsubscribed');
});

test('erasing a person leaves nothing behind, even while their responses are processed', async (context) => {
  const { site, sync, scope, settle, ok, call, contactOf, db, orgId, member } =
    await start(context);
  for (let round = 0; round < 6; round += 1) {
    const email = `erase-${round}@example.test`;
    const ids = [];
    for (let index = 0; index < 3; index += 1) {
      ids.push(await site.answer({ email, name: 'Erase Marker' }));
    }
    await sync.sync(scope, ids[0]);
    const { _id } = await contactOf(email);
    await ok('POST', `/contacts/${_id}/notes`, { text: 'Erase Marker note' });
    const erase =
      round % 2 === 0
        ? () => call('POST', '/personal-data/delete', { email, confirm: email })
        : () => call('POST', `/contacts/${_id}/erase`, { confirm: email });
    const [result] = await Promise.all([erase(), ...ids.map((id) => sync.sync(scope, id))]);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    await settle();
    assert.equal(await contactOf(email), null, `round ${round}`);
    assert.equal(await db.submissions.countDocuments({ orgId, email }), 0);
  }
  for (const name of ['contacts', 'contactActivity', 'contactNotes', 'consentRecords']) {
    assert.equal(await db[name].countDocuments({ orgId }), 0, name);
  }
  // Nor in jobs or the audit trail.
  for (const [name, filter] of [
    ['jobs', { orgId }],
    ['auditEvents', { orgId }],
  ]) {
    const text = JSON.stringify(await db[name].find(filter).toArray());
    assert.ok(!/erase-\d|Erase Marker/.test(text), name);
  }
  const { status } = await call(
    'POST',
    `/contacts/${randomUUID()}/erase`,
    { confirm: 'x' },
    member,
  );
  assert.equal(status, 403);
});

test('personal data requests show and copy the contact', async (context) => {
  const { site, settle, ok, contactOf, send, owner } = await start(context);
  const email = 'copy@example.test';
  await site.answer({ email, name: 'Copy Person' });
  await settle();
  const { _id } = await contactOf(email);
  await ok('POST', `/contacts/${_id}/notes`, { text: 'Met at the fair' });
  const headers = {
    Origin: 'http://127.0.0.1:5173',
    Cookie: owner,
    Accept: 'application/json;v=2',
  };
  const host = '127.0.0.1:5173';
  const { body: found } = await send(`/api/v1/organizations/${site.orgId}/personal-data/search`, {
    host,
    headers,
    body: { email },
  });
  assert.equal(found.contact.id, _id);
  assert.equal(found.contact.notes, 1);
  assert.equal(found.unsubscribed, false);
  const { ticket } = await ok('POST', '/personal-data/exports', { email });
  const file = await send('/api/v1/exports/download', { host, headers, body: { ticket } });
  assert.equal(file.body.contact.email, email);
  assert.equal(file.body.contact.details[0].value, 'Copy Person');
  assert.equal(file.body.contact.notes[0].text, 'Met at the fair');
});

test('adding, linking and finding contacts without an email', async (context) => {
  const { site, settle, ok, call, add, search, db, orgId, contactOf } = await start(context);
  const nobody = await call('POST', '/contacts', {
    values: { company: 'X' },
    operationId: randomUUID(),
  });
  assert.equal(nobody.status, 422);
  const operationId = randomUUID();
  const input = { values: { fullName: 'Ọlá Ògún', phone: '+234 (803) 555-0199' }, operationId };
  const [one, two] = await Promise.all([
    ok('POST', '/contacts', input),
    ok('POST', '/contacts', input),
  ]);
  assert.equal(one.id, two.id, 'a retry adds it once');

  for (const q of ['ola', 'ÒGÚN', '0803 555', '803555', '+234803', 'ola ogun']) {
    assert.equal((await search({ q })).items[0]?.id, one.id, q);
  }
  for (const q of ['gun', '555-0199', '.*', 'ola x']) {
    assert.equal((await search({ q })).total, 0, q);
  }

  const response = await site.answer({ name: 'No Address' });
  await settle();
  assert.equal(await db.contacts.countDocuments({ orgId }), 1, 'no email, no contact');
  assert.deepEqual(await ok('GET', `/contacts/for-response/${response}`), { contact: null });
  const linked = await add({ values: { fullName: 'No Address' }, submissionId: response });
  assert.equal((await ok('GET', `/contacts/for-response/${response}`)).contact.id, linked);
  assert.equal((await ok('GET', `/contacts/${linked}`)).submissionCount, 1);
  const twice = await call('POST', '/contacts', {
    values: { fullName: 'Again' },
    submissionId: response,
    operationId: randomUUID(),
  });
  assert.equal(twice.status, 409);
  // Processing the response again keeps the link a member made.
  await ok('POST', `/forms/${site.formId}/submissions/${response}/restrict`);
  await ok('POST', `/forms/${site.formId}/submissions/${response}/unrestrict`);
  await settle();
  assert.equal((await ok('GET', `/contacts/${linked}`)).submissionCount, 1);
  // Erased from its own page, with its response.
  assert.equal((await call('POST', `/contacts/${linked}/erase`, { confirm: 'no' })).status, 422);
  assert.deepEqual(await ok('POST', `/contacts/${linked}/erase`, { confirm: 'ERASE' }), {
    responses: 1,
  });
  assert.equal(await db.submissions.countDocuments({ _id: response }), 0);
  assert.equal(await contactOf('nobody@example.test'), null);
});

test('filters, sorting, pages, tags, owners, views and bulk changes', async (context) => {
  const { ok, call, add, search, db, orgId, ownerId, member, settle } = await start(context);
  const ids = [];
  for (const [index, name] of ['Zed', 'amy', 'Bola', 'Chi'].entries()) {
    ids.push(await add({ email: `list-${index}@example.test`, values: { fullName: name } }));
  }
  const named = async (body) => (await search(body)).items.map(({ name }) => name);
  assert.deepEqual(await named({ sort: 'name', direction: 'asc' }), ['amy', 'Bola', 'Chi', 'Zed']);
  assert.deepEqual(await named({ sort: 'createdAt', direction: 'asc' }), [
    'Zed',
    'amy',
    'Bola',
    'Chi',
  ]);

  const tag = await ok('POST', '/contact-tags', { name: 'Wholesale' });
  assert.equal((await call('POST', '/contact-tags', { name: 'wholesale ' })).status, 409);
  assert.deepEqual(
    await ok('POST', '/contacts/bulk', { action: 'tag', ids: ids.slice(0, 2), tagIds: [tag.id] }),
    { changed: 2, skipped: 0 },
  );
  assert.deepEqual(await ok('POST', '/contacts/bulk', { action: 'tag', ids, tagIds: [tag.id] }), {
    changed: 2,
    skipped: 2,
  });
  await ok('POST', '/contacts/bulk', { action: 'status', ids: [ids[0]], status: 'customer' });
  assert.deepEqual(await named({ filters: { status: ['customer'], tagIds: [tag.id] } }), ['Zed']);
  // Several tags: contacts that have them all.
  const other = await ok('POST', '/contact-tags', { name: 'Lagos' });
  await ok('POST', '/contacts/bulk', { action: 'tag', ids: [ids[2]], tagIds: [other.id] });
  assert.deepEqual(await named({ filters: { tagIds: [tag.id, other.id] } }), ['Bola']);
  await ok('PUT', `/contacts/${ids[1]}/owner`, { ownerId });
  assert.deepEqual(await named({ filters: { owner: 'me' } }), ['amy']);
  assert.equal((await search({ filters: { owner: 'none' } })).total, 3);
  assert.equal((await search({ filters: { originalChannel: 'unknown' } })).total, 4);
  assert.equal((await search({ filters: { createdWithinDays: 1 } })).total, 4);
  assert.equal((await search({ filters: { inactiveForDays: 1 } })).total, 0);
  assert.equal((await search({ pageSize: 20, page: 2 })).items.length, 0);

  // A member with no contact access can't be given one, or see any.
  const membership = await db.memberships.findOne({ orgId, role: 'member' });
  const refused = await call('PUT', `/contacts/${ids[1]}/owner`, { ownerId: membership.userId });
  assert.equal(refused.status, 422);
  assert.equal((await call('POST', '/contacts/search', {}, member)).status, 403);
  // Granted reading only: they see, and can't change. Nor see who sent what.
  await ok('PUT', `/members/${membership._id}/access`, {
    role: 'member',
    contactAccess: ['contacts.read'],
  });
  assert.equal((await search({}, member)).total, 4);
  assert.equal((await call('PATCH', `/contacts/${ids[0]}`, { status: 'new' }, member)).status, 403);
  assert.equal(
    (await call('POST', '/contacts/bulk', { action: 'delete', ids: [ids[0]] }, member)).status,
    403,
  );
  await ok('PUT', `/contacts/${ids[1]}/owner`, { ownerId: membership.userId });

  const view = {
    name: 'Customers',
    shared: true,
    filters: { status: ['customer'] },
    sort: 'name',
    direction: 'asc',
    columns: ['email', 'status'],
  };
  const shared = await ok('POST', '/contact-views', view);
  assert.equal((await call('POST', '/contact-views', view, member)).status, 403);
  await ok('POST', '/contact-views', { ...view, name: 'Mine', shared: false }, member);
  const options = await ok('GET', '/contacts/options', undefined, member);
  assert.deepEqual(
    options.views.map(({ name }) => name),
    ['Customers', 'Mine'],
  );
  assert.equal(
    (await ok('GET', '/contacts/options')).views.length,
    1,
    'private views stay private',
  );
  assert.equal(options.people.length, 2);
  assert.equal(
    (await call('DELETE', `/contact-views/${shared.id}`, undefined, member)).status,
    403,
  );

  // Removing a member lets go of their contacts; removing a tag takes it off everyone.
  await ok('DELETE', `/members/${membership._id}`);
  await ok('DELETE', `/contact-tags/${tag.id}`);
  assert.deepEqual((await ok('GET', `/contacts/${ids[0]}`)).tags, []);
  await settle([unassignJob, untagJob]);
  assert.equal(await db.contacts.countDocuments({ orgId, ownerId: { $exists: true } }), 0);
  assert.equal(await db.contacts.countDocuments({ orgId, tagIds: tag.id }), 0);
  assert.equal(await db.contactViews.countDocuments({ orgId }), 1);
});

test('notes belong to who wrote them, and the timeline pages in order', async (context) => {
  const { ok, call, add, db, orgId, member } = await start(context);
  const membership = await db.memberships.findOne({ orgId, role: 'member' });
  await ok('PUT', `/members/${membership._id}/access`, {
    role: 'member',
    contactAccess: ['contacts.edit'],
  });
  const id = await add({ email: 'notes@example.test' });
  const { id: noteId } = await ok('POST', `/contacts/${id}/notes`, { text: 'First\nline' });
  const path = `/contacts/${id}/notes/${noteId}`;
  assert.equal((await call('PATCH', path, { text: 'Changed' }, member)).status, 403);
  assert.equal((await call('DELETE', path, undefined, member)).status, 403);
  await ok('PATCH', path, { text: 'Second' });
  for (let index = 0; index < 35; index += 1) {
    await ok('POST', `/contacts/${id}/notes`, { text: `Note ${index}` }, member);
  }
  const first = await ok('GET', `/contacts/${id}/activity`);
  const second = await ok('GET', `/contacts/${id}/activity?cursor=${first.next}`);
  assert.equal(first.items.length, 30);
  assert.equal(second.next, null);
  assert.equal(new Set([...first.items, ...second.items].map((item) => item.id)).size, 37);
  assert.equal(second.items.at(-1).type, 'created');
  assert.equal(second.items.at(-2).note.text, 'Second');
  assert.equal(second.items.at(-2).note.mine, true);
  assert.equal(first.items[0].note.mine, false);
  assert.equal((await call('GET', `/contacts/${id}/activity?cursor=bad`)).status, 422);
  // Someone who may delete contacts can remove a note that shouldn't be there.
  await ok('DELETE', `/contacts/${id}/notes/${first.items[0].note.id}`);
  assert.equal(await db.contactNotes.countDocuments({ contactId: id }), 35);
});

test('deleting is recoverable for 30 days, and a new response brings someone back', async (context) => {
  const { site, settle, ok, call, add, search, upkeep, orgId, contactOf, db } =
    await start(context);
  const id = await add({ email: 'back@example.test', values: { fullName: 'Back' } });
  await site.answer({ email: 'back@example.test' });
  await settle();
  await ok('DELETE', `/contacts/${id}`);
  assert.equal((await search()).total, 0);
  assert.equal((await search({ deleted: true })).items[0].id, id);
  assert.equal((await call('PATCH', `/contacts/${id}`, { status: 'new' })).status, 409);
  assert.equal(await upkeep.purge(new Date(), { orgId }), 0);
  await ok('POST', `/contacts/${id}/restore`);
  assert.equal((await search()).total, 1);
  await ok('DELETE', `/contacts/${id}`);

  await site.answer({ email: 'back@example.test' });
  await settle();
  const back = await contactOf('back@example.test');
  assert.deepEqual([back._id, back.state, back.submissionCount], [id, 'active', 2]);

  await ok('DELETE', `/contacts/${id}`);
  assert.equal(await upkeep.purge(new Date(Date.now() + 31 * day), { orgId }), 1);
  assert.equal(await contactOf('back@example.test'), null);
  assert.equal(await db.contactActivity.countDocuments({ contactId: id }), 0);
  assert.equal(await db.submissions.countDocuments({ orgId }), 2, 'responses are kept');
});

test('a retention period deletes only inactive contacts, and only where it was chosen', async (context) => {
  const { ok, add, upkeep, orgId, db } = await start(context);
  const [old, held, recent] = [
    await add({ email: 'old@example.test' }),
    await add({ email: 'held@example.test' }),
    await add({ email: 'recent@example.test' }),
  ];
  await ok('POST', `/contacts/${held}/restrict`);
  await db.contacts.updateMany(
    { _id: { $in: [old, held] } },
    { $set: { lastActivityAt: new Date(Date.now() - 100 * day) } },
  );
  const now = new Date();
  assert.equal(await upkeep.expire(now, { orgId }), 0, 'kept until deleted, by default');
  const saved = await ok('PUT', '/privacy/contact-retention', { days: 90, revision: 1 });
  assert.equal(saved.contactRetentionDays, 90);
  assert.equal(await upkeep.expire(now, { orgId }), 1);
  assert.equal((await db.contacts.findOne({ _id: old })).state, 'deleted');
  assert.equal((await db.contacts.findOne({ _id: held })).state, 'active');
  assert.equal((await db.contacts.findOne({ _id: recent })).state, 'active');
  // Restoring counts as activity, so the next sweep leaves it alone.
  await ok('POST', `/contacts/${old}/restore`);
  assert.equal(await upkeep.expire(now, { orgId }), 0);
  await ok('PUT', '/privacy/contact-retention', { days: null, revision: 2 });
  assert.equal((await ok('GET', '/privacy')).contactRetentionDays, undefined, 'older dashboard');
  assert.equal((await db.privacySettings.findOne({ orgId })).contactRetentionDays, undefined);
});

test('a restricted contact is left alone until the restriction is lifted', async (context) => {
  const { site, settle, ok, call, contactOf } = await start(context);
  await site.answer({ email: 'held@example.test', name: 'Before' });
  await settle();
  const { _id } = await contactOf('held@example.test');
  await ok('POST', `/contacts/${_id}/restrict`);
  await site.answer({ email: 'held@example.test', name: 'After' });
  await settle();
  assert.equal((await ok('GET', `/contacts/${_id}`)).name, 'Before');
  for (const [method, path, body] of [
    ['PATCH', '', { status: 'contacted' }],
    ['DELETE', ''],
    ['POST', '/notes', { text: 'Synthetic' }],
    ['POST', '/marketing', { status: 'unsubscribed' }],
  ]) {
    assert.equal(
      (await call(method, `/contacts/${_id}${path}`, body)).body.code,
      'contact_restricted',
    );
  }
  assert.deepEqual(await ok('POST', '/contacts/bulk', { action: 'delete', ids: [_id] }), {
    changed: 0,
    skipped: 1,
  });
  const after = await ok('POST', `/contacts/${_id}/unrestrict`);
  assert.deepEqual([after.name, after.submissionCount], ['After', 2]);
});

test('existing responses are backfilled once, and missed ones are found', async (context) => {
  const { site, scope, upkeep, db, orgId, contactOf, ok } = await start(context);
  const ids = [];
  for (let index = 0; index < 7; index += 1) {
    ids.push(await site.answer({ email: `past-${index % 3}@example.test`, name: `P${index}` }));
  }
  const withdrawn = await site.answer(
    { email: 'past-0@example.test' },
    { marketingConsent: true, consentVersion: 1 },
  );
  // As it was before contacts: no jobs, and a withdrawal that left no opt-out of its own.
  await db.jobs.deleteMany({ orgId });
  await db.consentRecords.updateOne(
    { submissionId: withdrawn },
    { $set: { status: 'withdrawn', updatedAt: new Date() } },
  );
  await db.submissions.updateMany(
    { orgId },
    { $set: { receivedAt: new Date(Date.now() - 3_600_000) } },
  );
  assert.equal(await upkeep.reconcile(new Date(), { orgId }), 8);
  assert.equal(await db.jobs.countDocuments({ orgId, type: contactSyncJob }), 8);

  assert.equal(await upkeep.backfill(scope), 8);
  assert.equal(await db.contacts.countDocuments({ orgId }), 3);
  assert.equal((await contactOf('past-0@example.test')).marketing.status, 'unsubscribed');
  const before = await db.contacts.find({ orgId }).toArray();
  assert.equal(await upkeep.backfill(scope), 0);
  assert.deepEqual(await db.contacts.find({ orgId }).toArray(), before);
  await ok('POST', '/contacts/search', {});
});

test('another workspace sees and changes nothing', async (context) => {
  const { ok, add, workspace, site, db } = await start(context);
  const id = await add({ email: 'mine@example.test' });
  const { id: tagId } = await ok('POST', '/contact-tags', { name: 'Mine' });
  const other = await workspace();
  const theirs = (method, path, body) =>
    site.dashboard(`/api/v1/organizations/${other.orgId}${path}`, {
      method,
      body,
      cookie: other.owner,
    });
  assert.equal((await theirs('POST', '/contacts/search', {})).body.total, 0);
  for (const [method, path, body] of [
    ['GET', `/contacts/${id}`],
    ['GET', `/contacts/${id}/activity`],
    ['PATCH', `/contacts/${id}`, { status: 'customer' }],
    ['DELETE', `/contacts/${id}`],
    ['POST', `/contacts/${id}/erase`, { confirm: 'mine@example.test' }],
    ['PATCH', `/contact-tags/${tagId}`, { name: 'Theirs' }],
  ]) {
    assert.equal((await theirs(method, path, body)).status, 404, `${method} ${path}`);
  }
  assert.deepEqual((await theirs('POST', '/contacts/bulk', { action: 'delete', ids: [id] })).body, {
    changed: 0,
    skipped: 1,
  });
  // The same address there is a different contact.
  const same = await theirs('POST', '/contacts', {
    email: 'mine@example.test',
    operationId: randomUUID(),
  });
  assert.equal(same.status, 201);
  assert.equal((await db.contacts.findOne({ _id: id })).status, 'new');
});
