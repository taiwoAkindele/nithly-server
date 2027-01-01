import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { formDefinition } from '@nithly/contracts';
import { createApp } from '../dist/app.js';
import { readConfig } from '../dist/config/config.js';
import { databaseOf } from './database.mjs';
import { FormsService } from '../dist/modules/forms/forms.service.js';
import { workspaceFixture } from './workspace-fixture.mjs';

const publicOrigin = 'http://forms.nithly.localhost:3001';
const publicHost = 'forms.nithly.localhost:3001';

/** The API on the test database, reached through node:http so the Host header can be set. */
const start = async (context) => {
  assert.ok(process.env.MONGODB_URI);
  const app = await createApp(
    readConfig({
      LOG_LEVEL: 'silent',
      APP_ORIGIN: 'http://127.0.0.1:5173',
      PUBLIC_ORIGIN: publicOrigin,
      FORMS_SECRET: randomBytes(32).toString('hex'),
      MONGODB_URI: process.env.MONGODB_URI,
      MONGODB_DATABASE: 'nithly_marketing_test',
      AUTH_CODE_SECRET: randomBytes(32).toString('hex'),
      JOB_RUNNER: 'off',
    }),
  );
  context.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const { port } = new URL(await app.getUrl());
  const send = (path, { method = 'GET', headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const outgoing = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path,
          method,
          headers: {
            Host: publicHost,
            ...(body !== undefined && { 'Content-Length': Buffer.byteLength(body) }),
            ...headers,
          },
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () =>
            resolve({
              status: response.statusCode,
              headers: response.headers,
              text: Buffer.concat(chunks).toString(),
            }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  /** Posts the hosted page's form, as a browser without JavaScript does. */
  const post = (path, fields, origin = publicOrigin) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        params.append(key, item);
      }
    }
    return send(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(origin && { Origin: origin }),
      },
      body: params.toString(),
    });
  };
  return { app, db: databaseOf(app), send, post };
};

const fieldId = () => `fld_${randomBytes(12).toString('base64url')}`;
const optionId = () => `opt_${randomBytes(12).toString('base64url')}`;

/**
 * A workspace with a verified website and a live form; synthetic data only. `retired` stores the
 * form as it was saved before forms stopped having a purpose, lawful basis and notice.
 */
const fixture = async (
  db,
  {
    status = 'live',
    title = 'Contact us',
    verified = true,
    hold,
    policyUrl = 'https://synthetic.example.test/privacy',
    workspacePrivacy,
    retired = false,
  } = {},
) => {
  const now = new Date();
  const ids = { name: fieldId(), email: fieldId(), topics: fieldId() };
  const options = { sales: optionId(), support: optionId() };
  const definition = formDefinition.parse({
    title,
    successMessage: 'Thanks, we’ll be in touch.',
    fields: [
      { id: ids.name, type: 'short_text', label: 'Name', required: true, maxLength: 120 },
      { id: ids.email, type: 'email', label: 'Email', required: true, help: 'For our reply.' },
      {
        id: ids.topics,
        type: 'multiple_choice',
        label: 'Topics',
        required: false,
        options: [
          { id: options.sales, label: 'Sales' },
          { id: options.support, label: 'Support' },
        ],
      },
    ],
    emailFieldId: ids.email,
    privacy: {
      policyUrl,
      retentionDays: null,
      marketingConsent: { purpose: 'News', wording: 'Send me occasional news.' },
    },
  });
  const stored = retired
    ? {
        ...definition,
        privacy: {
          ...definition.privacy,
          purpose: 'To answer your enquiry.',
          lawfulBasis: 'legitimate_interests',
          notice: 'A retired synthetic notice.',
        },
      }
    : definition;
  const orgId = randomUUID();
  const ownerId = randomUUID();
  const websiteId = randomUUID();
  const formId = randomUUID();
  const versionId = randomUUID();
  const publicId = randomBytes(16).toString('base64url');
  const hostname = `${randomUUID()}.example.test`;
  await db.users.insertOne({
    _id: ownerId,
    issuer: 'synthetic',
    subject: ownerId,
    email: `${ownerId}@example.test`,
  });
  await db.memberships.insertOne({ _id: randomUUID(), orgId, userId: ownerId, role: 'owner' });
  await db.websites.insertOne({
    _id: websiteId,
    orgId,
    name: 'Synthetic site',
    status: 'active',
    createdBy: ownerId,
    createdAt: now,
    updatedAt: now,
    revision: 1,
    operationId: randomUUID(),
    requestDigest: 'synthetic',
  });
  await db.websiteDomains.insertOne({
    _id: randomUUID(),
    orgId,
    websiteId,
    hostname,
    primary: true,
    status: verified ? 'verified' : 'unverified',
    createdAt: now,
    ...(verified && { verifiedAt: now }),
  });
  await db.forms.insertOne({
    _id: formId,
    orgId,
    websiteId,
    publicId,
    name: 'Contact',
    status,
    draft: stored,
    draftRevision: 1,
    revision: 1,
    ...(status !== 'draft' && { currentVersionId: versionId, currentVersion: 1 }),
    createdBy: ownerId,
    createdAt: now,
    updatedAt: now,
  });
  if (status !== 'draft') {
    await db.formVersions.insertOne({
      _id: versionId,
      orgId,
      websiteId,
      formId,
      version: 1,
      definition: stored,
      publishedBy: ownerId,
      publishedAt: now,
    });
  }
  await workspaceFixture(db, { orgId, ownerId, hold, now, privacy: workspacePrivacy });
  return { orgId, ownerId, formId, publicId, hostname, ids, options, path: `/f/${publicId}` };
};

