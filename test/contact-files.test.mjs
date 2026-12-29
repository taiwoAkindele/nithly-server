import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readCsv } from '../dist/common/csv.js';
import {
  ContactImports,
  importJob,
  readRow,
  suggestMapping,
} from '../dist/modules/contacts/contact-imports.js';
import { systemScope } from '../dist/platform/access/scopes.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { appOrigin, startApiFixture } from './api-fixture.mjs';

const limits = { rows: 5, columns: 4, cell: 50 };
const bytes = (text) => new TextEncoder().encode(text);
const refusal = (input, reason) =>
  assert.throws(
    () => readCsv(typeof input === 'string' ? bytes(input) : input, limits),
    (error) => error.reason === reason,
    reason,
  );

test('CSV files are read as spreadsheets write them, within limits', () => {
  const read = readCsv(
    bytes('\uFEFFName,Note\r\n"Bello, Ada","She said ""hi""\nand left"\r\n\r\n,\r\nBola,\r\n'),
    limits,
  );
  assert.deepEqual(read.headings, ['Name', 'Note']);
  assert.deepEqual(read.rows, [
    { line: 2, cells: ['Bello, Ada', 'She said "hi"\nand left'] },
    { line: 6, cells: ['Bola', ''] },
  ]);
  assert.deepEqual(readCsv(bytes('a;b\n1,5;2'), limits).rows[0].cells, ['1,5', '2']);
  assert.deepEqual(readCsv(bytes('a\tb\r1\t2'), limits).rows[0].cells, ['1', '2']);
  assert.deepEqual(readCsv(bytes('a,b\n5" pipe,x'), limits).rows[0].cells, ['5" pipe', 'x']);

  refusal('', 'empty');
  refusal('Only,Headings\n', 'empty');
  refusal('a\n"open', 'quotes');
  refusal('a\n"b"c', 'quotes');
  refusal(`a\n${'1\n'.repeat(6)}`, 'rows');
  refusal('a,b,c,d,e\n1', 'columns');
  refusal(`a\n${'x'.repeat(51)}`, 'cell');
  refusal(Uint8Array.from([0x61, 0x0a, 0xe9]), 'encoding');
  refusal(new Uint8Array(Buffer.from('a\nb', 'utf16le')), 'encoding');
});

test('columns are suggested from their headings and rows are checked', () => {
  const mapping = suggestMapping(['E-mail Address', 'Full Name', 'Phone No.', 'Notes', 'TAGS']);
  assert.deepEqual(mapping, { email: 0, fullName: 1, phone: 2, tags: 4 });
  const row = (...cells) => readRow(cells, mapping);
  assert.deepEqual(row(' ADA@example.test ', 'Ada', "'+234 801 000 0000", 'x', 'a; B|a'), {
    ok: true,
    email: 'ada@example.test',
    values: { fullName: 'Ada', phone: '+234 801 000 0000' },
    tags: ['a', 'B'],
  });
  assert.equal(row('nope', 'Ada').problem, 'invalid_email');
  assert.equal(row('', 'Ada', 'call me').problem, 'invalid_phone');
  assert.equal(row('', '', '').problem, 'no_identity');
  assert.equal(row('', 'x'.repeat(900)).problem, 'too_long');
});

const start = async (context) => {
  const fixture = await startApiFixture(context);
  const { app, db, send } = fixture;
  const workspace = await fixture.workspace();
  const site = await fixture.website(workspace);
  const { orgId, owner } = workspace;
  const base = `/api/v1/organizations/${orgId}`;
  const call = (method, path, body, cookie = owner) =>
    site.dashboard(`${base}${path}`, { method, body, cookie });
  const upload = (csv, cookie = owner, type = 'text/csv') =>
    send(`${base}/contact-imports`, {
      host: new URL(appOrigin).host,
      body: csv,
      headers: { Origin: appOrigin, Cookie: cookie, 'Content-Type': type },
    });
  const runner = app.get(JobRunner);
  const run = async (importId) => runner.runOnce({ keys: [`${importJob}:${importId}`] });
  /** Uploads, checks and starts; returns the checked import. */
  const prepare = async (csv, options = {}) => {
    const { body: uploaded } = await upload(csv);
    assert.equal(uploaded.state, 'uploaded', JSON.stringify(uploaded));
    const checked = await call('PUT', `/contact-imports/${uploaded.id}/options`, {
      ...uploaded.options,
      ...options,
    });
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    return checked.body;
  };
  const get = async (id) => (await call('GET', `/contact-imports/${id}`)).body;
  return { ...fixture, ...workspace, site, call, upload, prepare, run, get, app, db };
};

