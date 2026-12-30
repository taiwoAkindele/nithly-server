import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { followJob, haltJob } from '../dist/modules/automation/engine.js';
import { contactSyncJob } from '../dist/modules/contacts/contact-sync.js';
import { day } from './campaigns-fixture.mjs';
import { startAutomation, tagJob } from './automation-fixture.mjs';

const statuses = (run) => run.actions.map(({ status, reason }) => [status, reason]);

test('an accepted response tags its contact, once, and says so in the history', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, active, respond, work, runs, contactOf, db, orgId, site, logs } = kit;
  const lead = await tag('Lead');
  const workflowId = await active([addTags(lead)]);
  const response = await respond('ada@example.test');
  await work();
  assert.deepEqual((await contactOf('ada@example.test')).tagIds, [lead]);

  const { items, total, capped } = await runs({ workflowId });
  assert.equal(total, 1);
  assert.equal(capped, false);
  const [run] = items;
  assert.equal(run.status, 'succeeded');
  assert.equal(run.submissionId, response);
  assert.equal(run.source, 'api');
  assert.equal(run.version, 1);
  assert.deepEqual(run.workflow, { id: workflowId, name: 'New customers' });
  assert.equal(run.form.id, site.formId);
  assert.equal(run.actions[0].status, 'done');
  assert.equal(run.actions[0].delivery, null);

  // The same event again, and the same job again: nothing is done twice.
  await db.jobs.updateMany(
    { orgId, type: { $in: [followJob, tagJob] } },
    { $set: { status: 'pending', nextRunAt: new Date(), attempts: 0 } },
  );
  await work();
  assert.equal((await runs({ workflowId })).total, 1);
  const tagged = await db.contactActivity.countDocuments({ orgId, type: 'tags_changed' });
  assert.equal(tagged, 1);

  // A run holds identifiers and codes only, and nothing about it reached the logs or the audit.
  const stored = JSON.stringify([
    await db.workflowRuns.find({ orgId }).toArray(),
    await db.auditEvents.find({ orgId, action: /^workflow\./ }).toArray(),
    await db.jobs.find({ orgId, type: /^automation\./ }).toArray(),
  ]);
  assert.ok(!stored.includes('ada@') && !stored.includes('Lead'));
  assert.ok(!logs.join('\n').includes('ada@example.test'));
});

test('a workflow acts on what arrives while it is on, by the version published at the time', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, draft, publish, act, ok, view, respond, work, storedRun, db, orgId } = kit;
  const [first, second] = [await tag(), await tag()];
  const id = await draft([addTags(first)]);
  const early = await respond('early@example.test');
  await publish(id);
  const firstOn = await respond('first@example.test');

  // Editing changes nothing until it is published.
  const { revision } = await view(id);
  await ok('PATCH', `/workflows/${id}`, { revision, actions: [addTags(second)] });
  assert.equal((await view(id)).unpublishedChanges, true);
  const beforeSecond = await respond('still-first@example.test');
  await publish(id);
  const afterSecond = await respond('second@example.test');

  // Nothing has been followed yet: only now does the server get round to any of it.
  await work();
  assert.equal(await storedRun(early), null, 'what came before it was on is left alone');
  const versions = {
    first: (await storedRun(firstOn)).version,
    stillFirst: (await storedRun(beforeSecond)).version,
    second: (await storedRun(afterSecond)).version,
  };
  assert.deepEqual(versions, { first: 1, stillFirst: 1, second: 2 });
  assert.deepEqual((await kit.contactOf('still-first@example.test')).tagIds, [first]);
  assert.deepEqual((await kit.contactOf('second@example.test')).tagIds, [second]);

  // Off: nothing starts, whenever it is looked at. On again: only what comes after.
  await act(id, 'pause');
  const whileOff = await respond('off@example.test');
  await act(id, 'resume');
  const onAgain = await respond('again@example.test');
  await work();
  assert.equal(await storedRun(whileOff), null);
  assert.equal((await storedRun(onAgain)).status, 'succeeded');
  assert.equal(await db.workflowActivations.countDocuments({ orgId, workflowId: id }), 2);
});

