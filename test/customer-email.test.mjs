import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { followJob } from '../dist/modules/automation/engine.js';
import { messageIdOf } from '../dist/modules/messaging/index.js';
import { publicOrigin } from './api-fixture.mjs';
import { emailJob } from './automation-fixture.mjs';
import { day } from './campaigns-fixture.mjs';
import { inTheEvening, startEmail } from './email-fixture.mjs';
import { workspaceFixture } from './workspace-fixture.mjs';

const hour = 3_600_000;
const said = (action) => [action.status, action.reason];

/** Another workspace of the same owner, asking to send its first email. */
const startOther = async ({ app, db, ownerId }, orgId, make = true) => {
  const { CustomerEmail } = await import('../dist/modules/messaging/index.js');
  const { systemScope } = await import('../dist/platform/access/scopes.js');
  if (make) {
    await workspaceFixture(db, { orgId, ownerId, now: new Date() });
    const role = 'owner';
    const joinedAt = new Date();
    await db.memberships.insertOne({ _id: randomUUID(), orgId, userId: ownerId, role, joinedAt });
  }
  const request = () => ({
    runId: randomUUID(),
    actionId: randomUUID(),
    sourceId: randomUUID(),
    responseId: randomUUID(),
    formId: randomUUID(),
    occurredAt: new Date(),
    replyToId: null,
    email: `person-${randomUUID()}@example.test`,
  });
  return {
    first: () =>
      db.transaction((session) =>
        app.get(CustomerEmail).reserve(systemScope(orgId, 'job'), request(), session),
      ),
  };
};

test('a response is confirmed once, from the business, without keeping the address', async (context) => {
  const kit = await startEmail(context);
  const { mail, confirm, active, respond, work, runs, db, orgId, logs, messageOf, address } = kit;
  await db.organizations.updateOne({ _id: orgId }, { $set: { name: 'Ada "Foods"\n<x>' } });
  await active([
    confirm({ link: { label: 'Our prices', url: `https://${kit.site.hostname}/prices` } }),
  ]);
  const email = address();
  const response = await respond(email);
  await work();
  assert.equal(mail.accepted.length, 1);
  const [sent] = mail.accepted;
  assert.deepEqual(sent.to, [email]);
  assert.match(
    sent.from,
    /^"Ada {2}Foods {2,3}x +via Nithly" <confirmations@mail\.example\.test>$/,
  );
  assert.match(sent.text, /Our prices: https:\/\//);
  assert.match(sent.text, /Stop these emails from/);
  assert.equal(sent.reply_to, undefined);
  assert.match(sent.headers['List-Unsubscribe'], /^<http.*\/f\/stop-emails\/[\w-]+>$/);
  const run = await kit.storedRun(response);
  assert.equal(sent.key, messageIdOf(run._id, run.actions[0].id));

  const view = (await runs()).items[0].actions[0];
  assert.equal(view.status, 'done');
  assert.equal(view.delivery.status, 'sent');

  // The job again, and the event again: nothing more is sent.
  await db.jobs.updateMany(
    { orgId, type: { $in: [followJob, emailJob] } },
    { $set: { status: 'pending', nextRunAt: new Date(), attempts: 0 } },
  );
  await work();
  assert.equal(mail.state.calls, 1);

  const local = email.split('@')[0];
  const kept = JSON.stringify([
    await messageOf(response),
    await db.workflowRuns.find({ orgId }).toArray(),
    await db.jobs.find({ orgId, type: /^automation\./ }).toArray(),
    await db.emailRecipients.find({}).toArray(),
    await db.auditEvents.find({ orgId }).toArray(),
  ]);
  assert.ok(!kept.includes(local));
  assert.ok(!logs.join('\n').includes(local));
});

test('a confirmation is written, published and on before any email goes, and says why none does', async (context) => {
  const kit = await startEmail(context, {}, { started: false });
  const { draft, confirm, view, publish, ok, control, orgId, by, respond, address, work } = kit;
  const { actionOf, mail, start } = kit;
  const id = await draft([confirm()]);
  const issues = async () => (await view(id)).issues.map(({ code, blocking }) => [code, blocking]);
  const sending = async () => {
    const { state, reason } = await ok('GET', '/workflow-email');
    return [state, reason];
  };
  assert.deepEqual(await sending(), ['off', 'not_started']);
  assert.deepEqual(await issues(), [['email_off', false]]);
  await publish(id);
  assert.equal((await view(id)).status, 'active');
  const early = await respond(address());
  await work();
  assert.deepEqual(said(await actionOf(early)), ['skipped', 'email_off']);

  // Turned on for everyone at once: nobody approves a workspace.
  await start();
  await assert.rejects(start(), /started before/);
  assert.deepEqual(await sending(), ['ready', null]);
  const next = await respond(address());
  await work();
  assert.equal((await actionOf(next)).status, 'done');
  assert.equal((await actionOf(early)).status, 'skipped', 'not sent late');

  // One workspace can still be kept from it.
  await control.changeWorkspace(orgId, { action: 'disallow' }, by);
  assert.deepEqual(await sending(), ['not_enabled', null]);
  assert.deepEqual(await issues(), [['email_not_enabled', false]]);
  const refused = await respond(address());
  await work();
  assert.deepEqual(said(await actionOf(refused)), ['skipped', 'email_not_enabled']);
  assert.equal(mail.accepted.length, 1);
});

test('only people who asked for a confirmation get one, and every response is kept', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, respond, work, actionOf, address, db, site, send } = kit;
  await active([confirm()]);
  const [asked, didnt] = [
    await respond(address()),
    await respond(address(), undefined, undefined, false),
  ];
  await work();
  assert.equal((await actionOf(asked)).status, 'done');
  assert.deepEqual(said(await actionOf(didnt)), ['skipped', 'confirmation_not_requested']);
  assert.equal((await db.submissions.findOne({ _id: didnt })).confirmationRequested, undefined);

  // On the form's own page: a box that starts empty, and works without the script.
  const page = `/f/${site.publicId}`;
  const box = '<input type="checkbox" name="_confirmation" value="yes">';
  const submit = async (extra) => {
    const { body } = await send(page, { method: 'GET' });
    const token = /name="_token" value="([^"]+)"/.exec(body)[1];
    const email = address();
    const fields = { _token: token, _channel: 'hosted', [site.emailKey]: email, ...extra };
    const response = await send(page, {
      body: new URLSearchParams(fields).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: publicOrigin },
    });
    assert.equal(response.status, 200);
    return db.submissions.findOne({ orgId: kit.orgId, email });
  };
  const { body } = await send(page, { method: 'GET' });
  assert.ok(body.includes(box));
  assert.match(body, /Receive an email confirming your submission/);
  const ticked = await submit({ _confirmation: 'yes' });
  assert.equal(ticked.confirmationRequested, true);
  assert.equal(ticked.marketingConsent, 'not_given', 'it isn’t marketing consent');
  const consented = await submit({ _consent: 'yes' });
  assert.equal(consented.confirmationRequested, undefined, 'nor is that this');

  // Not offered while none would be sent.
  const without = async () => !(await send(page, { method: 'GET' })).body.includes(box);
  await kit.control.changeWorkspace(kit.orgId, { action: 'hold', reason: 'test' }, kit.by);
  assert.ok(await without());
  await kit.control.changeWorkspace(kit.orgId, { action: 'release', found: 'ok' }, kit.by);
  assert.ok(!(await without()));
  await kit.act((await kit.ok('GET', '/workflows')).items[0].id, 'pause');
  assert.ok(await without());

  // Asking for it is part of the request: the same key with another answer is a conflict.
  const key = randomUUID();
  const { secret } = (await site.create('production', 'Synthetic')).body;
  const answers = { [site.emailKey]: address() };
  const send2 = (confirmationEmail) =>
    site.submit(secret, { key, body: { answers, confirmationEmail } });
  assert.equal((await send2(true)).status, 201);
  assert.equal((await send2(true)).status, 200);
  assert.equal((await send2(false)).status, 409);
});