const tokenIn = (html) => /name="_token" value="([^"]+)"/.exec(html)?.[1];

const answersFor = (target, overrides = {}) => ({
  [target.ids.name]: 'Ada Synthetic',
  [target.ids.email]: 'ada@example.test',
  [target.ids.topics]: [target.options.sales, target.options.support],
  ...overrides,
});

test('the hosted page shows a live form with its own policy and no cookies', async (context) => {
  const { db, send } = await start(context);
  const target = await fixture(db, { title: 'Contact <script>alert(1)</script> us' });

  const page = await send(target.path);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['set-cookie'], undefined);
  assert.equal(page.headers['x-frame-options'], undefined);
  const policy = page.headers['content-security-policy'];
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /form-action 'self'/);
  assert.match(
    policy,
    new RegExp(`frame-ancestors https://${target.hostname} http://${target.hostname}`),
  );
  assert.doesNotMatch(policy, /unsafe-inline/);

  // Workspace text is escaped, never markup.
  assert.ok(!page.text.includes('<script>alert(1)</script>'));
  assert.match(page.text, /<h1>Contact &lt;script&gt;alert\(1\)&lt;\/script&gt; us<\/h1>/);
  assert.match(page.text, new RegExp(`<label for="q-${target.ids.name}">Name</label>`));
  assert.match(page.text, /aria-describedby="q-fld_[^"]+-hint"/);
  assert.match(page.text, /<legend>Topics <span class="optional">\(optional\)<\/span><\/legend>/);
  // Marketing consent is offered, never ticked in advance.
  assert.match(page.text, /<input type="checkbox" name="_consent" value="yes">/);
  // One line under the button: the policy link, naming the workspace, since the address is
  // Nithly's.
  assert.match(
    page.text,
    /<button type="submit"[^>]*>Submit<\/button>\n<p class="privacy"><a href="https:\/\/synthetic\.example\.test\/privacy" target="_blank" rel="noopener noreferrer">Synthetic workspace privacy policy<span class="visually-hidden"> \(opens in a new tab\)<\/span><\/a><\/p>/,
  );
  assert.doesNotMatch(page.text, /mailto:/);
  assert.ok(tokenIn(page.text));
  // The hidden trap field is kept away from people and assistive technology.
  assert.match(page.text, /<div class="trap" aria-hidden="true">.*tabindex="-1"/);

  const embedded = await send(`${target.path}?embed=1`);
  assert.match(embedded.text, /<body class="embedded">/);
  assert.match(embedded.text, /name="_channel" value="embed"/);
  // Embedded, the form is already on the business's site: the link needn't name it.
  assert.match(embedded.text, /rel="noopener noreferrer">Privacy policy<span/);
  assert.doesNotMatch(embedded.text, /Synthetic workspace privacy policy/);
});

