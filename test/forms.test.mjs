import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { formDraftInput, formLimits, formRequestLimitBytes } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { formsPerWebsite } from '../dist/modules/forms/forms.service.js';

const origin = 'http://127.0.0.1:5173';

const privacy = {
  policyUrl: null,
  retentionDays: null,
  marketingConsent: null,
};

/**
 * One API on the test database. People get sessions written directly, so these tests don't
 * spend the shared sign-in rate limit.
 */
const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: origin,
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      JOB_RUNNER: 'off',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const url = await app.getUrl();
  const db = databaseOf(app);

  const call = async (path, cookie, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: {
        Origin: origin,
        Accept: 'application/json;v=2',
        'Content-Type': 'application/json',
        Cookie: cookie,
      },
      ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };
  const person = async () => {
    const userId = randomUUID();
    await db.users.insertOne({
      _id: userId,
      issuer: 'synthetic',
      subject: userId,
      email: `${userId}@example.test`,
      firstName: 'Ada',
    });
    const token = randomBytes(32).toString('base64url');
    await db.sessions.insertOne({
      _id: tokenHash(token),
      userId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return { userId, cookie: `nithly_session=${token}` };
  };
  /** A workspace with an owner, a member and an active website. */
  const workspace = async () => {
    const owner = await person();
    const member = await person();
    const created = await call('/organizations', owner.cookie, {
      name: 'Synthetic workspace',
      operationId: randomUUID(),
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const orgId = created.body.id;
    await db.memberships.insertOne({
      _id: randomUUID(),
      orgId,
      userId: member.userId,
      role: 'member',
    });
    const site = await call(`/organizations/${orgId}/websites`, owner.cookie, {
      name: 'Synthetic site',
      domain: `${randomUUID().slice(0, 8)}.example.test`,
      operationId: randomUUID(),
    });
    assert.equal(site.status, 201, JSON.stringify(site.body));
    return { orgId, owner, member, websiteId: site.body.id };
  };
  const forms = (orgId, cookie) => {
    const base = `/organizations/${orgId}/forms`;
    return {
      list: (query = '') => call(`${base}${query}`, cookie),
      create: (body) => call(base, cookie, { operationId: randomUUID(), ...body }),
      get: (formId) => call(`${base}/${formId}`, cookie),
      rename: (formId, body) => call(`${base}/${formId}`, cookie, body, 'PATCH'),
      save: (formId, body) => call(`${base}/${formId}/draft`, cookie, body, 'PUT'),
      publish: (formId, draftRevision) =>
        call(`${base}/${formId}/publish`, cookie, { draftRevision }),
      act: (formId, action) => call(`${base}/${formId}/${action}`, cookie, {}),
      test: (formId, body) => call(`${base}/${formId}/test-submissions`, cookie, body),
    };
  };
  const events = (orgId, action) => db.auditEvents.countDocuments({ orgId, action });
  return { db, call, person, workspace, forms, events };
};

/** The starter draft with privacy written, a name field and a topic choice, ready to publish. */
const completed = (draft) => ({
  ...draft,
  fields: [
    { id: 'new_name', type: 'short_text', label: 'Name', required: true, maxLength: 120 },
    ...draft.fields,
    {
      id: 'new_topic',
      type: 'single_choice',
      label: 'Topic',
      required: false,
      options: [
        { id: 'new_sales', label: 'Sales' },
        { id: 'new_support', label: 'Support' },
      ],
    },
  ],
  privacy,
});

test('forms are created once per request, within the website limit, and read by members', async (context) => {
  const { db, workspace, forms, events } = await start(context);
  const { orgId, owner, member, websiteId } = await workspace();
  const api = forms(orgId, owner.cookie);

  const operationId = randomUUID();
  const created = await api.create({ websiteId, name: 'Contact', operationId });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const form = created.body;
  assert.equal(form.status, 'draft');
  assert.equal(form.website.id, websiteId);
  assert.equal(form.currentVersion, null);
  assert.equal(form.draftChanged, true);
  assert.equal(form.draft.fields.length, 1);
  assert.equal(form.draft.fields[0].type, 'email');
  assert.equal(form.draft.emailFieldId, form.draft.fields[0].id);
  assert.match(form.draft.fields[0].id, /^fld_[A-Za-z0-9_-]{16}$/);
  // The starter can be published as it is: no privacy text is required.
  assert.deepEqual(form.problems, []);

  const replay = await api.create({ websiteId, name: 'Contact', operationId });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.id, form.id);
  assert.equal(
    (await api.create({ websiteId, name: 'Other', operationId })).body.code,
    'operation_conflict',
  );
  assert.equal(await events(orgId, 'form.created'), 1);

  const memberApi = forms(orgId, member.cookie);
  assert.equal((await memberApi.get(form.id)).status, 200);
  assert.equal((await memberApi.list()).body.total, 1);
  assert.equal((await memberApi.create({ websiteId, name: 'Nope' })).status, 403);
  assert.equal(
    (await memberApi.save(form.id, { draftRevision: 0, draft: form.draft })).status,
    403,
  );
  assert.equal((await memberApi.act(form.id, 'archive')).status, 403);

  const stranger = await workspace();
  const strangerApi = forms(orgId, stranger.owner.cookie);
  assert.equal((await strangerApi.get(form.id)).status, 404);
  assert.equal((await forms(stranger.orgId, stranger.owner.cookie).get(form.id)).status, 404);
  assert.equal(
    (await forms(stranger.orgId, stranger.owner.cookie).create({ websiteId, name: 'X' })).status,
    404,
  );

  // The limit counts forms that aren't archived, per website.
  const now = new Date();
  await db.forms.insertMany(
    Array.from({ length: formsPerWebsite - 1 }, () => ({
      _id: randomUUID(),
      orgId,
      websiteId,
      publicId: randomBytes(16).toString('base64url'),
      name: 'Filler',
      status: 'draft',
      draft: form.draft,
      draftRevision: 0,
      revision: 0,
      createdBy: owner.userId,
      createdAt: now,
      updatedAt: now,
      operationId: randomUUID(),
      requestDigest: 'synthetic',
    })),
  );
  assert.equal((await api.create({ websiteId, name: 'One too many' })).body.code, 'form_limit');
  assert.equal((await api.act(form.id, 'archive')).status, 200);
  assert.equal((await api.create({ websiteId, name: 'Now there is room' })).status, 201);
  assert.equal((await api.act(form.id, 'restore')).body.code, 'form_limit');

  const list = await api.list(`?websiteId=${websiteId}&pageSize=5&sort=name&direction=asc`);
  assert.equal(list.body.total, formsPerWebsite);
  assert.equal(list.body.items.length, 5);
  assert.deepEqual(Object.keys(list.body.items[0]).sort(), [
    'currentVersion',
    'id',
    'name',
    'status',
    'updatedAt',
    'website',
  ]);
  assert.equal((await api.list('?status=archived')).body.items[0].id, form.id);
  assert.equal((await api.list('?q=room')).body.total, 1);
});

test('drafts keep stable identifiers, refuse stale saves and never revive removed fields', async (context) => {
  const { workspace, forms } = await start(context);
  const { orgId, owner, websiteId } = await workspace();
  const api = forms(orgId, owner.cookie);
  const form = (await api.create({ websiteId, name: 'Contact' })).body;
  const emailId = form.draft.fields[0].id;

  const saved = await api.save(form.id, { draftRevision: 0, draft: completed(form.draft) });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const draft = saved.body.draft;
  assert.equal(saved.body.draftRevision, 1);
  assert.equal(draft.fields.length, 3);
  assert.equal(draft.fields[1].id, emailId);
  assert.equal(draft.emailFieldId, emailId);
  const [name, , topic] = draft.fields;
  assert.match(name.id, /^fld_/);
  assert.ok(topic.options.every((option) => /^opt_/.test(option.id)));
  assert.deepEqual(saved.body.problems, []);

  // The new reference became a new identifier; the email field could also point at a new field.
  const repointed = await api.save(form.id, {
    draftRevision: 1,
    draft: {
      ...draft,
      fields: [
        ...draft.fields,
        { id: 'new_work', type: 'email', label: 'Work email', required: false },
      ],
      emailFieldId: 'new_work',
    },
  });
  assert.equal(repointed.status, 200, JSON.stringify(repointed.body));
  const workId = repointed.body.draft.fields[3].id;
  assert.match(workId, /^fld_/);
  assert.equal(repointed.body.draft.emailFieldId, workId);

  assert.equal((await api.save(form.id, { draftRevision: 1, draft })).body.code, 'stale_form');

  // Remove the name field, then try to bring it back by its old identifier.
  const withoutName = { ...repointed.body.draft, fields: repointed.body.draft.fields.slice(1) };
  const removed = await api.save(form.id, { draftRevision: 2, draft: withoutName });
  assert.equal(removed.status, 200);
  const revived = await api.save(form.id, {
    draftRevision: 3,
    draft: { ...withoutName, fields: [name, ...withoutName.fields] },
  });
  assert.equal(revived.status, 422);
  assert.equal(revived.body.code, 'validation_failed');

  // A field keeps its type; changing it means a new field.
  const retyped = withoutName.fields.map((field) =>
    field.id === workId
      ? { id: workId, type: 'short_text', label: 'Work', required: false, maxLength: 50 }
      : field,
  );
  assert.equal(
    (
      await api.save(form.id, {
        draftRevision: 3,
        draft: { ...withoutName, fields: retyped, emailFieldId: emailId },
      })
    ).status,
    422,
  );

  // An option can't move to another field, or be invented with a stored-looking identifier.
  const choice = withoutName.fields.find((field) => field.type === 'single_choice');
  const strayOption = {
    ...withoutName,
    fields: [
      ...withoutName.fields,
      {
        id: 'new_other',
        type: 'multiple_choice',
        label: 'Other',
        required: false,
        options: [{ id: choice.options[0].id, label: 'Moved' }],
      },
    ],
  };
  assert.equal((await api.save(form.id, { draftRevision: 3, draft: strayOption })).status, 422);
  assert.equal((await api.get(form.id)).body.draftRevision, 3);

  // Drafts may be incomplete; publishing lists what's missing.
  const blank = await api.save(form.id, {
    draftRevision: 3,
    draft: {
      ...withoutName,
      title: '',
      fields: [
        ...withoutName.fields,
        { id: 'new_x', type: 'single_choice', label: '', required: true, options: [] },
      ],
    },
  });
  assert.equal(blank.status, 200, JSON.stringify(blank.body));
  assert.ok(blank.body.problems.some(({ message }) => message === 'Add a title.'));
  assert.ok(
    blank.body.problems.some(({ fieldId }) => fieldId === blank.body.draft.fields.at(-1).id),
  );
  assert.equal((await api.publish(form.id, 4)).status, 422);
});

test('publishing creates immutable versions from exactly the previewed draft', async (context) => {
  const { db, workspace, forms, events } = await start(context);
  const { orgId, owner, websiteId } = await workspace();
  const api = forms(orgId, owner.cookie);
  const form = (await api.create({ websiteId, name: 'Contact' })).body;
  const ready = (await api.save(form.id, { draftRevision: 0, draft: completed(form.draft) })).body;

  assert.equal((await api.publish(form.id, 0)).body.code, 'stale_form');
  const first = await api.publish(form.id, 1);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, 'live');
  assert.equal(first.body.currentVersion, 1);
  assert.equal(first.body.draftChanged, false);
  assert.equal(first.body.versions.length, 1);
  assert.equal(first.body.versions[0].publishedBy.id, owner.userId);

  // Publishing an unchanged draft changes nothing.
  assert.equal((await api.publish(form.id, 1)).body.currentVersion, 1);
  assert.equal(await events(orgId, 'form.published'), 1);

  const edited = await api.save(form.id, {
    draftRevision: 1,
    draft: { ...ready.draft, title: 'Talk to us' },
  });
  assert.equal(edited.body.draftChanged, true);
  const second = await api.publish(form.id, 2);
  assert.equal(second.body.currentVersion, 2);
  const versions = await db.formVersions
    .find({ formId: form.id }, { sort: { version: 1 } })
    .toArray();
  assert.equal(versions.length, 2);
  assert.equal(versions[0].definition.title, 'Contact');
  assert.ok(versions[0].retiredAt);
  assert.equal(versions[1].definition.title, 'Talk to us');
  assert.equal(versions[1].retiredAt, undefined);
  assert.equal(await events(orgId, 'form.published'), 2);
  const audit = await db.auditEvents.find({ orgId, 'resource.type': 'form' }).toArray();
  assert.equal(JSON.stringify(audit).includes('Talk to us'), false);
});

test('forms saved with the retired privacy settings read, compare and publish without them', async (context) => {
  const { db, workspace, forms, events } = await start(context);
  const { orgId, owner, websiteId } = await workspace();
  const api = forms(orgId, owner.cookie);
  const form = (await api.create({ websiteId, name: 'Contact' })).body;
  assert.deepEqual(form.draft.privacy, privacy);
  await api.save(form.id, { draftRevision: 0, draft: completed(form.draft) });
  assert.equal((await api.publish(form.id, 1)).status, 200);

  // As stored before 2026-12-23: a purpose, lawful basis and notice on the draft and the version.
  const retired = {
    'privacy.purpose': 'To reply to your enquiry.',
    'privacy.lawfulBasis': 'legitimate_interests',
    'privacy.notice': 'A retired synthetic notice.',
  };
  const prefixed = (prefix) =>
    Object.fromEntries(Object.entries(retired).map(([key, value]) => [`${prefix}.${key}`, value]));
  await db.forms.updateOne({ _id: form.id }, { $set: prefixed('draft') });
  await db.formVersions.updateOne({ formId: form.id }, { $set: prefixed('definition') });

  const read = (await api.get(form.id)).body;
  assert.deepEqual(read.draft.privacy, privacy);
  assert.equal(read.draftChanged, false);
  assert.deepEqual(read.problems, []);
  // Publishing the same form again is still a no-op.
  assert.equal((await api.publish(form.id, 1)).body.currentVersion, 1);
  assert.equal(await events(orgId, 'form.published'), 1);
  // Saving the draft drops the retired keys from it.
  const saved = await api.save(form.id, { draftRevision: 1, draft: read.draft });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual((await db.forms.findOne({ _id: form.id })).draft.privacy, privacy);
  // A dashboard still sending them is refused.
  const stale = await api.save(form.id, {
    draftRevision: 2,
    draft: { ...read.draft, privacy: { ...privacy, notice: 'Old' } },
  });
  assert.equal(stale.status, 422);
});

test('forms close, reopen, archive and restore; archived forms and websites refuse changes', async (context) => {
  const { db, workspace, forms } = await start(context);
  const { orgId, owner, websiteId } = await workspace();
  const api = forms(orgId, owner.cookie);
  const form = (await api.create({ websiteId, name: 'Contact' })).body;
  await api.save(form.id, { draftRevision: 0, draft: completed(form.draft) });

  assert.equal((await api.act(form.id, 'close')).body.code, 'conflict');
  await api.publish(form.id, 1);
  const closed = await api.act(form.id, 'close');
  assert.equal(closed.body.status, 'closed');
  const again = await api.act(form.id, 'close');
  assert.equal(again.body.revision, closed.body.revision);

  // Publishing while closed prepares the next version without reopening.
  const current = (await api.get(form.id)).body;
  await api.save(form.id, {
    draftRevision: current.draftRevision,
    draft: { ...current.draft, title: 'Next' },
  });
  const republished = await api.publish(form.id, current.draftRevision + 1);
  assert.equal(republished.body.status, 'closed');
  assert.equal(republished.body.currentVersion, 2);

  assert.equal((await api.act(form.id, 'reopen')).body.status, 'live');
  const archived = await api.act(form.id, 'archive');
  assert.equal(archived.body.status, 'archived');
  assert.ok(archived.body.archivedAt);
  assert.equal(
    (await api.rename(form.id, { revision: archived.body.revision, name: 'X' })).body.code,
    'form_archived',
  );
  assert.equal(
    (
      await api.save(form.id, {
        draftRevision: archived.body.draftRevision,
        draft: archived.body.draft,
      })
    ).body.code,
    'form_archived',
  );
  assert.equal((await api.act(form.id, 'reopen')).body.code, 'form_archived');
  const restored = await api.act(form.id, 'restore');
  assert.equal(restored.body.status, 'closed');
  assert.equal(restored.body.archivedAt, null);

  const draftOnly = (await api.create({ websiteId, name: 'Never published' })).body;
  await api.act(draftOnly.id, 'archive');
  assert.equal((await api.act(draftOnly.id, 'restore')).body.status, 'draft');

  const renamed = await api.rename(form.id, {
    revision: restored.body.revision,
    name: 'Contact us',
  });
  assert.equal(renamed.body.name, 'Contact us');
  assert.equal(
    (await api.rename(form.id, { revision: restored.body.revision, name: 'Stale' })).body.code,
    'stale_form',
  );

  await db.websites.updateOne({ _id: websiteId }, { $set: { status: 'archived' } });
  assert.equal((await api.act(form.id, 'reopen')).body.code, 'website_archived');
  const fresh = (await api.get(form.id)).body;
  assert.equal((await api.publish(form.id, fresh.draftRevision)).body.code, 'website_archived');
  assert.equal(
    (await api.create({ websiteId, name: 'On archived' })).body.code,
    'website_archived',
  );
  assert.equal(fresh.website.productionEligible, false);
});

test('an older dashboard that still offers test sending is refused, and nothing is stored', async (context) => {
  const { db, workspace, forms } = await start(context);
  const { orgId, owner, member, websiteId } = await workspace();
  const api = forms(orgId, owner.cookie);
  const form = (await api.create({ websiteId, name: 'Contact' })).body;
  const body = {
    attemptId: randomUUID(),
    draftRevision: 0,
    answers: { [form.draft.fields[0].id]: 'ada@example.test' },
    marketingConsent: false,
  };
  const refused = await api.test(form.id, body);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'conflict', 'a code those dashboards know');
  assert.match(refused.body.message, /Reload Nithly/);
  assert.equal(await db.submissions.countDocuments({ orgId }), 0);
  assert.equal((await api.test(randomUUID(), body)).status, 404);
  assert.equal((await forms(orgId, member.cookie).test(form.id, body)).status, 403);
});