test('pausing stops what has not begun for good, and archiving too', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, active, act, respond, work, settle, storedRun, runs, db, orgId } = kit;
  const id = await active([addTags(await tag())]);
  // Followed, but its tagging is still waiting when the workflow is paused.
  const waiting = await respond('waiting@example.test');
  await settle([followJob]);
  assert.equal((await storedRun(waiting)).status, 'waiting');
  // Arrived while it was on, but not followed yet.
  const unseen = await respond('unseen@example.test');
  await act(id, 'pause');
  await act(id, 'resume');
  await work();
  for (const response of [waiting, unseen]) {
    const run = await storedRun(response);
    assert.equal(run.status, 'cancelled');
    assert.deepEqual(statuses(run), [['cancelled', 'workflow_paused']]);
  }
  // Even if every event and job comes round again.
  await db.jobs.updateMany(
    { orgId, type: { $in: [followJob, haltJob, tagJob] } },
    { $set: { status: 'pending', nextRunAt: new Date(), attempts: 0 } },
  );
  await work();
  assert.equal((await runs({ status: 'cancelled' })).total, 2);
  assert.deepEqual((await kit.contactOf('waiting@example.test')).tagIds, []);

  const last = await respond('last@example.test');
  await settle([followJob]);
  await act(id, 'archive');
  await work();
  assert.deepEqual(statuses(await storedRun(last)), [['cancelled', 'workflow_archived']]);
  // Restored, it stays off until someone turns it on, and what it had stays cancelled.
  assert.equal((await act(id, 'restore')).status, 'paused');
  await act(id, 'resume');
  await work();
  assert.equal((await storedRun(last)).status, 'cancelled');
});

test('spam starts nothing until it is reviewed, and a restriction stops what has not begun', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, active, act, ok, respond, work, settle, storedRun, site, db } = kit;
  const id = await active([addTags(await tag())]);
  const response = await respond('review@example.test');
  const review = (verb) => ok('POST', `/forms/${site.formId}/submissions/${response}/${verb}`, {});
  await review('spam');
  await work();
  assert.equal(await storedRun(response), null);
  await review('not-spam');
  await settle([followJob]);
  assert.equal((await storedRun(response)).status, 'waiting');

  // Restricted before the tag was added, then allowed again: it goes on where it stopped.
  await review('restrict');
  await work();
  assert.deepEqual(statuses(await storedRun(response)), [['cancelled', 'response_withdrawn']]);
  await review('unrestrict');
  await work();
  assert.equal((await storedRun(response)).status, 'succeeded');

  // The same with the workflow paused in between: it doesn't.
  const other = await respond('paused-meanwhile@example.test');
  const about = (verb) => ok('POST', `/forms/${site.formId}/submissions/${other}/${verb}`, {});
  await settle([followJob]);
  await about('restrict');
  await work();
  await act(id, 'pause');
  await about('unrestrict');
  await act(id, 'resume');
  await work();
  assert.equal((await storedRun(other)).status, 'cancelled');
  assert.equal(await db.workflowRuns.countDocuments({ subjectId: other }), 1);

  // Reviewed long after it arrived: too late to act on.
  const old = await respond('old@example.test');
  await about('spam');
  await db.submissions.updateOne(
    { _id: old },
    { $set: { receivedAt: new Date(Date.now() - 31 * day) } },
  );
  await db.workflowActivations.updateMany(
    { workflowId: id },
    { $set: { from: new Date(Date.now() - 60 * day) } },
  );
  await work();
  assert.equal(await storedRun(old), null);
});