test('a form with no policy link anywhere shows none, and still takes responses', async (context) => {
  const { db, send } = await start(context);
  const target = await fixture(db, {
    policyUrl: null,
    workspacePrivacy: { retention: { acceptedDays: 365, spamDays: 30, testDays: 30 } },
  });
  const page = await send(target.path);
  assert.equal(page.status, 200);
  assert.ok(tokenIn(page.text), 'the form is open');
  assert.doesNotMatch(page.text, /class="privacy"|privacy policy|Privacy policy/);
  assert.match(page.text, /<button type="submit"[^>]*>Submit<\/button>\s*<\/form>/);
});

test('a version published before the retired settings were removed still loads', async (context) => {
  const { db, send } = await start(context);
  const target = await fixture(db, { retired: true });
  const page = await send(target.path);
  assert.equal(page.status, 200);
  assert.ok(tokenIn(page.text), 'the form is open');
  // The old notice is never shown; the stored version is untouched.
  assert.doesNotMatch(page.text, /retired synthetic notice/);
  const version = await db.formVersions.findOne({ formId: target.formId });
  assert.equal(version.definition.privacy.notice, 'A retired synthetic notice.');
});

test('drafts, archived and unknown forms look the same; closed forms say so', async (context) => {
  const { db, send } = await start(context);
  const draft = await fixture(db, { status: 'draft' });
  const archived = await fixture(db, { status: 'archived' });
  const closed = await fixture(db, { status: 'closed' });
  const unverified = await fixture(db, { verified: false });
  // Verified and published, but retention isn't confirmed yet, or support placed a hold.
  const unconfirmed = await fixture(db, {
    workspacePrivacy: { privacyPolicyUrl: 'https://synthetic.example.test/privacy' },
  });
  const underReview = await fixture(db, { hold: 'review' });
  const suspended = await fixture(db, { hold: 'suspended' });

  const missing = await send(`/f/${randomBytes(16).toString('base64url')}`);
  assert.equal(missing.status, 404);
  for (const target of [draft, archived]) {
    const page = await send(target.path);
    assert.equal(page.status, 404);
    assert.equal(page.text, missing.text);
    assert.doesNotMatch(page.text, /Contact us/);
  }
  assert.equal((await send('/f/not-an-id')).status, 404);

  for (const target of [closed, unverified, unconfirmed, underReview, suspended]) {
    const page = await send(target.path);
    assert.equal(page.status, 200);
    assert.match(page.text, /This form isn’t accepting responses right now\./);
    assert.equal(tokenIn(page.text), undefined);
  }
});

test('a posted response is stored once, after which the confirmation is shown', async (context) => {
  const { db, send, post } = await start(context);
  const target = await fixture(db);
  const token = tokenIn((await send(`${target.path}?embed=1`)).text);
  const fields = { _token: token, _channel: 'embed', _consent: 'yes', ...answersFor(target) };

  const sent = await post(`${target.path}?embed=1`, fields);
  assert.equal(sent.status, 200);
  assert.match(
    sent.text,
    /<h1 tabindex="-1" data-focus>Contact us<\/h1><div role="status"><p>Thanks, we’ll be in touch\.<\/p>/,
  );
  assert.equal(sent.headers['cache-control'], 'no-store');

  // A resend of the same page (a refresh, a double click) shows the same confirmation.
  const again = await post(`${target.path}?embed=1`, fields);
  assert.equal(again.status, 200);
  assert.match(again.text, /role="status"/);

  const stored = await db.submissions.find({ formId: target.formId }).toArray();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].source, 'embed');
  assert.equal(stored[0].status, 'accepted');
  assert.deepEqual(stored[0].answers[target.ids.topics], [
    target.options.sales,
    target.options.support,
  ]);
  assert.equal(await db.conversions.countDocuments({ formId: target.formId }), 1);
  assert.equal(await db.consentRecords.countDocuments({ orgId: target.orgId }), 1);

  // The same page with different answers is not a second response.
  const changed = await post(target.path, { ...fields, [target.ids.name]: 'Someone Else' });
  assert.equal(changed.status, 409);
  assert.match(changed.text, /You already sent a response from this page/);
  assert.notEqual(tokenIn(changed.text), token);
  assert.doesNotMatch(changed.text, /Someone Else/);
  assert.equal(await db.submissions.countDocuments({ formId: target.formId }), 1);
});

