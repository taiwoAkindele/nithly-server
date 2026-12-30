import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { AutomationUpkeep } from '../dist/modules/automation/automation-upkeep.js';
import { followJob, haltJob } from '../dist/modules/automation/engine.js';
import { contactSyncJob } from '../dist/modules/contacts/contact-sync.js';
import { startCampaigns } from './campaigns-fixture.mjs';

export const tagJob = 'automation.add_tags';
export const emailJob = 'automation.confirm_by_email';
const actionJobs = [tagJob, emailJob];

/** A workspace with one website and form, and what automation tests do with them. */
export const startAutomation = async (context, environment = {}) => {
  const fixture = await startCampaigns(context, environment);
  const { app, db, orgId, site, ok, settle, setMember } = fixture;
  const tag = async (name = `Tag ${randomBytes(3).toString('hex')}`) =>
    (await ok('POST', '/contact-tags', { name })).id;
  const addTags = (...tagIds) => ({ id: randomUUID(), type: 'contact.add_tags', tagIds });
  const trigger = { type: 'form.response_accepted', formId: site.formId };
  const draft = async (actions, input = {}) =>
    (
      await ok('POST', '/workflows', {
        name: 'New customers',
        trigger,
        actions,
        operationId: randomUUID(),
        ...input,
      })
    ).id;
  const view = (workflowId) => ok('GET', `/workflows/${workflowId}`);
  const publish = async (workflowId, activate = true) =>
    ok('POST', `/workflows/${workflowId}/publish`, {
      revision: (await view(workflowId)).revision,
      activate,
    });
  /** A workflow that is on. */
  const active = async (actions, input) => {
    const id = await draft(actions, input);
    await publish(id);
    return id;
  };
  const act = (workflowId, verb) => ok('POST', `/workflows/${workflowId}/${verb}`, {});
  /** Everything a response causes, in the order a server would get to it. */
  const work = async (types = []) => {
    const rest = [contactSyncJob, followJob, haltJob, 'automation.email_confirmed', ...types];
    await settle(rest);
    for (let round = 0; round < 5; round += 1) {
      // A waiting action comes back later: tests don't wait for that.
      await db.jobs.updateMany(
        { orgId, type: { $in: actionJobs }, status: 'pending' },
        { $set: { nextRunAt: new Date() } },
      );
      const before = await db.jobs.countDocuments({
        orgId,
        type: { $in: actionJobs },
        status: 'pending',
      });
      if (before === 0) {
        break;
      }
      // A type may use only some of the slots, so a batch takes several goes.
      while ((await fixture.runOnce(actionJobs)) > 0) {
        await settle(rest);
      }
      await settle(rest);
    }
  };
  const runs = (query = {}, cookie) => ok('POST', '/workflow-runs/search', query, cookie);
  const storedRun = (submissionId, workflowId) =>
    db.workflowRuns.findOne({
      orgId,
      subjectId: submissionId,
      ...(workflowId && { workflowId }),
    });
  const contactOf = (email) => db.contacts.findOne({ orgId, email });
  const permit = (automationAccess, contactAccess) =>
    setMember({ automationAccess, ...(contactAccess && { contactAccess }) });
  assert.ok(site.formId);
  return {
    ...fixture,
    upkeep: app.get(AutomationUpkeep),
    tag,
    addTags,
    trigger,
    draft,
    view,
    publish,
    active,
    act,
    work,
    runs,
    storedRun,
    contactOf,
    permit,
  };
};