test('a sender’s name is the business’s own, and always says it comes via Nithly', async (context) => {
  const kit = await startEmail(context);
  const { confirm, draft, view, ok, db, orgId, publish, respond, address, work, mail } = kit;
  await db.organizations.updateOne({ _id: orgId }, { $set: { name: 'Zuri Foods Ltd' } });
  const id = await draft([confirm({ fromName: 'Ada from Zuri Foods' })]);
  assert.deepEqual((await view(id)).issues, []);
  await publish(id);
  await respond(address());
  await work();
  assert.match(mail.accepted[0].from, /^"Ada from Zuri Foods via Nithly" </);
  for (const fromName of [
    'Nithly Support',
    'First Bank',
    'hello@zuri.test',
    'zuri.com',
    'Support',
  ]) {
    const [action] = [confirm({ fromName })];
    const { issues } = await view(await draft([action]));
    assert.deepEqual(
      issues.map(({ code, blocking }) => [code, blocking]),
      [['sender_misleading', true]],
      fromName,
    );
  }

  // What was published stays as it was, and can be read back.
  const { revision, draft: written } = await view(id);
  await ok('PATCH', `/workflows/${id}`, {
    revision,
    actions: written.actions.map((action) => ({ ...action, fromName: null, subject: 'Second' })),
  });
  await publish(id);
  const { items, total } = await ok('GET', `/workflows/${id}/versions?pageSize=1`);
  assert.equal(total, 2);
  assert.deepEqual(
    items.map(({ version, current, actions }) => [version, current, actions[0].subject]),
    [[2, true, 'Second']],
  );
  const older = await ok('GET', `/workflows/${id}/versions?pageSize=1&page=2`);
  assert.equal(older.items[0].actions[0].fromName, 'Ada from Zuri Foods');
  assert.equal(older.items[0].publishedBy.id, kit.ownerId);

  // A dashboard from before sender names, or run counts, gets only what it can read.
  const seenBy = async (reads) =>
    (await kit.call('GET', `/workflows/${id}`, undefined, undefined, reads)).body;
  const [second, third, fourth] = [await seenBy(2), await seenBy(3), await seenBy(4)];
  assert.deepEqual(
    [second, third, fourth].map((body) => ['runs' in body, 'fromName' in body.draft.actions[0]]),
    [
      [false, false],
      [true, false],
      [true, true],
    ],
  );
  assert.equal('fromName' in third.published.actions[0], false);
});