test('a contact that can’t be tagged says why, and a missing tag is only what is missing', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, active, ok, refused, respond, work, settle, storedRun, contactOf, db } =
    kit;
  const [kept, removed] = [await tag(), await tag()];
  const id = await active([addTags(kept, removed), addTags(removed)]);
  const { contactId } = await (async () => {
    await respond('person@example.test');
    await work();
    return { contactId: (await contactOf('person@example.test'))._id };
  })();
  await ok('DELETE', `/contact-tags/${removed}`);
  const response = await respond('partly@example.test');
  await work();
  const run = await storedRun(response);
  assert.equal(run.status, 'partial');
  assert.deepEqual(statuses(run), [
    ['done', 'tag_deleted'],
    ['skipped', 'tags_deleted'],
  ]);
  const { issues } = await kit.view(id);
  assert.deepEqual(
    issues.map(({ code, blocking }) => [code, blocking]),
    [
      ['tag_deleted', false],
      ['tags_deleted', true],
    ],
  );

  await ok('POST', `/contacts/${contactId}/restrict`, {});
  const restricted = await respond('person@example.test');
  await work();
  assert.equal((await storedRun(restricted)).actions[0].reason, 'contact_restricted');

  // The contact isn't made yet: it waits without using up attempts, then gives up after a week.
  const slow = await respond('slow@example.test');
  await settle([followJob]);
  for (let look = 0; look < 12; look += 1) {
    await db.jobs.updateMany(
      { type: tagJob, orgId: kit.orgId },
      { $set: { nextRunAt: new Date() } },
    );
    await kit.runOnce([tagJob]);
  }
  const waiting = await storedRun(slow);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.actions[0].reason, 'contact_pending');
  assert.equal(waiting.actions[0].attempts, 0);
  await db.workflowRuns.updateOne(
    { _id: waiting._id },
    { $set: { createdAt: new Date(Date.now() - 8 * day) } },
  );
  await db.jobs.updateMany({ type: tagJob, orgId: kit.orgId }, { $set: { nextRunAt: new Date() } });
  await kit.runOnce([tagJob]);
  assert.equal((await storedRun(slow)).actions[0].reason, 'contact_not_created');
  await refused(422, 'workflow_incomplete', 'POST', `/workflows/${id}/publish`, {
    revision: (await kit.view(id)).revision,
    activate: true,
  });
});

test('two people changing or turning on a workflow at once can’t both win unseen', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, draft, call, view, respond, work, db, orgId } = kit;
  const id = await draft([addTags(await tag())]);
  const { revision } = await view(id);
  const edits = await Promise.all(
    ['One', 'Two', 'Three'].map((name) => call('PATCH', `/workflows/${id}`, { revision, name })),
  );
  assert.deepEqual(edits.map(({ status }) => status).sort(), [200, 409, 409]);
  assert.equal(edits.find(({ status }) => status === 409).body.code, 'stale_workflow');

  // Turned on many times at once: one period, one version.
  const input = { revision: (await view(id)).revision, activate: true };
  const published = await Promise.all(
    Array.from({ length: 4 }, () => call('POST', `/workflows/${id}/publish`, input)),
  );
  assert.equal(published.filter(({ status }) => status === 200).length, 1);
  assert.equal(await db.workflowActivations.countDocuments({ orgId }), 1);

  // The same response followed by several workers at once: one run.
  const { Engine } = await import('../dist/modules/automation/engine.js');
  const response = await respond('race@example.test');
  const engine = kit.app.get(Engine);
  await Promise.all(
    Array.from({ length: 5 }, () => engine.follow(kit.scope, 'form.response_accepted', response)),
  );
  assert.equal(await db.workflowRuns.countDocuments({ subjectId: response }), 1);
  await work();
  assert.equal((await kit.storedRun(response)).status, 'succeeded');

  // The same creation sent twice makes one workflow.
  const again = {
    name: 'Twice',
    trigger: kit.trigger,
    actions: [],
    operationId: randomUUID(),
  };
  const [one, two] = await Promise.all([
    call('POST', '/workflows', again),
    call('POST', '/workflows', again),
  ]);
  assert.equal(one.body.id, two.body.id);
});