test('an import says what it will do, then does exactly that', async (context) => {
  const { call, prepare, run, get, db, orgId } = await start(context);
  const add = (body) => call('POST', '/contacts', { operationId: randomUUID(), ...body });
  await add({ email: 'has@example.test', values: { fullName: 'Kept Name' } });
  const { body: held } = await add({ email: 'held@example.test' });
  await call('POST', `/contacts/${held.id}/restrict`);

  const csv = [
    'Email,Name,Phone,Tags',
    'new@example.test,New Person,08011111111,Fair',
    'has@example.test,Other Name,08022222222,',
    'HELD@example.test,Held,,',
    'new@example.test,Twice,,',
    'broken,Broken,,',
    ',No Email,08033333333,fair; VIP',
    ',,,Fair',
  ].join('\n');
  const checked = await prepare(csv, {
    marketing: { status: 'subscribed', note: 'Signed up at the fair.' },
  });
  assert.equal(checked.state, 'checked');
  assert.deepEqual(checked.counts, { created: 2, updated: 1, unchanged: 0, skipped: 4 });
  assert.equal(checked.withoutEmail, 1);
  assert.deepEqual(checked.columns[0].samples.length, 3);
  assert.equal(await db.contacts.countDocuments({ orgId }), 2, 'checking changes nothing');

  await call('POST', `/contact-imports/${checked.id}/start`);
  await call('POST', `/contact-imports/${checked.id}/start`);
  await run(checked.id);
  const done = await get(checked.id);
  assert.equal(done.state, 'finished');
  assert.deepEqual(done.counts, checked.counts);
  assert.deepEqual(Object.fromEntries(done.problems.map(({ problem, rows }) => [problem, rows])), {
    restricted: 1,
    repeated: 1,
    invalid_email: 1,
    no_identity: 1,
  });
  const has = await db.contacts.findOne({ orgId, email: 'has@example.test' });
  assert.equal(has.values.fullName.value, 'Kept Name', 'only blanks are filled');
  assert.equal(has.values.phone.value, '08022222222');
  assert.equal(has.marketing.status, 'subscribed');
  assert.equal(await db.contactTags.countDocuments({ orgId }), 2, 'one tag per name');
  const made = await db.contacts.findOne({ orgId, email: 'new@example.test' });
  assert.equal(made.values.fullName.value, 'New Person');
  assert.equal(made.origin, 'import');

  const skipped = await call('GET', `/contact-imports/${checked.id}/skipped`);
  assert.match(skipped.headers['content-type'], /text\/csv/);
  assert.match(skipped.body, /"6","The email isn’t valid","broken"/);
  // Imported rows no longer hold anyone's details.
  const rows = await db.contactImportRows.find({ importId: checked.id }).toArray();
  assert.ok(!JSON.stringify(rows.filter(({ result }) => result !== 'skipped')).includes('@'));
  assert.equal(JSON.parse((await call('GET', '/contact-imports')).body).length, 1);
});

test('an import can update people, but never undoes an opt-out', async (context) => {
  const { call, prepare, run, db, orgId } = await start(context);
  const { body } = await call('POST', '/contacts', {
    email: 'out@example.test',
    values: { fullName: 'Old Name' },
    operationId: randomUUID(),
  });
  await call('POST', `/contacts/${body.id}/marketing`, { status: 'unsubscribed' });
  const checked = await prepare('Email,Name\nout@example.test,New Name', {
    existing: 'update',
    marketing: { status: 'subscribed', note: 'From our old list.' },
  });
  await call('POST', `/contact-imports/${checked.id}/start`);
  await run(checked.id);
  const contact = await db.contacts.findOne({ orgId, email: 'out@example.test' });
  assert.equal(contact.values.fullName.value, 'New Name');
  assert.equal(contact.marketing.status, 'unsubscribed');
  assert.equal(contact.marketing.reviewNeeded, undefined);
  assert.equal(await db.consentRecords.countDocuments({ orgId }), 0);

  // And it can record opt-outs, for people who aren't contacts yet too.
  const outs = await prepare('Email\nleft@example.test', {
    marketing: { status: 'unsubscribed', note: 'Asked by email.' },
  });
  await call('POST', `/contact-imports/${outs.id}/start`);
  await run(outs.id);
  const left = await db.contacts.findOne({ orgId, email: 'left@example.test' });
  assert.equal(left.marketing.status, 'unsubscribed');
});

test('an interrupted import continues without repeating a row', async (context) => {
  const { app, call, prepare, get, db, orgId } = await start(context);
  const lines = Array.from({ length: 350 }, (_, index) =>
    index % 7 === 6 ? `,Person ${index}` : `row-${index}@example.test,Person ${index}`,
  );
  // A repeat of the first row, far enough on to be in another batch.
  const checked = await prepare(`Email,Name\n${lines.join('\n')}\nrow-0@example.test,Again`);
  await call('POST', `/contact-imports/${checked.id}/start`);
  const imports = app.get(ContactImports);
  const scope = systemScope(orgId, 'job');
  // Stops after some batches, as a restart would, then runs twice at once, as an expired lease can.
  let looks = 0;
  const signal = {
    get aborted() {
      looks += 1;
      return looks > 2;
    },
  };
  await assert.rejects(imports.run(scope, checked.id, signal));
  const partial = await get(checked.id);
  assert.equal(partial.state, 'running');
  assert.equal(partial.processed, 200);
  const other = await prepare('Email\nsecond@example.test');
  const refused = await call('POST', `/contact-imports/${other.id}/start`);
  assert.equal(refused.body.code, 'import_running');

  await Promise.all([imports.run(scope, checked.id), imports.run(scope, checked.id)]);
  const done = await get(checked.id);
  assert.equal(done.state, 'finished');
  assert.equal(done.processed, 351);
  assert.deepEqual(done.counts, checked.counts);
  assert.deepEqual(done.counts, { created: 350, updated: 0, unchanged: 0, skipped: 1 });
  assert.equal(await db.contacts.countDocuments({ orgId }), 350);
  assert.equal(await db.contactActivity.countDocuments({ orgId }), 350);
});