test('a new workflow, form or workspace is no way around a stop', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, act, respond, address, work, actionOf, control, orgId, by, db } = kit;
  const first = await active([confirm()]);
  await respond(address());
  await work();
  await control.changeWorkspace(orgId, { action: 'hold', reason: 'abuse', workflowId: first }, by);
  await act(first, 'pause');
  const copy = await active([confirm()]);
  const stopped = await respond(address());
  await work();
  assert.deepEqual(said(await actionOf(stopped)), ['waiting', 'email_workflow_held']);
  assert.ok((await kit.view(copy)).issues.some(({ code }) => code === 'email_workflow_held'));
  assert.equal(
    (await control.workspace(orgId)).dailyLimit,
    (await control.overview()).limits['new-workspace-daily'],
  );

  // A new workspace of the same owner waits for support before its first email. Nothing else
  // about it, or about the owner's other workspaces, is touched.
  const other = randomUUID();
  const second = await startOther(kit, other);
  await second.first();
  assert.equal(
    (await db.emailWorkspaces.findOne({ orgId: other }))?.hold,
    undefined,
    'one stopped workflow isn’t a stopped workspace',
  );
  await control.changeWorkspace(orgId, { action: 'hold', reason: 'abuse' }, by);
  const third = randomUUID();
  await (await startOther(kit, third)).first();
  const { hold } = await db.emailWorkspaces.findOne({ orgId: third });
  assert.deepEqual([hold.reason, hold.by], ['related_workspace', 'protection']);
  assert.ok(await db.auditEvents.findOne({ orgId: third, action: 'email.sending_held' }));
  assert.equal((await control.workspace(other)).state, 'ready');
  await control.changeWorkspace(third, { action: 'release', found: 'legitimate' }, by);
  await (await startOther(kit, third, false)).first();
  assert.equal((await control.workspace(third)).state, 'ready');
});

test('what a confirmation says is checked before it can be turned on', async (context) => {
  const kit = await startEmail(context);
  const { draft, confirm, view, call, site } = kit;
  const issues = async (input) =>
    (await view(await draft([confirm(input)]))).issues.map(({ code }) => code);
  assert.deepEqual(await issues({ subject: '', message: '' }), [
    'subject_missing',
    'message_missing',
  ]);
  for (const message of [
    'Pay at https://bank.example',
    'Go to www.elsewhere.test now',
    'Visit elsewhere.com/login',
    'HTTP://EVIL.TEST',
    `https://${site.hostname}@evil.test/`,
  ]) {
    assert.deepEqual(await issues({ message }), ['link_in_text'], message);
  }
  for (const message of [
    `Read https://${site.hostname}/help.`,
    'We open at 8.30am.Thanks',
    'Write to us at hello@example.com, or call 0801 234 5678.',
  ]) {
    assert.deepEqual(await issues({ message }), [], message);
  }
  for (const url of [
    'https://elsewhere.test',
    `http://${site.hostname}`,
    `https://user@${site.hostname}`,
    'javascript:alert(1)',
  ]) {
    assert.deepEqual(await issues({ link: { label: 'Go', url } }), ['link_not_yours'], url);
  }
  assert.deepEqual(await issues({ replyToId: randomUUID() }), ['reply_address_unavailable']);
  const bad = await call('POST', '/workflows', {
    name: 'Bad',
    trigger: kit.trigger,
    actions: [confirm({ subject: 'One\r\nBcc: other@example.test' })],
    operationId: randomUUID(),
  });
  assert.equal(bad.status, 422);

  // Two that confirm the same form can't both be on, even at once.
  const both = [await draft([confirm()]), await draft([confirm()])];
  const answers = await Promise.all(
    both.map((id) => call('POST', `/workflows/${id}/publish`, { revision: 0, activate: true })),
  );
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(answers.find(({ status }) => status === 409).body.code, 'confirmation_exists');
});

test('an attempt that got no answer is repeated without a second email', async (context) => {
  const kit = await startEmail(context);
  const { mail, confirm, active, respond, work, actionOf, messageOf, address, settle } = kit;
  await active([confirm()]);
  // Accepted, but the answer never came back.
  mail.state.answer = ({ accept }) => {
    accept();
    mail.state.answer = null;
    throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
  };
  const response = await respond(address());
  await settle([followJob]);
  await kit.runOnce([emailJob]);
  assert.equal((await messageOf(response)).handover, 'uncertain');
  assert.equal((await actionOf(response)).status, 'running');
  await work();
  assert.equal(mail.state.calls, 2);
  assert.equal(mail.accepted.length, 1);
  assert.equal((await actionOf(response)).status, 'done');

  // Never answered: said to be unconfirmed, not sent and not failed.
  mail.state.answer = () => {
    throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
  };
  const silent = await respond(address());
  for (let round = 0; round < 3; round += 1) {
    await work();
  }
  assert.deepEqual(said(await actionOf(silent)), ['unconfirmed', 'email_service']);
  assert.equal((await messageOf(silent)).status, 'unconfirmed');

  // The provider had it after all, and says so.
  const run = await kit.storedRun(silent);
  await kit.report('email.delivered', {
    id: randomUUID(),
    to: ['someone@example.test'],
    tags: [
      { name: 'workspace', value: kit.orgId },
      { name: 'message', value: messageIdOf(run._id, run.actions[0].id) },
    ],
  });
  await work();
  assert.equal((await actionOf(silent)).status, 'done');

  // Refused for good.
  mail.state.answer = ({ reply }) => reply(422, { name: 'validation_error' });
  const bad = await respond(address());
  await work();
  assert.deepEqual(said(await actionOf(bad)), ['failed', 'email_refused']);
});