test('form requests have their own body limit, sized for the largest draft', async (context) => {
  const { call, workspace, forms } = await start(context);
  const { orgId, owner, websiteId } = await workspace();
  const api = forms(orgId, owner.cookie);
  const form = (await api.create({ websiteId, name: 'Contact' })).body;

  // Every text at its limit, in three-byte characters, with the most options a form may have.
  const wide = (length) => 'ह'.repeat(length);
  const perField = Math.floor(formLimits.totalOptions / formLimits.fields);
  const largest = {
    title: wide(formLimits.title),
    intro: wide(formLimits.intro),
    successMessage: wide(formLimits.successMessage),
    fields: Array.from({ length: formLimits.fields }, (_, index) => ({
      id: `new_${index}`,
      type: 'multiple_choice',
      label: wide(formLimits.label),
      help: wide(formLimits.help),
      required: false,
      options: Array.from(
        { length: perField + (index < formLimits.totalOptions % formLimits.fields ? 1 : 0) },
        (_, option) => ({
          id: `new_${index}_${option}`,
          label: wide(formLimits.optionLabel),
        }),
      ),
    })),
    emailFieldId: null,
    privacy: {
      policyUrl: `https://example.test/${'p'.repeat(2000)}`,
      retentionDays: 365,
      marketingConsent: {
        purpose: wide(formLimits.purpose),
        wording: wide(formLimits.consentWording),
      },
    },
  };
  assert.equal(formDraftInput.safeParse(largest).success, true);
  const payload = JSON.stringify({ draftRevision: 0, draft: largest });
  assert.ok(
    Buffer.byteLength(payload) <= formRequestLimitBytes,
    `${Buffer.byteLength(payload)} bytes`,
  );
  const saved = await api.save(form.id, JSON.parse(payload));
  assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 300));

  // Other dashboard requests keep their small limit.
  const big = JSON.stringify({ name: 'x'.repeat(20 * 1024), operationId: randomUUID() });
  assert.equal((await call('/organizations', owner.cookie, big)).status, 413);
});