test('permissions decide who sees, changes and turns on workflows, and what history shows', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, active, call, draft, permit, respond, work, runs, member } = kit;
  const lead = await tag();
  const id = await active([addTags(lead)]);
  const response = await respond('private@example.test');
  await work();

  await permit([]);
  assert.equal((await call('GET', '/workflows', undefined, member)).status, 403);
  assert.equal((await call('POST', '/workflow-runs/search', {}, member)).status, 403);

  await permit(['automation.read'], []);
  const seen = await runs({ workflowId: id }, member);
  assert.equal(seen.total, 1);
  assert.equal((await call('POST', `/workflows/${id}/pause`, {}, member)).status, 403);
  // Members read responses by role; contacts are given on their own.
  assert.equal(
    (await call('POST', '/workflow-runs/search', { contactId: randomUUID() }, member)).status,
    403,
  );
  const options = await call('GET', '/workflows/options', undefined, member);
  assert.equal(options.body.tags, null);

  // Turning on what changes contacts needs permission to change them.
  const other = await draft([addTags(lead)]);
  await permit(['automation.read', 'automation.manage', 'automation.publish'], ['contacts.read']);
  const publish = () =>
    call('POST', `/workflows/${other}/publish`, { revision: 0, activate: true }, member);
  assert.equal((await publish()).status, 403);
  await permit(
    ['automation.read', 'automation.manage', 'automation.publish'],
    ['contacts.read', 'contacts.edit'],
  );
  assert.equal((await publish()).status, 200);

  // Finding by person works for those who may see them, and finds nobody else.
  assert.equal((await runs({ email: 'Private@Example.test' })).total, 1);
  assert.equal((await runs({ email: 'nobody@example.test' })).total, 0);
  assert.equal((await runs({ submissionId: response })).total, 1);
  const contact = await kit.contactOf('private@example.test');
  assert.equal((await runs({ contactId: contact._id })).total, 1);
  assert.equal((await runs({ status: 'failed' })).total, 0);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await runs({ from: today, to: today })).total, 1);
  assert.equal((await runs({ to: '2020-01-01' })).total, 0);
  assert.equal(
    (await call('POST', '/workflow-runs/search', { from: '2026-02-02', to: '2026-01-01' })).status,
    422,
  );
});

test('another workspace’s forms, tags and workflows can’t be used', async (context) => {
  const kit = await startAutomation(context);
  const { addTags, draft, call, tag, active } = kit;
  const other = await kit.workspace();
  const site = await kit.website(other);
  const foreignTag = randomUUID();
  await kit.db.contactTags.insertOne({
    _id: foreignTag,
    orgId: other.orgId,
    name: 'Foreign',
    key: 'foreign',
  });
  const input = { name: 'Elsewhere', actions: [], operationId: randomUUID() };
  const elsewhere = { type: 'form.response_accepted', formId: site.formId };
  assert.equal((await call('POST', '/workflows', { ...input, trigger: elsewhere })).status, 422);
  const id = await draft([addTags(foreignTag)]);
  assert.deepEqual(
    (await kit.view(id)).issues.map(({ code }) => code),
    ['tags_deleted'],
  );
  assert.equal(
    (await call('PATCH', `/workflows/${id}`, { revision: 0, trigger: elsewhere })).status,
    422,
  );
  // Published, a workflow keeps its form.
  const on = await active([addTags(await tag())]);
  const { revision } = await kit.view(on);
  const moved = await call('PATCH', `/workflows/${on}`, { revision, trigger: elsewhere });
  assert.equal(moved.status, 409);
  assert.equal((await call('DELETE', `/workflows/${on}`)).status, 409);
  assert.equal((await call('DELETE', `/workflows/${id}`)).status, 200);
  assert.equal((await call('GET', `/workflows/${id}`)).status, 404);
});