test('a retry never goes to another address, and a stop during sending says what is known', async (context) => {
  const kit = await startEmail(context);
  const { mail, confirm, active, act, respond, work, settle, actionOf, address, db, by } = kit;
  const id = await active([confirm()]);
  const busy = ({ reply }) => reply(503, {});
  const never = () => {
    throw Object.assign(new Error('no'), { cause: { code: 'ECONNREFUSED' } });
  };
  const begin = async (answer) => {
    mail.state.answer = answer;
    const response = await respond(address());
    await settle([followJob]);
    await kit.runOnce([emailJob]);
    return response;
  };
  // Corrected between two attempts: certainly not sent, or perhaps sent to the first address.
  const [unsent, unsure] = [await begin(never), await begin(busy)];
  mail.state.answer = null;
  await db.submissions.updateMany(
    { _id: { $in: [unsent, unsure] } },
    { $set: { email: address() } },
  );
  await work();
  assert.deepEqual(said(await actionOf(unsent)), ['cancelled', 'recipient_changed']);
  assert.deepEqual(said(await actionOf(unsure)), ['unconfirmed', 'recipient_changed']);
  assert.equal(mail.accepted.length, 0);

  // Paused in the same two situations.
  const [waiting, sending] = [await begin(never), await begin(busy)];
  await act(id, 'pause');
  await work();
  assert.deepEqual(said(await actionOf(waiting)), ['cancelled', 'workflow_paused']);
  assert.deepEqual(said(await actionOf(sending)), ['unconfirmed', 'workflow_paused']);
  mail.state.answer = null;
  await act(id, 'resume');
  await work();
  assert.equal(mail.accepted.length, 0);

  // Everyone paused: it waits, and goes on when it is lifted.
  await kit.control.changePlatform({ action: 'pause', reason: 'incident' }, by, async () => 0);
  const held = await respond(address());
  await work();
  assert.deepEqual(said(await actionOf(held)), ['waiting', 'email_paused']);
  await kit.control.changePlatform({ action: 'resume' }, by, async () => 0);
  await work();
  assert.equal((await actionOf(held)).status, 'done');

  // Too long after the response, it isn't wanted any more.
  const late = await respond(address());
  await db.submissions.updateOne(
    { _id: late },
    { $set: { receivedAt: new Date(Date.now() - 13 * hour) } },
  );
  await db.workflowActivations.updateMany(
    { orgId: kit.orgId },
    { $set: { from: new Date(Date.now() - day) } },
  );
  await db.workflowVersions.updateMany(
    { orgId: kit.orgId },
    { $set: { publishedAt: new Date(Date.now() - day) } },
  );
  await work();
  assert.deepEqual(said(await actionOf(late)), ['failed', 'too_late']);
});

test('one address gets a few emails a day at most, however many forms it is typed into', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, respond, work, actionOf, address, mail, db } = kit;
  await active([confirm()]);
  const email = address();
  // Twenty at once, with several workers.
  const responses = await Promise.all(Array.from({ length: 20 }, () => respond(email)));
  await work();
  assert.equal(mail.accepted.length, 1);
  const outcomes = await Promise.all(responses.map(actionOf));
  assert.equal(outcomes.filter(({ status }) => status === 'done').length, 1);
  assert.equal(outcomes.filter(({ reason }) => reason === 'recipient_recent').length, 19);

  // Other workspaces wrote to it too today.
  const popular = address();
  const { Recipients } = await import('../dist/modules/messaging/recipients.js');
  const _id = kit.app.get(Recipients).id(popular);
  const elsewhere = () => ({ at: new Date(), orgId: randomUUID(), formId: randomUUID() });
  await db.emailRecipients.insertOne({
    _id,
    recent: [elsewhere(), elsewhere(), elsewhere()],
    expiresAt: new Date(Date.now() + day),
  });
  const limited = await respond(popular);
  await work();
  assert.deepEqual(said(await actionOf(limited)), ['skipped', 'recipient_limit']);
});

test('limits hold when many are sent at once', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, control, orgId, by, respond, address, work, mail, actionOf, ok } = kit;
  await active([confirm()]);
  await control.changeWorkspace(orgId, { action: 'limit', daily: 5 }, by);
  const ids = await Promise.all(Array.from({ length: 16 }, () => respond(address())));
  await work();
  assert.equal(mail.accepted.length, 5);
  const reasons = await Promise.all(ids.map(async (id) => (await actionOf(id)).reason));
  assert.equal(reasons.filter((reason) => reason === 'workspace_limit').length, 11);
  assert.deepEqual((await ok('GET', '/workflow-email')).today, { used: 5, limit: 5 });

  // Everyone's limit: these wait for tomorrow if that is soon enough, and say so if it isn't.
  await control.changeWorkspace(orgId, { action: 'limit', daily: 1_000 }, by);
  await control.changePlatform({ action: 'limits', set: { daily: 7 } }, by, async () => 0);
  const more = await Promise.all(Array.from({ length: 8 }, () => respond(address())));
  await kit.settle([followJob]);
  while ((await kit.runOnce([emailJob])) > 0) {
    // Each looks once: what waits isn't hurried.
  }
  assert.equal(mail.accepted.length, 7);
  const capacity = await Promise.all(more.map(async (id) => (await actionOf(id)).reason));
  assert.equal(capacity.filter((reason) => reason === 'email_capacity').length, 6);
});

test('a burst from one form or key is spread out, not dropped', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, address, respond, work, mail, db, orgId } = kit;
  await active([confirm()]);
  for (let index = 0; index < 34; index += 1) {
    await respond(address());
  }
  await work();
  assert.equal(mail.accepted.length, 30);
  assert.equal(await db.workflowRuns.countDocuments({ orgId, 'actions.reason': 'email_burst' }), 4);
});

test('an email that waits for its turn in a second takes one place in a burst, not one each time', async (context) => {
  const kit = await startEmail(context, {}, { limits: { 'per-second': 1, 'burst-count': 8 } });
  const { confirm, active, address, respond, work, mail, db, orgId } = kit;
  await active([confirm()]);
  await Promise.all(Array.from({ length: 8 }, () => respond(address())));
  const reasons = new Set();
  for (let round = 0; round < 20 && mail.accepted.length < 8; round += 1) {
    await work();
    for (const { actions } of await db.workflowRuns.find({ orgId }).toArray()) {
      reasons.add(actions[0].reason);
    }
    await sleep(1_000);
  }
  assert.ok(reasons.has('email_pace'), 'some had to wait for the next second');
  assert.ok(!reasons.has('email_burst'), 'and none was counted twice');
  assert.equal(mail.accepted.length, 8);
});