test('what questions save to is drafted, published and kept by older dashboards', async (context) => {
  const { db, workspace, forms } = await start(context);
  const { orgId, owner, websiteId } = await workspace();
  const api = forms(orgId, owner.cookie);
  const { body: form } = await api.create({ websiteId, name: 'Mapped' });
  assert.equal(form.contactMapping, null, 'never asked');
  const draft = completed(form.draft);
  const { body: saved } = await api.save(form.id, {
    draftRevision: 0,
    draft,
    contactMapping: { new_name: 'fullName' },
  });
  const [name] = saved.draft.fields;
  assert.deepEqual(saved.contactMapping, { [name.id]: 'fullName' });
  const { body: published } = await api.publish(form.id, 1);
  assert.equal(published.draftChanged, false);
  const versionOf = (version) => db.formVersions.findOne({ formId: form.id, version });
  assert.deepEqual((await versionOf(1)).contactMapping, { [name.id]: 'fullName' });

  // Changing only what a question saves to is a change to publish; versions stay as they were.
  const company = { [name.id]: 'company' };
  const changed = await api.save(form.id, {
    draftRevision: 1,
    draft: saved.draft,
    contactMapping: company,
  });
  assert.equal(changed.body.draftChanged, true);
  assert.equal((await api.publish(form.id, 2)).body.currentVersion, 2);
  assert.deepEqual((await versionOf(1)).contactMapping, { [name.id]: 'fullName' });

  // A dashboard that doesn't know mappings leaves them out, and nothing is lost.
  const kept = await api.save(form.id, { draftRevision: 2, draft: saved.draft });
  assert.deepEqual(kept.body.contactMapping, company);
  assert.equal(kept.body.draftChanged, false);
  // A question that goes takes what it saved to with it; one of the wrong type can't be used.
  const topic = saved.draft.fields.at(-1);
  const gone = await api.save(form.id, {
    draftRevision: 3,
    draft: { ...saved.draft, fields: saved.draft.fields.slice(1) },
    contactMapping: { ...company, [topic.id]: 'phone' },
  });
  assert.deepEqual(gone.body.contactMapping, {});

  // Two questions can't save to one detail: listed, and refused when publishing.
  const twice = await api.save(form.id, {
    draftRevision: 4,
    draft: {
      ...gone.body.draft,
      fields: [
        ...gone.body.draft.fields,
        { id: 'new_a', type: 'phone', label: 'Mobile', required: false },
        { id: 'new_b', type: 'phone', label: 'Office', required: false },
      ],
    },
    contactMapping: { new_a: 'phone', new_b: 'phone' },
  });
  assert.match(twice.body.problems[0].message, /already saves to Phone number/);
  assert.equal((await api.publish(form.id, 5)).status, 422);
});