test('erasing a response erases its runs, and nothing brings them back', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, active, ok, respond, work, settle, storedRun, site, db, orgId, upkeep } =
    kit;
  await active([addTags(await tag())]);
  const response = await respond('erased@example.test');
  await settle([followJob]);
  assert.ok(await storedRun(response));
  await ok('DELETE', `/forms/${site.formId}/submissions/${response}`);
  assert.equal(await storedRun(response), null);
  await db.jobs.updateMany(
    { orgId, type: { $in: [followJob, tagJob, contactSyncJob] } },
    { $set: { status: 'pending', nextRunAt: new Date(), attempts: 0 } },
  );
  await work();
  assert.equal(await storedRun(response), null);
  assert.equal(await kit.contactOf('erased@example.test'), null);

  // An older server erased the response without knowing of runs: the hourly check removes them.
  const orphan = await respond('orphan@example.test');
  await settle([followJob]);
  const { _id } = await storedRun(orphan);
  await db.submissions.deleteOne({ _id: orphan });
  await upkeep.removeOrphans({ parts: [_id.slice(0, 2)] });
  assert.equal(await storedRun(orphan), null);
});

test('responses an older server took in are followed later, and stuck runs are settled', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, active, respond, work, settle, storedRun, db, orgId, upkeep } = kit;
  const id = await active([addTags(await tag())]);
  await db.workflowActivations.updateOne(
    { workflowId: id },
    { $set: { from: new Date(Date.now() - day) } },
  );
  await db.workflowVersions.updateOne(
    { workflowId: id },
    { $set: { publishedAt: new Date(Date.now() - day) } },
  );
  const response = await respond('older@example.test');
  // The older server queued only what it knows.
  await db.jobs.deleteMany({ orgId, type: followJob });
  await settle([contactSyncJob]);
  await db.submissions.updateOne(
    { _id: response },
    { $set: { receivedAt: new Date(Date.now() - 3_600_000) } },
  );
  assert.equal(await upkeep.followMissed({ orgId }), 1);
  assert.equal(await upkeep.followMissed({ orgId }), 0, 'asked for once');
  await work();
  assert.equal((await storedRun(response)).status, 'succeeded');

  // Its last attempt died with its process, and another's job was never queued.
  const stuck = await respond('stuck@example.test');
  const unqueued = await respond('unqueued@example.test');
  await settle([followJob]);
  const later = new Date(Date.now() + 2 * 3_600_000);
  const [stuckRun, unqueuedRun] = [await storedRun(stuck), await storedRun(unqueued)];
  await db.jobs.updateOne(
    { orgId, type: tagJob, 'payload.runId': stuckRun._id },
    { $set: { status: 'failed', lastReason: 'attempts_exhausted' } },
  );
  await db.jobs.deleteOne({ orgId, type: tagJob, 'payload.runId': unqueuedRun._id });
  assert.equal(await upkeep.recoverStuck({ now: later, orgId }), 2);
  assert.deepEqual(statuses(await storedRun(stuck)), [['failed', 'attempts_exhausted']]);
  await work();
  assert.equal((await storedRun(unqueued)).status, 'succeeded');
});

test('a hold on the workspace stops workflows, and limits hold under concurrency', async (context) => {
  const kit = await startAutomation(context);
  const { tag, addTags, active, call, draft, respond, settle, work, storedRun, db, orgId } = kit;
  const lead = await tag();
  await active([addTags(lead)]);
  const response = await respond('held@example.test');
  await settle([followJob]);
  await db.organizations.updateOne(
    { _id: orgId },
    { $set: { collectionHold: { status: 'held', reason: 'support_flag', at: new Date() } } },
  );
  await work();
  assert.deepEqual(statuses(await storedRun(response)), [['cancelled', 'workspace_suspended']]);
  await db.organizations.updateOne({ _id: orgId }, { $unset: { collectionHold: true } });

  // Ten may be on for one form. Fifteen are turned on at once.
  const drafts = [];
  for (let count = 0; count < 15; count += 1) {
    drafts.push(await draft([addTags(lead)], { name: `Workflow ${count}` }));
  }
  const answers = await Promise.all(
    drafts.map((id) => call('POST', `/workflows/${id}/publish`, { revision: 0, activate: true })),
  );
  assert.equal(await db.workflows.countDocuments({ orgId, status: 'active' }), 10);
  assert.ok(answers.every(({ status, body }) => status === 200 || body.code === 'workflow_limit'));
});