test('an email that is already waiting isn’t sent to someone who stops them meanwhile', async (context) => {
  const kit = await startEmail(context, {}, { limits: { 'recipient-form': 50 } });
  const { confirm, active, address, respond, work, mail, actionOf, send, control, by, ok } = kit;
  await active([confirm()]);
  const [email, other] = [address(), address()];
  await respond(email);
  await work();
  const link = new URL(/<(.*)>/.exec(mail.accepted[0].headers['List-Unsubscribe'])[1]).pathname;
  await control.changePlatform({ action: 'pause', reason: 'incident' }, by, async () => 0);
  const [waiting, unrelated] = [await respond(email), await respond(other)];
  await work();
  assert.deepEqual(said(await actionOf(waiting)), ['waiting', 'email_paused']);
  const { calls } = mail.state;
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const stopped = await send(link, { body: 'List-Unsubscribe=One-Click', headers });
  assert.equal(stopped.status, 200);
  await control.changePlatform({ action: 'resume' }, by, async () => 0);
  await work();
  assert.deepEqual(said(await actionOf(waiting)), ['skipped', 'recipient_stopped']);
  assert.equal((await actionOf(unrelated)).status, 'done');
  assert.equal(mail.state.calls, calls + 1, 'the provider was asked for the other one only');

  // Unsubscribing from marketing holds from the moment it is answered: there is no queue for it.
  const contact = await kit.db.contacts.findOne({ orgId: kit.orgId, email: other });
  const path = `/contacts/${contact._id}/marketing`;
  await ok('POST', path, { status: 'subscribed', note: 'By phone.' });
  await ok('POST', '/personal-data/withdraw-consent', { email: other });
  const now = await kit.db.contacts.findOne({ _id: contact._id });
  assert.equal(now.marketing.status, 'unsubscribed');
});

test('a revoked key’s waiting emails stop, and other responses go on', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, site, address, respond, work, settle, mail, actionOf } = kit;
  await active([confirm()]);
  const { secret, key } = (await site.create('production', 'Leaked')).body;
  const body = { answers: { [site.emailKey]: address() }, confirmationEmail: true };
  const leaked = (await site.submit(secret, { body })).body;
  const fine = await respond(address());
  await settle([followJob]);
  const revoked = await site.dashboard(`${site.websitePath}/api-keys/${key.id}/revoke`, {
    method: 'POST',
    body: {},
  });
  assert.equal(revoked.status, 200);
  await work();
  assert.deepEqual(said(await actionOf(leaked.submissionId ?? leaked.id)), [
    'cancelled',
    'api_key_revoked',
  ]);
  assert.equal((await actionOf(fine)).status, 'done');
  assert.equal(mail.accepted.length, 1);
});

test('stopping one business’s emails stops that business only, and opening the link stops nothing', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, address, respond, work, mail, actionOf, send, db } = kit;
  await active([confirm()]);
  const email = address();
  await respond(email);
  await work();
  const link = new URL(/<(.*)>/.exec(mail.accepted[0].headers['List-Unsubscribe'])[1]);
  assert.equal(link.origin, publicOrigin);
  const opened = await send(link.pathname, { method: 'GET' });
  assert.equal(opened.status, 200);
  assert.match(opened.body, /Stop these emails\?/);
  assert.equal(await db.emailStops.countDocuments({ orgId: kit.orgId }), 0);

  // A mail program posts by itself, with no Origin.
  const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
  for (let twice = 0; twice < 2; twice += 1) {
    const stopped = await send(link.pathname, {
      body: 'List-Unsubscribe=One-Click',
      headers: form,
    });
    assert.equal(stopped.status, 200);
  }
  assert.equal(await db.emailStops.countDocuments({ orgId: kit.orgId }), 1);
  await db.emailRecipients.deleteMany({});
  const again = await respond(email);
  await work();
  assert.deepEqual(said(await actionOf(again)), ['skipped', 'recipient_stopped']);
  // Marketing consent is another matter, and so is every other business.
  assert.equal(await db.contactSuppressions.countDocuments({ orgId: kit.orgId }), 0);
  assert.equal(await db.emailSuppressions.countDocuments({ reason: 'stopped' }), 0);

  const altered = `${link.pathname.slice(0, -3)}AAA`;
  assert.equal((await send(altered, { body: '', headers: form })).status, 404);
  assert.equal((await send('/f/stop-emails/short', { method: 'GET' })).status, 404);
});

test('reports are believed only when signed, once, and in any order', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, address, respond, work, mail, messageOf, report, postReport, db } = kit;
  await active([confirm()]);
  const response = await respond(address());
  await work();
  const [sent] = mail.accepted;
  const status = async () => (await messageOf(response)).status;

  const body = JSON.stringify({ type: 'email.complained', data: { to: sent.to } });
  assert.equal((await postReport(body, { signature: 'v1,AAAA' })).status, 400);
  assert.equal(
    (await postReport(body, { timestamp: Math.floor(Date.now() / 1000) - 600 })).status,
    400,
  );
  assert.equal(await status(), 'sent');

  const id = randomUUID();
  await report('email.delivered', sent, { id });
  assert.equal(await status(), 'delivered');
  await report('email.delivered', sent, { id });
  const today = await db.emailDays.findOne({ owner: kit.orgId });
  assert.equal(today.delivered, 1, 'counted once');
  await report('email.sent', sent, { at: new Date(Date.now() - 60_000) });
  await report('email.delivery_delayed', sent);
  assert.equal(await status(), 'delivered', 'late reports change nothing');
  await report('email.complained', sent);
  assert.equal(await status(), 'complained');
  await report('email.delivered', sent);
  assert.equal(await status(), 'complained');
  const { items } = await kit.runs();
  assert.equal(items[0].actions[0].delivery.status, 'complained');
  assert.equal(items[0].actions[0].status, 'done');

  // Whatever it says and whatever shape it has, a signed report is taken.
  for (const odd of [
    'not json',
    '[]',
    '{}',
    JSON.stringify({ type: 'domain.updated', data: {} }),
  ]) {
    assert.equal((await postReport(odd)).status, 200);
  }
  // About other emails of the same account: nothing is counted, nothing breaks.
  await report('email.bounced', { id: randomUUID(), to: ['team@example.test'], subject: 'x' });
  assert.equal((await db.emailDays.findOne({ owner: 'platform' })).bounced, undefined);
});

