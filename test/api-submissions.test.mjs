import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { intakeBodyLimitBytes } from '@nithly/contracts';
import { checkAnswers, checkApiAnswers } from '../dist/modules/submissions/answers.js';
import { tokenHash } from '../dist/platform/crypto/tokens.js';
import { JobRunner } from '../dist/platform/jobs/job-runner.js';
import { notifyJobKey } from '../dist/modules/notifications/notifications.service.js';
import { appOrigin, publicOrigin, startApiFixture } from './api-fixture.mjs';

test('API label keys resolve to IDs, including punctuation and choice options', () => {
  const email = 'fld_aaaaaaaaaaaaaaaa';
  const topic = 'fld_bbbbbbbbbbbbbbbb';
  const goal = 'fld_cccccccccccccccc';
  const product = 'opt_aaaaaaaaaaaaaaaa';
  const support = 'opt_bbbbbbbbbbbbbbbb';
  const definition = {
    emailFieldId: email,
    fields: [
      { id: email, label: 'Work   Email', type: 'email', required: true },
      { id: goal, label: 'What would you like to achieve?', type: 'long_text', maxLength: 5000 },
      {
        id: topic,
        label: 'Topic',
        type: 'multiple_choice',
        options: [
          { id: product, label: 'Product enquiry' },
          { id: support, label: 'Support' },
        ],
      },
    ],
  };
  const answers = {
    work_email: 'sample@example.test',
    'what_would_you_like_to_achieve?': 'Help',
    topic: ['product_enquiry', support],
  };
  const stored = {
    [email]: answers.work_email,
    [goal]: 'Help',
    [topic]: [product, support],
  };
  assert.deepEqual(checkApiAnswers(definition, answers), checkAnswers(definition, stored));
  assert.deepEqual(checkApiAnswers(definition, stored), checkAnswers(definition, stored));
  assert.deepEqual(checkAnswers(definition, answers), { ok: false, unknownFields: true });
  assert.deepEqual(checkApiAnswers(definition, { ...answers, [email]: answers.work_email }), {
    ok: false,
    unknownFields: true,
  });
  assert.deepEqual(checkApiAnswers(definition, { ...answers, work_email: 'bad' }), {
    ok: false,
    errors: { work_email: 'invalid_email' },
  });
  assert.deepEqual(checkApiAnswers(definition, { ...answers, topic: ['unknown'] }), {
    ok: false,
    errors: { topic: 'invalid_option' },
  });
  assert.deepEqual(
    checkApiAnswers(definition, { ...answers, what_would_you_like_to_achieve: 'x' }),
    {
      ok: false,
      unknownFields: true,
    },
  );
});

test('ambiguous API labels require IDs and cannot shadow stored identifiers', () => {
  const first = 'fld_aaaaaaaaaaaaaaaa';
  const second = 'fld_bbbbbbbbbbbbbbbb';
  const third = 'fld_cccccccccccccccc';
  const definition = {
    emailFieldId: null,
    fields: [
      { id: first, label: 'Full name', type: 'short_text', maxLength: 120 },
      { id: second, label: 'full_name', type: 'short_text', maxLength: 120 },
      { id: third, label: first, type: 'short_text', maxLength: 120 },
    ],
  };
  assert.deepEqual(checkApiAnswers(definition, { full_name: 'Synthetic' }), {
    ok: false,
    unknownFields: true,
  });
  const answers = { [first]: 'One', [second]: 'Two', [third]: 'Three' };
  assert.deepEqual(checkApiAnswers(definition, answers).answers, answers);
});

test('published API labels change on republish while committed retries still replay', async (context) => {
  const { db, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace(), { consent: false });
  const { secret } = (await target.create('development')).body;
  const path = `/api/v1/organizations/${target.orgId}/forms/${target.formId}`;
  const saved = await target.dashboard(path + '/draft', {
    method: 'PUT',
    body: {
      draftRevision: 1,
      draft: {
        ...target.definition,
        fields: [{ ...target.definition.fields[0], label: 'Work email' }],
      },
    },
  });
  assert.equal(saved.status, 200);
  const body = { answers: { email: 'sample@example.test' } };
  const key = randomUUID();
  const accepted = await target.submit(secret, { key, body });
  assert.equal(accepted.status, 201);
  const record = await db.submissions.findOne({ _id: accepted.body.id });
  assert.deepEqual(record.answers, { [target.emailKey]: body.answers.email });
  assert.equal(record.environment, 'development');
  const published = await target.dashboard(path + '/publish', {
    method: 'POST',
    body: { draftRevision: saved.body.draftRevision },
  });
  assert.equal(published.status, 200);
  const replay = await target.submit(secret, { key, body });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, accepted.body);
  assert.equal((await target.submit(secret, { body })).body.code, 'unknown_fields');
  const renamed = { answers: { work_email: body.answers.email } };
  assert.equal((await target.submit(secret, { body: renamed })).status, 201);
  assert.equal(
    (await target.submit(secret, { key, body: renamed })).body.code,
    'idempotency_conflict',
  );
  assert.equal((await target.submit(secret)).status, 201);
});