test('problems are listed, tied to their questions, and the attempt keeps its token', async (context) => {
  const { db, send, post } = await start(context);
  const target = await fixture(db);
  const token = tokenIn((await send(target.path)).text);

  const refused = await post(target.path, {
    _token: token,
    ...answersFor(target, { [target.ids.name]: '"><b>kept</b>', [target.ids.email]: 'nope' }),
  });
  assert.equal(refused.status, 422);
  assert.match(refused.text, /<div class="summary" role="alert" tabindex="-1" data-focus/);
  assert.match(refused.text, /There’s a problem with 1 answer/);
  assert.match(
    refused.text,
    new RegExp(`<a href="#q-${target.ids.email}">Email: Enter an email address`),
  );
  assert.match(refused.text, new RegExp(`id="q-${target.ids.email}-error"`));
  assert.match(refused.text, /aria-invalid="true"/);
  assert.equal(tokenIn(refused.text), token);
  // What the person typed comes back escaped, so they don't lose it.
  assert.match(refused.text, /value="&quot;&gt;&lt;b&gt;kept&lt;\/b&gt;"/);
  assert.equal(await db.submissions.countDocuments({ formId: target.formId }), 0);

  const fixed = await post(target.path, { _token: token, ...answersFor(target) });
  assert.equal(fixed.status, 200);
  assert.equal(await db.submissions.countDocuments({ formId: target.formId }), 1);
});

test('posts must come from the hosted page, and a closed form takes nothing', async (context) => {
  const { db, send, post } = await start(context);
  const target = await fixture(db);
  const token = tokenIn((await send(target.path)).text);
  const fields = { _token: token, ...answersFor(target) };

  assert.equal((await post(target.path, fields, 'https://customer.example')).status, 403);
  assert.equal((await post(target.path, fields, null)).status, 403);

  await db.forms.updateOne({ _id: target.formId }, { $set: { status: 'closed' } });
  const closed = await post(target.path, fields);
  assert.equal(closed.status, 409);
  assert.match(closed.text, /isn’t accepting responses/);
  assert.equal(await db.submissions.countDocuments({ formId: target.formId }), 0);
});

test('a page script may send JSON; it learns only that the response was received', async (context) => {
  const { db, send } = await start(context);
  const target = await fixture(db);
  const token = tokenIn((await send(target.path)).text);
  const body = JSON.stringify({ token, answers: answersFor(target), channel: 'hosted' });
  const path = `/api/v1/public/forms/${target.publicId}/submissions`;
  const headers = { 'Content-Type': 'application/json', Origin: publicOrigin };

  const first = await send(path, { method: 'POST', headers, body });
  assert.equal(first.status, 201);
  assert.deepEqual(JSON.parse(first.text), { received: true });
  const replay = await send(path, { method: 'POST', headers, body });
  assert.equal(replay.status, 200);
  assert.equal(await db.submissions.countDocuments({ formId: target.formId }), 1);

  const fresh = tokenIn((await send(target.path)).text);
  const refused = await send(path, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      token: fresh,
      answers: answersFor(target, { [target.ids.email]: 'nope' }),
    }),
  });
  assert.equal(refused.status, 422);
  assert.deepEqual(JSON.parse(refused.text).fields, { [target.ids.email]: 'invalid_email' });
});