test('an address that bounces or complains isn’t written to again', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, address, respond, work, mail, actionOf, report, db } = kit;
  await active([confirm()]);
  const attempt = async (email) => {
    await db.emailRecipients.deleteMany({});
    const response = await respond(email);
    await work();
    return said(await actionOf(response));
  };
  const [bounced, slow] = [address(), address()];
  await attempt(bounced);
  await report('email.bounced', mail.accepted.at(-1), { data: { bounce: { type: 'Permanent' } } });
  assert.deepEqual(await attempt(bounced), ['skipped', 'address_blocked']);
  await attempt(slow);
  await report('email.bounced', mail.accepted.at(-1), { data: { bounce: { type: 'Temporary' } } });
  assert.deepEqual(await attempt(slow), ['done', undefined]);
  // Taken off the provider's list by a person: tried again. One support blocked stays blocked.
  await report('suppression.removed', null, { data: { email: bounced } });
  assert.deepEqual(await attempt(bounced), ['done', undefined]);
  await kit.control.block(bounced, true);
  await report('suppression.removed', null, { data: { email: bounced } });
  assert.deepEqual(await attempt(bounced), ['skipped', 'address_blocked']);
});

test('sending stops by itself after a few complaints or bounces, until support looks', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, mail, report, respondAll, actionOf, control, orgId, by, db } = kit;
  const workflowId = await active([confirm()]);
  await respondAll(6);
  await report('email.complained', mail.accepted[0]);
  assert.equal((await control.workspace(orgId)).state, 'ready');
  assert.ok(kit.logs.some((line) => line.includes('email_alert') && line.includes(orgId)));
  await report('email.complained', mail.accepted[1]);

  // First only the workflow that sent them.
  const { state, workflowsHeld } = await control.workspace(orgId);
  assert.equal(state, 'ready');
  assert.deepEqual(
    workflowsHeld.map((hold) => [hold.workflowId, hold.reason, hold.by]),
    [[workflowId, 'complaints', 'protection']],
  );
  const held = await db.auditEvents.findOne({ orgId, action: 'email.sending_held' });
  assert.deepEqual([held.actorUserId, held.resource.id], ['protection', workflowId]);
  const [waiting] = await respondAll(1);
  assert.deepEqual(said(await actionOf(waiting)), ['waiting', 'email_workflow_held']);
  const { issues } = await kit.view(workflowId);
  assert.deepEqual(
    issues.map(({ code, blocking }) => [code, blocking]),
    [['email_workflow_held', false]],
  );

  // Looked into and released: what was reviewed isn't counted twice.
  const release = { action: 'release', found: 'form_fixed' };
  await control.changeWorkspace(orgId, { ...release, workflowId }, by);
  await kit.work();
  assert.equal((await actionOf(waiting)).status, 'done');

  // One more: the workflow begins afresh, but it is the third for the workspace.
  await report('email.complained', mail.accepted[2]);
  assert.equal((await control.workspace(orgId)).state, 'held');
  assert.equal((await control.overview()).settings.paused, undefined, 'the others go on');
  const [stopped] = await respondAll(1);
  assert.deepEqual(said(await actionOf(stopped)), ['waiting', 'email_held']);
  const health = async () => (await kit.send('/api/v1/health/email', { method: 'GET' })).body;
  assert.deepEqual(await health(), { ok: true, problems: ['held'] });

  // It starts again with the limit of a new workspace.
  await db.emailWorkspaces.updateOne({ orgId }, { $set: { firstSentAt: new Date(0) } });
  const { dailyLimit } = await control.workspace(orgId);
  await control.changeWorkspace(orgId, release, by);
  assert.ok((await control.workspace(orgId)).dailyLimit < dailyLimit);
  assert.equal((await control.workspace(orgId)).state, 'ready');

  // What the account as a whole can't take stops everyone.
  await report('email.complained', mail.accepted[3]);
  await report('email.complained', mail.accepted[4]);
  assert.equal((await control.overview()).settings.paused.reason, 'complaints');
  const resume = { action: 'resume', found: 'senders_reviewed' };
  await control.changePlatform(resume, by, async () => 0);
  assert.equal((await control.overview()).settings.paused, undefined);
});