test('server intake uses published data, isolates environments, and replays across key rotation and publishing', async (context) => {
  const { app, db, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const unverified = await website(target, { verified: false, consent: false });
  const live = (await target.create('production')).body;
  const rotated = (await target.create('production')).body;
  const testKey = (await unverified.create('development')).body;
  const blocked = (await unverified.create('production')).body;

  const guidePath = `/api/v1/organizations/${target.orgId}/forms/${target.formId}`;
  const draftWording = 'Draft wording that has never been published.';
  await db.forms.updateOne(
    { _id: target.formId },
    { $set: { 'draft.privacy.marketingConsent.wording': draftWording } },
  );
  const guide = (await target.dashboard(guidePath, { cookie: target.member })).body.apiGuide;
  assert.equal(guide.endpoint, `${publicOrigin}${target.endpoint}`);
  assert.equal(guide.consentWording, target.definition.privacy.marketingConsent.wording);
  assert.equal(guide.fields[0].id, target.emailKey);

  const key = randomUUID();
  const body = {
    answers: { [target.emailKey]: 'api@example.test' },
    marketingConsent: true,
    consentVersion: 1,
  };
  const [a, b] = await Promise.all([
    target.submit(live.secret, { key, body }),
    target.submit(live.secret, { key, body }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.deepEqual(a.body, b.body);
  assert.equal([a, b].find(({ status }) => status === 200).headers['idempotent-replayed'], 'true');
  const submissionId = a.body.id;
  const submission = await db.submissions.findOne({ _id: submissionId });
  assert.equal(submission.source, 'api');
  assert.equal(submission.environment, 'production');
  assert.equal(await db.submissions.countDocuments({ formId: target.formId }), 1);
  assert.equal(await db.conversions.countDocuments({ submissionId }), 1);
  assert.equal((await db.conversions.findOne({ submissionId })).source, 'api');
  assert.equal(await db.jobs.countDocuments({ key: notifyJobKey(submissionId) }), 1);
  const evidence = await db.consentRecords.findOne({ submissionId });
  assert.equal(evidence.wording, guide.consentWording);
  assert.equal(evidence.history[0].channel, 'api');
  assert.equal((await db.submissionEvents.findOne({ submissionId })).details.apiKeyId, live.key.id);

  const lastUsed = (await db.apiKeys.findOne({ _id: live.key.id })).lastUsedAt;
  assert.ok(lastUsed instanceof Date);
  await target.submit(live.secret, { key, body });
  assert.deepEqual((await db.apiKeys.findOne({ _id: live.key.id })).lastUsedAt, lastUsed);

  const next = randomUUID();
  const old = await db.formVersions.findOne({ _id: target.versionId });
  await db.formVersions.insertOne({
    ...old,
    _id: next,
    version: 2,
    definition: {
      ...old.definition,
      privacy: {
        ...old.definition.privacy,
        marketingConsent: { purpose: 'News', wording: draftWording },
      },
    },
  });
  await db.forms.updateOne(
    { _id: target.formId },
    { $set: { currentVersion: 2, currentVersionId: next } },
  );
  const replay = await target.submit(rotated.secret, { key, body });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, a.body);
  assert.equal(
    (await target.submit(rotated.secret, { key, body: { ...body, marketingConsent: false } })).body
      .code,
    'idempotency_conflict',
  );
  assert.equal((await target.submit(rotated.secret, { body })).body.code, 'form_changed');
  assert.equal(
    (await target.submit(rotated.secret, { body: { ...body, consentVersion: undefined } })).status,
    422,
  );

  assert.equal((await unverified.submit(blocked.secret)).body.code, 'form_closed');
  assert.equal((await unverified.submit(live.secret)).status, 404);
  const development = await unverified.submit(testKey.secret);
  assert.equal(development.status, 201);
  const devId = development.body.id;
  const dev = await db.submissions.findOne({ _id: devId });
  assert.equal(dev.environment, 'development');
  assert.equal((dev.retainUntil - dev.receivedAt) / 86_400_000, 30);
  assert.equal(await db.conversions.countDocuments({ submissionId: devId }), 0);
  assert.equal(await db.consentRecords.countDocuments({ submissionId: devId }), 0);
  const devJob = notifyJobKey(devId);
  await db.jobs.updateOne({ key: devJob }, { $set: { nextRunAt: new Date(0) } });
  await app.get(JobRunner).runOnce({ keys: [devJob] });
  assert.equal(await db.notificationDeliveries.countDocuments({ submissionId: devId }), 0);
  assert.equal(
    (
      await unverified.submit(testKey.secret, {
        body: { answers: { [unverified.emailKey]: 'api@example.test' }, marketingConsent: false },
      })
    ).body.code,
    'consent_not_offered',
  );

  const foreign = await website(await workspace());
  assert.equal((await foreign.submit(live.secret)).status, 404);

  const personalData = `/api/v1/organizations/${target.orgId}/personal-data`;
  const copy = await target.dashboard(`${personalData}/exports`, {
    method: 'POST',
    body: { email: 'api@example.test' },
  });
  assert.equal(copy.status, 201);
  const downloaded = await target.dashboard('/api/v1/exports/download', {
    method: 'POST',
    body: { ticket: copy.body.ticket },
  });
  assert.equal(downloaded.status, 200);
  assert.ok(downloaded.body.responses.some(({ source }) => source === 'api'));
  const erased = await target.dashboard(`${guidePath}/submissions/${submissionId}`, {
    method: 'DELETE',
  });
  assert.equal(erased.status, 200);
  for (const collection of [
    db.submissions,
    db.consentRecords,
    db.submissionEvents,
    db.submissionReceipts,
  ]) {
    const filter =
      collection.collectionName === 'submissions' ? { _id: submissionId } : { submissionId };
    assert.equal(await collection.countDocuments(filter), 0);
  }
});

test('the public API route enforces its host, origin, media type, body validation and throttles', async (context) => {
  const { client, db, send, workspace, website } = await startApiFixture(context);
  const target = await website(await workspace());
  const { key, secret } = (await target.create('production')).body;
  for (const Origin of ['', 'null', appOrigin, publicOrigin]) {
    const refused = await target.submit(secret, { headers: { Origin } });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'browser_not_allowed');
    assert.equal(refused.headers['cache-control'], 'no-store');
    assert.equal(refused.headers['access-control-allow-origin'], undefined);
  }
  for (const route of [target.endpoint, target.endpoint.toUpperCase()]) {
    assert.equal(
      (
        await send(route, {
          host: '127.0.0.1:5173',
          headers: { Origin: appOrigin, Authorization: `Bearer ${secret}` },
        })
      ).status,
      404,
    );
  }
  assert.equal((await send('/api/v1/public/forms/x/submissions')).status, 403);
  const unauthorized = await target.submit(undefined, { headers: { Cookie: target.owner } });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers['set-cookie'], undefined);
  for (const invalidKey of ['bad-format', `nk_live_${'A'.repeat(43)}`]) {
    const result = await target.submit(invalidKey);
    assert.equal(result.status, 401);
    assert.equal(result.body.code, unauthorized.body.code);
    assert.equal(result.body.message, unauthorized.body.message);
  }
  assert.equal((await target.submit(secret, { key: null })).status, 422);
  assert.equal(
    (await target.submit(secret, { headers: { 'Content-Type': 'text/plain' } })).status,
    415,
  );
  assert.equal(
    (await target.submit(secret, { body: { answers: { x: 'x'.repeat(intakeBodyLimitBytes) } } }))
      .status,
    413,
  );
  assert.equal(
    (await target.submit(secret, { body: { answers: {}, utm: 'synthetic' } })).status,
    422,
  );
  const validation = await target.submit(secret, {
    body: { answers: { [target.emailKey]: 'invalid' } },
  });
  assert.equal(validation.body.code, 'validation_failed');
  assert.ok(validation.body.fields[target.emailKey]);
  const unknown = await target.submit(secret, {
    body: { answers: { synthetic_input: 'synthetic' } },
  });
  assert.equal(unknown.body.code, 'unknown_fields');
  assert.equal(JSON.stringify(unknown.body).includes('synthetic_input'), false);

  const window = Math.floor(Date.now() / 600_000);
  const future = new Date(Date.now() + 1_200_000);
  for (const offset of [0, 1]) {
    await db.rateLimits.updateOne(
      { _id: tokenHash(`api-submit:key:${key.id}:${window + offset}`) },
      { $set: { count: 300, expiresAt: future } },
      { upsert: true },
    );
  }
  const limited = await target.submit(secret);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  for (const offset of [0, 1]) {
    await db.rateLimits.updateOne(
      { _id: tokenHash(`api-submit:failed-key:${client}:${window + offset}`) },
      { $set: { count: 30, expiresAt: future } },
      { upsert: true },
    );
  }
  assert.equal((await target.submit('bad-format')).status, 429);
});