test('someone erased during an import isn’t brought back by it', async (context) => {
  const { app, call, prepare, db, orgId } = await start(context);
  const lines = Array.from({ length: 120 }, (_, index) => `gone-${index}@example.test,Person`);
  const checked = await prepare(`Email,Name\n${lines.join('\n')}`);
  await call('POST', `/contact-imports/${checked.id}/start`);
  const erase = (index) => {
    const email = `gone-${index}@example.test`;
    return call('POST', '/personal-data/delete', { email, confirm: email });
  };
  await Promise.all([
    app.get(ContactImports).run(systemScope(orgId, 'job'), checked.id),
    erase(3),
    erase(60),
    erase(119),
  ]);
  for (const index of [3, 60, 119]) {
    const email = `gone-${index}@example.test`;
    assert.equal(await db.contacts.countDocuments({ orgId, email }), 0, email);
  }
  assert.equal(await db.contacts.countDocuments({ orgId }), 117);
});

test('files and choices that can’t be imported are refused, and can be thrown away', async (context) => {
  const { call, upload, prepare, db, orgId, member } = await start(context);
  assert.equal((await upload('Email\na@example.test', member)).status, 403);
  assert.equal((await upload('{}', undefined, 'application/json')).body.code, 'import_invalid');
  assert.equal((await upload('Email\n"open')).body.code, 'import_invalid');
  const large = await upload(`Email\n${'a'.repeat(5 * 1024 * 1024)}`);
  assert.equal(large.body.code, 'import_invalid');
  assert.equal(await db.contactImportRows.countDocuments({ orgId }), 0);

  const { body } = await upload('Email,Name\na@example.test,A');
  const options = `/contact-imports/${body.id}/options`;
  for (const mapping of [{}, { tags: 1 }, { email: 0, fullName: 0 }, { email: 5 }]) {
    assert.equal((await call('PUT', options, { ...body.options, mapping })).status, 422);
  }
  assert.equal((await call('POST', `/contact-imports/${body.id}/start`)).status, 409);
  const checked = await prepare('Email\nb@example.test');
  assert.equal((await call('DELETE', `/contact-imports/${checked.id}`)).status, 200);
  assert.equal(await db.contactImportRows.countDocuments({ importId: checked.id }), 0);
});

test('an export holds what was chosen, safely, and works once', async (context) => {
  const { call, send, owner, member, db, orgId } = await start(context);
  const add = async (body) =>
    (await call('POST', '/contacts', { operationId: randomUUID(), ...body })).body.id;
  await add({
    email: 'one@example.test',
    values: { fullName: '=HYPERLINK("x")', phone: '+2348011111111' },
  });
  const two = await add({
    email: 'two@example.test',
    values: { fullName: 'Two' },
    status: 'customer',
  });
  const held = await add({ email: 'held@example.test' });
  await call('POST', `/contacts/${held}/restrict`);
  const download = (ticket, cookie = owner) =>
    send('/api/v1/exports/download', {
      host: new URL(appOrigin).host,
      headers: { Origin: appOrigin, Cookie: cookie },
      body: { ticket },
    });
  const all = (await call('POST', '/contact-exports', {})).body;
  assert.equal(all.rows, 2, 'restricted contacts are left out');
  assert.equal((await download(all.ticket, member)).status, 404);
  const file = await download(all.ticket);
  assert.match(file.body, /"'=HYPERLINK\(""x""\)"/);
  assert.match(file.body, /"'\+2348011111111"/);
  assert.ok(!file.body.includes('held@'));
  assert.equal((await download(all.ticket)).status, 404);

  const filtered = (await call('POST', '/contact-exports', { filters: { status: ['customer'] } }))
    .body;
  assert.equal(filtered.rows, 1);
  // Someone deleted between asking and downloading isn't in the file.
  const chosen = (await call('POST', '/contact-exports', { ids: [two] })).body;
  await call('DELETE', `/contacts/${two}`);
  assert.ok(!(await download(chosen.ticket)).body.includes('two@'));
  // Losing the permission in that minute refuses it.
  const lost = (await call('POST', '/contact-exports', {})).body;
  await db.memberships.updateOne({ orgId, role: 'owner' }, { $set: { role: 'member' } });
  assert.equal((await download(lost.ticket)).status, 403);
  const audit = await db.auditEvents.find({ orgId, action: 'contacts.exported' }).toArray();
  assert.deepEqual(
    audit.map(({ details }) => details),
    [{ contacts: 2 }, { contacts: 1 }],
  );
});