test('the provider’s own limits and refusals make emails wait, and are noticed', async (context) => {
  inTheEvening(context);
  const kit = await startEmail(context);
  const { confirm, active, mail, respond, address, work, settle, actionOf, control, db } = kit;
  await active([confirm()]);
  const first = async (answer) => {
    mail.state.answer = answer;
    const response = await respond(address());
    await settle([followJob]);
    await kit.runOnce([emailJob]);
    return response;
  };
  const refused = await first(({ reply }) => reply(403, { name: 'restricted_api_key' }));
  assert.deepEqual(said(await actionOf(refused)), ['running', 'email_service']);
  assert.equal((await control.overview()).settings.refused.code, 'restricted_api_key');
  // The account is left alone for a while, and then asked again.
  const { calls: asked } = mail.state;
  const patient = await first(null);
  assert.deepEqual(said(await actionOf(patient)), ['waiting', 'email_service']);
  assert.equal(mail.state.calls, asked);
  const longAgo = new Date(Date.now() - hour);
  await db.emailSettings.updateOne({}, { $set: { 'refused.at': longAgo } });
  const quota = await first(({ reply }) => reply(429, { name: 'daily_quota_exceeded' }));
  assert.equal((await actionOf(quota)).reason, 'email_capacity');
  assert.ok((await control.overview()).settings.quotaUntil > new Date());
  const { calls } = mail.state;
  await respond(address());
  await work();
  assert.equal(mail.state.calls, calls, 'nothing is offered until the quota starts again');

  mail.state.answer = null;
  await db.emailSettings.updateOne({}, { $set: { quotaUntil: new Date() } });
  await work();
  assert.equal(mail.state.calls, calls + 2, 'only those that had taken their place');
  assert.equal((await actionOf(patient)).reason, 'email_capacity');
  await db.mailUsage.updateMany({}, { $unset: { outside: true } });
  await work();
  assert.equal((await control.overview()).settings.refused, undefined);
  assert.equal((await actionOf(refused)).status, 'done');
  assert.equal((await actionOf(patient)).status, 'done');

  // A quota that comes back too late for anyone to expect the email is said at once.
  await kit.setLimits({ 'start-hours': 1 });
  await db.emailSettings.updateOne({}, { $set: { quotaUntil: new Date(Date.now() + 2 * hour) } });
  const late = await respond(address());
  await work();
  assert.deepEqual(said(await actionOf(late)), ['failed', 'email_capacity']);
  await db.emailSettings.updateOne({}, { $unset: { quotaUntil: true } });

  // A suspended account isn’t asked again, and nothing starts again unseen when that is lifted.
  await first(({ reply }) => reply(403, { name: 'suspended_api_key' }));
  assert.equal((await control.overview()).settings.paused.reason, 'provider_suspended');
  mail.state.answer = null;
  const before = mail.state.calls;
  await work();
  assert.equal(mail.state.calls, before);
});

test('erasing a response erases its email, and a later report brings nothing back', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, mail, respond, address, work, ok, site, messageOf, report, db } = kit;
  await active([confirm()]);
  const response = await respond(address());
  await work();
  await ok('DELETE', `/forms/${site.formId}/submissions/${response}`);
  assert.equal(await messageOf(response), null);
  await report('email.bounced', mail.accepted[0], { data: { bounce: { type: 'Permanent' } } });
  assert.equal(await messageOf(response), null);
  assert.equal(await kit.storedRun(response), null);
  // It still counts against the workspace, which names nobody.
  assert.equal((await db.emailDays.findOne({ owner: kit.orgId })).bounced, 1);

  // Erased while the provider was being asked.
  let during;
  mail.state.answer = async ({ accept }) => {
    await ok('DELETE', `/forms/${site.formId}/submissions/${during}`);
    return accept();
  };
  during = await respond(address());
  await work();
  assert.equal(await messageOf(during), null);
  assert.equal(await kit.storedRun(during), null);
});

test('after a restored backup nothing from before it is sent again, and resuming waits for that', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, mail, respond, address, work, settle, actionOf, control, by, db } = kit;
  const { orgId, upkeep } = kit;
  const resume = { action: 'resume', found: 'backup_reconciled' };
  const workflowId = await active([confirm()]);
  // The backup is taken when the first two were known, the third had just come, and none was sent.
  const [sentBefore, begun] = [await respond(address()), await respond(address())];
  await settle([followJob]);
  const unseen = await respond(address());
  const names = ['workflowRuns', 'jobs', 'emailMessages', 'emailRecipients', 'emailDays'];
  const backup = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await db[name].find({ $or: [{ orgId }, { owner: orgId }] }).toArray(),
      ]),
    ),
  );
  await kit.runOnce([emailJob]);
  await work();
  assert.equal(mail.accepted.length, 3);
  const { calls } = mail.state;

  // Restored: the database believes none of them was sent.
  for (const name of names) {
    await db[name].deleteMany({ $or: [{ orgId }, { owner: orgId }] });
    if (backup[name].length > 0) {
      await db[name].insertMany(backup[name]);
    }
  }
  await db.emailRecipients.deleteMany({});
  // As reconciling leaves it when nobody knows what each workspace changed since.
  const at = new Date();
  await db.emailSettings.updateOne(
    {},
    { $set: { restoredAt: at, paused: { reason: 'database_restored', at, by: 'recovery' } } },
  );
  const waiting = (before) => upkeep.emailsWaiting(before);
  assert.ok((await waiting(new Date())) >= 2);
  await assert.rejects(control.changePlatform(resume, by, waiting), /settled/);
  await work();
  await settle([followJob]);
  await work();
  for (const response of [sentBefore, begun, unseen]) {
    assert.deepEqual(said(await actionOf(response)), ['unconfirmed', 'database_restored']);
  }
  assert.equal(mail.state.calls, calls, 'the provider wasn’t even asked');
  await control.changePlatform(resume, by, () =>
    db.workflowRuns.countDocuments({ orgId, status: 'waiting' }),
  );
  // What the backup brought back is checked before a workspace sends again.
  const after = await respond(address());
  await work();
  assert.deepEqual(said(await actionOf(after)), ['waiting', 'email_held']);
  assert.equal((await control.workspace(orgId)).reason, 'restore_check');
  assert.deepEqual(
    (await upkeep.emailWorkflowsOn()).filter((on) => on.orgId === orgId).map((on) => on.workflowId),
    [workflowId],
  );
  await control.changeWorkspace(orgId, { action: 'checked' }, by);
  await work();
  assert.equal((await actionOf(after)).status, 'done');

  // Without any of this, the provider's own memory still keeps a repeat from being a second email.
  await db.workflowRuns.deleteMany({ orgId, subjectId: after });
  await db.emailMessages.deleteMany({ orgId, responseId: after });
  await db.emailRecipients.deleteMany({});
  await db.jobs.updateMany(
    { orgId, type: followJob, 'payload.submissionId': after },
    { $set: { status: 'pending', nextRunAt: new Date(), attempts: 0 } },
  );
  await db.jobs.deleteMany({ orgId, type: emailJob });
  await work();
  assert.equal(mail.accepted.length, 4);
});