test('a hold placed after the page loaded refuses the form post, the embed post and the JSON post', async (context) => {
  const { db, send, post } = await start(context);
  for (const hold of ['review', 'rejected', 'suspended']) {
    const target = await fixture(db);
    // The page was open before support placed the hold.
    const token = tokenIn((await send(target.path)).text);
    assert.ok(token);
    await db.organizations.updateOne(
      { _id: target.orgId },
      { $set: { collectionHold: { status: hold, reason: 'support_flag', at: new Date() } } },
    );
    const fields = { _token: token, ...answersFor(target) };
    assert.equal((await post(target.path, fields)).status, 409, `form post, ${hold}`);
    assert.equal((await post(`${target.path}?embed=1`, fields)).status, 409, `embed post, ${hold}`);
    const json = await send(`/api/v1/public/forms/${target.publicId}/submissions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: publicOrigin },
      body: JSON.stringify({ token, answers: answersFor(target), channel: 'hosted' }),
    });
    assert.equal(json.status, 409, `JSON post, ${hold}`);
    assert.equal(await db.submissions.countDocuments({ formId: target.formId }), 0, hold);
    // The page itself now shows the form as closed.
    assert.match((await send(target.path)).text, /This form isn’t accepting responses right now\./);
  }
});

test('page assets are versioned and small; the embed script is the only one other sites load', async (context) => {
  const { db, send } = await start(context);
  const target = await fixture(db);
  const page = await send(target.path);
  const style = /<link rel="stylesheet" href="([^"]+)">/.exec(page.text)?.[1];
  const script = /<script src="([^"]+)" defer><\/script>/.exec(page.text)?.[1];
  assert.match(style, /^\/assets\/forms\/form\.[\w-]{12}\.css$/);
  assert.match(script, /^\/assets\/forms\/form\.[\w-]{12}\.js$/);

  let total = 0;
  for (const path of [style, script]) {
    const asset = await send(path);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(asset.headers['cross-origin-resource-policy'], 'same-origin');
    total += gzipSync(asset.text).length;
  }
  const embed = await send('/assets/forms/embed.js');
  assert.equal(embed.status, 200);
  assert.equal(embed.headers['cross-origin-resource-policy'], 'cross-origin');
  assert.match(embed.text, /event\.origin!==origin/);
  assert.match(embed.text, /contentWindow===event\.source/);
  assert.ok(embed.text.includes(JSON.stringify(publicOrigin)));
  total += gzipSync(embed.text).length;
  context.diagnostic(`hosted page assets: ${total} bytes gzipped`);
  assert.ok(total < 10 * 1024, `assets are ${total} bytes gzipped`);
  // The page script tells the parent only its height, that it is ready, and that a form is being
  // sent, with a number to answer to, so the tracking script can say which visit it is in.
  // Nothing about the person ever leaves.
  const behaviour = await send(script);
  assert.match(behaviour.text, /postMessage\(\{type:'nithly:form-height',height:height\},'\*'\)/);
  assert.match(behaviour.text, /postMessage\(\{type:'nithly:form-ready'\},'\*'\)/);
  assert.match(behaviour.text, /postMessage\(\{type:'nithly:form-sending',id:id\},'\*'\)/);
  assert.equal((behaviour.text.match(/postMessage/g) ?? []).length, 3);

  assert.equal((await send('/assets/forms/other.js')).status, 404);
});

test('the dashboard gives the hosted link and embed script', async (context) => {
  const { app, db } = await start(context);
  const target = await fixture(db);
  const detail = await app.get(FormsService).get(target.orgId, target.ownerId, target.formId);
  assert.deepEqual(detail.links, {
    page: `${publicOrigin}/f/${target.publicId}`,
    embedScript: `${publicOrigin}/assets/forms/embed.js`,
  });
});