test('replies go only to an address somebody confirmed, for as long as that holds', async (context) => {
  const kit = await startEmail(context);
  const { confirm, active, mail, respond, address, work, ok, call, actionOf, db, ownerId } = kit;
  // The owner's own verified address needs no email.
  const own = `${ownerId}@example.test`;
  await db.users.updateOne({ _id: ownerId }, { $set: { emailVerifiedAt: new Date() } });
  const mine = (await ok('POST', '/workflow-email/reply-addresses', { email: own })).id;
  assert.equal(mail.state.calls, 0);
  // Any other is asked first.
  const team = `team-${randomUUID()}@example.test`;
  const other = (await ok('POST', '/workflow-email/reply-addresses', { email: team })).id;
  const list = () => ok('GET', '/workflow-email/reply-addresses');
  assert.deepEqual(
    (await list()).map(({ status, account }) => [status, account]),
    [
      ['verified', true],
      ['pending', false],
    ],
  );
  const id = await kit.draft([confirm({ replyToId: other })]);
  assert.deepEqual(
    (await kit.view(id)).issues.map(({ code }) => code),
    ['reply_address_unavailable'],
  );
  const token = /#token=([\w-]+)/.exec(mail.accepted[0].text)[1];
  const answer = (path, body) =>
    kit.send(`/api/v1/reply-address/${path}`, {
      body,
      host: '127.0.0.1:5173',
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
  assert.equal((await answer('read', { token })).body.email, team);
  assert.equal((await answer('answer', { token, answer: 'confirm' })).status, 200);
  assert.equal((await answer('answer', { token, answer: 'confirm' })).status, 404);
  await kit.publish(id);
  const response = await respond(address());
  await work();
  assert.equal(mail.accepted.at(-1).reply_to, team);
  assert.equal((await actionOf(response)).status, 'done');
  const removal = await call('DELETE', `/workflow-email/reply-addresses/${other}`);
  assert.equal(removal.body.code, 'reply_address_in_use');

  // The member's address stops counting when they leave or change it.
  await kit.act(id, 'pause');
  await active([confirm({ replyToId: mine })]);
  const waiting = await respond(address());
  await kit.settle([followJob]);
  await db.users.updateOne({ _id: ownerId }, { $set: { email: address() } });
  await work();
  assert.deepEqual(said(await actionOf(waiting)), ['failed', 'reply_address_unavailable']);
  assert.equal((await list())[0].status, 'unavailable');
  assert.equal((await ok('DELETE', `/workflow-email/reply-addresses/${other}`)).ok, true);

  // Asking the same address again and again stops soon.
  const pestered = `pestered-${randomUUID()}@example.test`;
  const statuses = [];
  for (let index = 0; index < 5; index += 1) {
    statuses.push(
      (await call('POST', '/workflow-email/reply-addresses', { email: pestered })).status,
    );
  }
  assert.deepEqual(statuses, [201, 201, 201, 429, 429]);
});

test('a preview and a test show what is sent, and a test goes to its writer only', async (context) => {
  const kit = await startEmail(context);
  const { confirm, mail, ok, call, db, ownerId, member, permit, control, orgId } = kit;
  const { subject, message, link, replyToId } = confirm();
  const content = { fromName: null, subject, message, link, replyToId };
  const preview = await ok('POST', '/workflow-email/preview', content);
  assert.match(preview.from, /via Nithly <confirmations@/);
  assert.match(preview.text, /^Thank you/);
  assert.equal(mail.state.calls, 0);
  assert.equal((await call('POST', '/workflow-email/test', content)).status, 409);
  await db.users.updateOne({ _id: ownerId }, { $set: { emailVerifiedAt: new Date() } });
  const sent = await ok('POST', '/workflow-email/test', content);
  assert.equal(sent.sentTo, `${ownerId}@example.test`);
  assert.deepEqual(mail.accepted[0].to, [sent.sentTo]);
  assert.equal(mail.accepted[0].subject, 'Test: We have your message');
  // The stop link is each reader's own; everything before it is the same.
  const before = (text) => text.split('Stop these emails')[0];
  assert.equal(before(mail.accepted[0].text), before(preview.text));
  assert.equal((await ok('GET', '/workflow-email')).today.used, 0, 'not an email to a customer');
  for (let index = 0; index < 4; index += 1) {
    await ok('POST', '/workflow-email/test', content);
  }
  assert.equal((await call('POST', '/workflow-email/test', content)).status, 429);
  await permit(['automation.read']);
  assert.equal((await call('POST', '/workflow-email/test', content, member)).status, 403);
  await control.changeWorkspace(orgId, { action: 'hold', reason: 'incident' }, kit.by);
  assert.equal((await ok('GET', '/workflow-email')).state, 'held');
});
