import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  automationLimits,
  type createWorkflow,
  type Permission,
  type publishWorkflow,
  type updateWorkflow,
  type WorkflowAction,
  type WorkflowDetail,
  type WorkflowIssue,
  type WorkflowOptions,
  type WorkflowPage,
  type WorkflowPageQuery,
  type WorkflowRow,
  type WorkflowVersionPage,
  type WorkflowVersionQuery,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { matchesText, paginate } from '../../common/pagination.js';
import { rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { normalised } from '../../common/text.js';
import { Database, duplicateOn } from '../../database/database.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import { People } from '../../platform/access/people.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import type { AuditAction, AuditDetails } from '../../platform/audit/audit.repository.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { ContactTagging } from '../contacts/index.js';
import { FormCatalog } from '../form-catalog/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import {
  automationIndexes,
  AutomationRepository,
  type Workflow,
  type WorkflowDefinition,
  type WorkflowVersion,
} from './automation.repository.js';
import { Definitions } from './definitions.js';
import { Engine } from './engine.js';
import { formTriggerKey } from './triggers/form-response.js';

const added = { limit: 60, everyMs: 5 * 60_000 };
const problemsWithinMs = 7 * 86_400_000;
const choices = 1_000;

export type Change = { orgId: string; userId: string; requestId: string };

const missing = () => new ApiException(404, 'not_found', 'Workflow not found.');
const stale = () =>
  new ApiException(
    409,
    'stale_workflow',
    'Someone else changed this workflow since you opened it. Check their changes and try again.',
  );
const archived = () =>
  new ApiException(409, 'workflow_archived', 'This workflow is archived. Restore it to change it.');
const incomplete = () =>
  new ApiException(
    422,
    'workflow_incomplete',
    'This workflow isn’t ready to turn on. Fix what it lists, then try again.',
  );
const confirmationExists = () =>
  new ApiException(
    409,
    'confirmation_exists',
    'Another workflow that is on already sends the confirmation for this form. Pause it first.',
  );
const limitReached = (message: string) => new ApiException(422, 'workflow_limit', message);

/** As people read them now: one stored before senders had names of their own has none. */
const read = (actions: readonly WorkflowAction[]) =>
  actions.map((action): WorkflowAction => {
    if (action.type !== 'email.confirmation') {
      return action;
    }
    const { id, type, fromName, ...content } = action as Omit<typeof action, 'fromName'> & {
      fromName?: string | null;
    };
    return { id, type, fromName: fromName ?? null, ...content };
  });
/** Both come from the same schema, so equal definitions read the same. */
const same = (one: WorkflowDefinition, other: WorkflowDefinition) =>
  JSON.stringify([one.trigger, read(one.actions)]) ===
  JSON.stringify([other.trigger, read(other.actions)]);

/** Workflows themselves: their drafts and versions, and the periods they are on. */
@Injectable()
export class Workflows {
  constructor(
    private readonly repository: AutomationRepository,
    private readonly definitions: Definitions,
    private readonly engine: Engine,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly people: People,
    private readonly forms: FormCatalog,
    private readonly websites: WebsiteCatalog,
    private readonly tagging: ContactTagging,
    private readonly limits: RateLimitsRepository,
    private readonly db: Database,
  ) {}

  private transaction<T>(
    { orgId, userId }: Change,
    permission: Permission,
    work: (scope: WorkspaceScope, session: ClientSession) => Promise<T>,
  ) {
    return this.db
      .transaction(async (session) =>
        work(
          await this.access.require(orgId, userId, permission, { session, lock: true }),
          session,
        ),
      )
      .catch((error: unknown) => {
        throw duplicateOn(error, automationIndexes.exclusive) ? confirmationExists() : error;
      });
  }

  /** The workflow is written first, so changes to it run one after the other. */
  private change<T>(
    change: Change,
    permission: Permission,
    workflowId: string,
    work: (scope: WorkspaceScope, workflow: Workflow, session: ClientSession) => Promise<T>,
    { whileArchived = false } = {},
  ) {
    return this.transaction(change, permission, async (scope, session) => {
      const workflow = await this.repository
        .workflows(scope)
        .findOneAndUpdate(
          { _id: workflowId },
          { $inc: { lockSequence: 1 } },
          { session, returnDocument: 'after' },
        );
      if (!workflow) {
        throw missing();
      }
      if (workflow.status === 'archived' && !whileArchived) {
        throw archived();
      }
      return work(scope, workflow, session);
    });
  }

  /** Identifiers, counts and types only: never what an email says or a tag is called. */
  private record(
    session: ClientSession,
    { orgId, userId, requestId }: Change,
    action: AuditAction,
    workflowId: string,
    details?: AuditDetails,
  ) {
    return this.audit.record(session, {
      scope: 'workspace',
      orgId,
      actorUserId: userId,
      action,
      resource: { type: 'workflow', id: workflowId },
      requestId,
      ...(details && { details }),
    });
  }

  private set(
    scope: WorkspaceScope,
    change: Change,
    workflowId: string,
    $set: Partial<Workflow>,
    session: ClientSession,
    $unset?: Partial<Record<keyof Workflow, true>>,
  ) {
    return this.repository.workflows(scope).updateOne(
      { _id: workflowId },
      {
        $set: { ...$set, updatedAt: new Date(), updatedBy: change.userId },
        $inc: { revision: 1 },
        ...($unset && { $unset }),
      },
      { session },
    );
  }

  private triggerKey({ trigger }: WorkflowDefinition) {
    return this.definitions.trigger(trigger.type).key(trigger);
  }

  private async requireForm(scope: WorkspaceScope, formId: string, session: ClientSession) {
    const form = await this.forms.find(scope, formId, session);
    if (!form || form.status === 'archived') {
      throw new ApiException(422, 'validation_failed', 'Choose a form from this workspace.', {
        trigger: 'Choose a form from this workspace.',
      });
    }
  }

  private async requireRoom(scope: WorkspaceScope, session?: ClientSession) {
    const open = await this.repository
      .workflows(scope)
      .countDocuments({ status: { $ne: 'archived' } }, session ? { session } : {});
    if (open >= automationLimits.workflows) {
      throw limitReached(
        `A workspace can have ${automationLimits.workflows} workflows. Archive one first.`,
      );
    }
  }

  async create(change: Change, input: z.infer<typeof createWorkflow>): Promise<{ id: string }> {
    await rateLimit(this.limits, 'workflows:add', change.userId, added.limit, added.everyMs);
    const { operationId, name, ...draft } = input;
    try {
      return await this.transaction(change, 'automation.manage', async (scope, session) => {
        const workflows = this.repository.workflows(scope);
        const prior = await workflows.findOne({ operationId }, { session });
        if (prior) {
          return { id: prior._id };
        }
        await this.requireRoom(scope, session);
        await this.requireForm(scope, draft.trigger.formId, session);
        const now = new Date();
        const _id = randomUUID();
        await workflows.insertOne(
          {
            _id,
            orgId: scope.orgId,
            name,
            sortName: normalised(name),
            status: 'draft',
            triggerKey: this.triggerKey(draft),
            draft,
            revision: 0,
            lockSequence: 0,
            createdBy: change.userId,
            createdAt: now,
            updatedBy: change.userId,
            updatedAt: now,
            operationId,
          },
          { session },
        );
        await this.record(session, change, 'workflow.created', _id, {
          formId: draft.trigger.formId,
        });
        return { id: _id };
      });
    } catch (error) {
      if (duplicateOn(error, automationIndexes.operation)) {
        return this.create(change, input);
      }
      throw error;
    }
  }

  async update(change: Change, workflowId: string, input: z.infer<typeof updateWorkflow>) {
    await this.change(change, 'automation.manage', workflowId, async (scope, workflow, session) => {
      if (workflow.revision !== input.revision) {
        throw stale();
      }
      const draft = {
        trigger: input.trigger ?? workflow.draft.trigger,
        actions: input.actions ?? workflow.draft.actions,
      };
      const triggerKey = this.triggerKey(draft);
      if (triggerKey !== workflow.triggerKey) {
        if (workflow.currentVersionId) {
          throw new ApiException(
            409,
            'conflict',
            'A published workflow keeps its form. Make a new one for another form.',
          );
        }
        await this.requireForm(scope, draft.trigger.formId, session);
      }
      const name = input.name ?? workflow.name;
      if (name === workflow.name && same(draft, workflow.draft)) {
        return;
      }
      await this.set(
        scope,
        change,
        workflowId,
        { name, sortName: normalised(name), draft, triggerKey },
        session,
      );
      await this.record(session, change, 'workflow.updated', workflowId, {
        renamed: name !== workflow.name,
        actions: draft.actions.map(({ type }) => type).join(', '),
      });
    });
  }

  /** What stands in the way of a definition, or keeps it from doing all it says. */
  private async issues(
    scope: WorkspaceScope,
    { trigger, actions }: WorkflowDefinition,
    session?: ClientSession,
  ): Promise<WorkflowIssue[]> {
    const found = (
      await this.definitions.trigger(trigger.type).issues(scope, trigger, session)
    ).map((issue): WorkflowIssue => ({ ...issue, actionId: null }));
    if (actions.length === 0) {
      found.push({ code: 'no_actions', blocking: true, actionId: null });
    }
    for (const action of actions) {
      const definition = this.definitions.action(action.type);
      const about = definition
        ? await definition.issues(scope, action, trigger, session)
        : [{ code: 'action_unavailable', blocking: true }];
      found.push(...about.map((issue) => ({ ...issue, actionId: action.id })));
      if (
        definition?.exclusive &&
        actions.findIndex(({ type }) => type === action.type) !== actions.indexOf(action)
      ) {
        found.push({ code: 'action_repeated', blocking: true, actionId: action.id });
      }
    }
    return found;
  }

  /** What stops this workflow, whatever its draft says. */
  private async stops(scope: WorkspaceScope, { _id, draft }: Workflow): Promise<WorkflowIssue[]> {
    const { trigger } = draft;
    const found = await Promise.all(
      draft.actions.map(async ({ id, type }) =>
        ((await this.definitions.action(type)?.stops?.(scope, _id, trigger)) ?? []).map(
          (issue) => ({
            ...issue,
            actionId: id,
          }),
        ),
      ),
    );
    return found.flat();
  }

  private async requireReady(
    scope: WorkspaceScope,
    definition: WorkflowDefinition,
    session: ClientSession,
  ) {
    if ((await this.issues(scope, definition, session)).some(({ blocking }) => blocking)) {
      throw incomplete();
    }
    for (const action of definition.actions) {
      const permission = this.definitions.permissionFor(action);
      if (permission && !allows(scope.membership, permission)) {
        throw new ApiException(
          403,
          'forbidden',
          'This workflow changes contacts, so turning it on also needs permission to edit them.',
        );
      }
    }
  }

  private exclusiveKeys({ trigger, actions }: WorkflowDefinition) {
    const key = this.definitions.trigger(trigger.type).key(trigger);
    return actions
      .filter(({ type }) => this.definitions.action(type)?.exclusive)
      .map(({ type }) => `${type}:${key}`);
  }

  /** Turns a workflow on, from now: what came in earlier is not acted on. */
  private async activate(
    scope: WorkspaceScope,
    change: Change,
    workflow: Workflow,
    definition: WorkflowDefinition,
    now: Date,
    session: ClientSession,
  ): Promise<Partial<Workflow>> {
    const { trigger } = definition;
    const listening = this.definitions.trigger(trigger.type);
    if (!(await listening.lockSource(scope, trigger, session))) {
      throw incomplete();
    }
    const { triggerKey } = workflow;
    const active = await this.repository
      .workflows(scope)
      .countDocuments({ triggerKey, status: 'active' }, { session });
    if (active >= automationLimits.activePerForm) {
      throw limitReached(
        `A form can have ${automationLimits.activePerForm} workflows on at once. Pause one first.`,
      );
    }
    const activationId = randomUUID();
    await this.repository.activations(scope).insertOne(
      {
        _id: activationId,
        orgId: scope.orgId,
        workflowId: workflow._id,
        triggerKey,
        from: now,
        startedBy: change.userId,
      },
      { session },
    );
    return {
      status: 'active',
      activationId,
      exclusiveKeys: this.exclusiveKeys(definition),
    };
  }

  /** Publishes the draft as a new version, exactly as it was read, and turns it on if asked. */
  async publish(change: Change, workflowId: string, input: z.infer<typeof publishWorkflow>) {
    await this.change(
      change,
      'automation.publish',
      workflowId,
      async (scope, workflow, session) => {
        if (workflow.revision !== input.revision) {
          throw stale();
        }
        const { draft } = workflow;
        await this.requireReady(scope, draft, session);
        const current =
          workflow.currentVersionId &&
          (await this.repository
            .versions(scope)
            .findOne({ _id: workflow.currentVersionId }, { session }));
        const activating = input.activate && workflow.status !== 'active';
        if (current && same(current, draft) && !activating) {
          return;
        }
        const now = new Date();
        const version = (workflow.currentVersion ?? 0) + 1;
        const versionId = randomUUID();
        const pins: WorkflowVersion['pins'] = {};
        for (const action of draft.actions) {
          const pin = await this.definitions
            .action(action.type)
            ?.pin?.(scope, action, draft.trigger, session);
          if (pin) {
            pins[action.id] = pin;
          }
        }
        await this.repository.versions(scope).insertOne(
          {
            _id: versionId,
            orgId: scope.orgId,
            workflowId,
            version,
            format: 1,
            ...draft,
            pins,
            publishedBy: change.userId,
            publishedAt: now,
          },
          { session },
        );
        await this.set(
          scope,
          change,
          workflowId,
          {
            currentVersionId: versionId,
            currentVersion: version,
            ...(activating
              ? await this.activate(scope, change, workflow, draft, now, session)
              : workflow.status === 'active'
                ? { exclusiveKeys: this.exclusiveKeys(draft) }
                : { status: 'paused' as const }),
          },
          session,
        );
        await this.record(session, change, 'workflow.published', workflowId, {
          version,
          active: activating || workflow.status === 'active',
          actions: draft.actions.map(({ type }) => type).join(', '),
        });
      },
    );
  }

  /** Turns the published version on again. A draft being edited is left alone. */
  async resume(change: Change, workflowId: string) {
    await this.change(
      change,
      'automation.publish',
      workflowId,
      async (scope, workflow, session) => {
        if (workflow.status === 'active') {
          return;
        }
        const version =
          workflow.currentVersionId &&
          (await this.repository
            .versions(scope)
            .findOne({ _id: workflow.currentVersionId }, { session }));
        if (!version) {
          throw new ApiException(409, 'conflict', 'Publish this workflow to turn it on.');
        }
        await this.requireReady(scope, version, session);
        const next = await this.activate(scope, change, workflow, version, new Date(), session);
        await this.set(scope, change, workflowId, next, session);
        await this.record(session, change, 'workflow.activated', workflowId, {
          version: version.version,
        });
      },
    );
  }

  /**
   * Ends the period it was on. Responses from then on start nothing, and what it hadn't begun is
   * cancelled for good: turning it on again doesn't bring it back.
   */
  private async deactivate(
    scope: WorkspaceScope,
    userId: string,
    { activationId }: Workflow,
    reason: 'workflow_paused' | 'workflow_archived',
    session: ClientSession,
  ) {
    if (!activationId) {
      return;
    }
    await this.repository
      .activations(scope)
      .updateOne(
        { _id: activationId, to: { $exists: false } },
        { $set: { to: new Date(), endedBy: userId, endReason: reason } },
        { session },
      );
    await this.engine.queueHalt(session, scope, { activationId, reason });
  }

  async pause(change: Change, workflowId: string) {
    await this.change(change, 'automation.manage', workflowId, async (scope, workflow, session) => {
      if (workflow.status !== 'active') {
        return;
      }
      await this.deactivate(scope, change.userId, workflow, 'workflow_paused', session);
      await this.set(scope, change, workflowId, { status: 'paused' }, session, {
        activationId: true,
        exclusiveKeys: true,
      });
      await this.record(session, change, 'workflow.paused', workflowId);
    });
  }

  /** Turns one off after a restore. It is audited like any other, by nobody in the workspace. */
  async stopForRecovery(
    scope: WorkspaceScope,
    workflowId: string,
    archive: boolean,
    requestId: string,
  ) {
    const change: Change = { orgId: scope.orgId, userId: 'recovery', requestId };
    await this.db.transaction(async (session) => {
      const workflow = await this.repository
        .workflows(scope)
        .findOne({ _id: workflowId, status: 'active' }, { session });
      if (!workflow) {
        return;
      }
      const reason = archive ? 'workflow_archived' : 'workflow_paused';
      await this.deactivate(scope, change.userId, workflow, reason, session);
      await this.repository.workflows(scope).updateOne(
        { _id: workflowId },
        {
          $set: { status: archive ? 'archived' : 'paused', updatedAt: new Date() },
          $inc: { revision: 1, lockSequence: 1 },
          $unset: { activationId: true, exclusiveKeys: true },
        },
        { session },
      );
      await this.record(
        session,
        change,
        archive ? 'workflow.archived' : 'workflow.paused',
        workflowId,
      );
    });
  }

  async setArchived(change: Change, workflowId: string, archive: boolean) {
    await this.change(
      change,
      'automation.manage',
      workflowId,
      async (scope, workflow, session) => {
        if ((workflow.status === 'archived') === archive) {
          return;
        }
        if (archive) {
          await this.deactivate(scope, change.userId, workflow, 'workflow_archived', session);
          await this.set(scope, change, workflowId, { status: 'archived' }, session, {
            activationId: true,
            exclusiveKeys: true,
          });
        } else {
          await this.requireRoom(scope, session);
          await this.set(
            scope,
            change,
            workflowId,
            { status: workflow.currentVersionId ? 'paused' : 'draft' },
            session,
          );
        }
        await this.record(
          session,
          change,
          archive ? 'workflow.archived' : 'workflow.restored',
          workflowId,
        );
      },
      { whileArchived: true },
    );
  }

  /** Only one that was never on, so there is no history to lose. Others are archived. */
  async remove(change: Change, workflowId: string) {
    await this.change(
      change,
      'automation.manage',
      workflowId,
      async (scope, _workflow, session) => {
        const used = await this.repository
          .activations(scope)
          .findOne({ workflowId }, { session, projection: { _id: 1 } });
        if (used) {
          throw new ApiException(
            409,
            'conflict',
            'This workflow has been on, so its history is kept. Archive it instead.',
          );
        }
        await this.repository.versions(scope).deleteMany({ workflowId }, { session });
        await this.repository.workflows(scope).deleteOne({ _id: workflowId }, { session });
        await this.record(session, change, 'workflow.deleted', workflowId);
      },
      { whileArchived: true },
    );
  }

  private async rows(scope: WorkspaceScope, workflows: Workflow[]): Promise<WorkflowRow[]> {
    if (workflows.length === 0) {
      return [];
    }
    const ids = workflows.map(({ _id }) => _id);
    const since = new Date(Date.now() - problemsWithinMs);
    const [forms, versions, problems, runs, latest] = await Promise.all([
      this.forms.labels(
        scope,
        workflows.map(({ draft }) => draft.trigger.formId),
      ),
      this.repository
        .versions(scope)
        .find({
          _id: { $in: workflows.flatMap((item) => item.currentVersionId ?? []) },
        })
        .toArray(),
      this.repository
        .runs(scope)
        .aggregate<{ _id: string; count: number }>([
          { $match: { workflowId: { $in: ids }, status: 'failed', createdAt: { $gte: since } } },
          { $group: { _id: '$workflowId', count: { $sum: 1 } } },
        ])
        .toArray(),
      // Counted from the index, and only so far: past that the exact number says nothing.
      Promise.all(
        ids.map((workflowId) =>
          this.repository
            .runs(scope)
            .countDocuments({ workflowId }, { limit: automationLimits.runsCounted }),
        ),
      ),
      // One look each at the index's end, rather than reading every run to find the last.
      Promise.all(
        ids.map((workflowId) =>
          this.repository
            .runs(scope)
            .findOne({ workflowId }, { projection: { createdAt: 1 }, sort: { createdAt: -1 } }),
        ),
      ),
    ]);
    return workflows.map((workflow, index) => {
      const form = forms.find(({ _id }) => _id === workflow.draft.trigger.formId);
      const version = versions.find(({ _id }) => _id === workflow.currentVersionId);
      return {
        id: workflow._id,
        name: workflow.name,
        status: workflow.status,
        form: form ? { id: form._id, name: form.name, status: form.status } : null,
        actions: (version ?? workflow.draft).actions.map(({ type }) => type),
        version: workflow.currentVersion ?? null,
        unpublishedChanges: version !== undefined && !same(version, workflow.draft),
        runs: runs[index] ?? 0,
        lastRunAt: latest[index]?.createdAt.toISOString() ?? null,
        recentProblems: problems.find(({ _id }) => _id === workflow._id)?.count ?? 0,
        createdAt: workflow.createdAt.toISOString(),
        updatedAt: workflow.updatedAt.toISOString(),
      };
    });
  }

  async page(orgId: string, userId: string, query: WorkflowPageQuery): Promise<WorkflowPage> {
    const scope = await this.access.require(orgId, userId, 'automation.read');
    const found = await paginate<Workflow>(
      (pipeline, options) =>
        this.repository
          .workflows(scope)
          .aggregate<{ items: Workflow[]; count: { total: number }[] }>(pipeline, options)
          .toArray(),
      [
        {
          $match: {
            ...(query.status === 'current' && { status: { $ne: 'archived' } }),
            ...(query.status !== 'current' && query.status !== 'all' && { status: query.status }),
            ...(query.formId && { triggerKey: formTriggerKey(query.formId) }),
          },
        },
        ...matchesText(normalised(query.q), ['sortName']),
      ],
      query,
      query.sort === 'name' ? 'sortName' : query.sort,
      { lockSequence: 0 },
    );
    return { ...found, items: await this.rows(scope, found.items) };
  }

  async detail(orgId: string, userId: string, workflowId: string): Promise<WorkflowDetail> {
    const scope = await this.access.require(orgId, userId, 'automation.read');
    const workflow = await this.repository.workflows(scope).findOne({ _id: workflowId });
    if (!workflow) {
      throw missing();
    }
    const archived = workflow.status === 'archived';
    const [[row], version, activation, stops, issues] = await Promise.all([
      this.rows(scope, [workflow]),
      workflow.currentVersionId
        ? this.repository.versions(scope).findOne({ _id: workflow.currentVersionId })
        : null,
      workflow.activationId
        ? this.repository.activations(scope).findOne({ _id: workflow.activationId })
        : null,
      archived ? [] : this.stops(scope, workflow),
      archived ? [] : this.issues(scope, workflow.draft),
    ]);
    if (!row) {
      throw missing();
    }
    const person = await this.people.find([
      workflow.createdBy,
      workflow.updatedBy,
      version?.publishedBy,
    ]);
    return {
      ...row,
      revision: workflow.revision,
      draft: { ...workflow.draft, actions: read(workflow.draft.actions) },
      published: version && {
        version: version.version,
        publishedAt: version.publishedAt.toISOString(),
        publishedBy: person(version.publishedBy),
        actions: read(version.actions),
      },
      activeSince: activation?.from.toISOString() ?? null,
      issues: [...stops, ...issues],
      createdBy: person(workflow.createdBy),
      updatedBy: person(workflow.updatedBy),
    };
  }

  /** What was published, newest first. */
  async versions(
    orgId: string,
    userId: string,
    workflowId: string,
    { page, pageSize }: WorkflowVersionQuery,
  ): Promise<WorkflowVersionPage> {
    const scope = await this.access.require(orgId, userId, 'automation.read');
    const workflow = await this.repository
      .workflows(scope)
      .findOne({ _id: workflowId }, { projection: { currentVersionId: 1 } });
    if (!workflow) {
      throw missing();
    }
    const versions = this.repository.versions(scope);
    const [found, total] = await Promise.all([
      versions
        .find(
          { workflowId },
          { sort: { version: -1 }, skip: (page - 1) * pageSize, limit: pageSize },
        )
        .toArray(),
      versions.countDocuments({ workflowId }),
    ]);
    const person = await this.people.find(found.map(({ publishedBy }) => publishedBy));
    return {
      items: found.map(({ _id, version, publishedAt, publishedBy, actions }) => ({
        version,
        publishedAt: publishedAt.toISOString(),
        publishedBy: person(publishedBy),
        current: _id === workflow.currentVersionId,
        actions: read(actions),
      })),
      total,
      page,
      pageSize,
    };
  }

  async options(orgId: string, userId: string): Promise<WorkflowOptions> {
    const scope = await this.access.require(orgId, userId, 'automation.read');
    const [forms, tags, websites] = await Promise.all([
      this.forms.usable(scope, choices),
      allows(scope.membership, 'contacts.read') ? this.tagging.all(scope) : null,
      this.websites.withHostnames(scope, choices),
    ]);
    return {
      forms,
      tags,
      hostnames: [...new Set(websites.flatMap(({ hostnames }) => hostnames))].slice(0, choices),
    };
  }

  /** Reply addresses that workflows that are on send replies to, as published. */
  async replyAddressesInUse(scope: WorkspaceScope, session?: ClientSession) {
    const option = session ? { session } : {};
    const active = await this.repository
      .workflows(scope)
      .find({ status: 'active' }, { ...option, projection: { currentVersionId: 1 } })
      .toArray();
    const versions = await this.repository
      .versions(scope)
      .find({ _id: { $in: active.flatMap((item) => item.currentVersionId ?? []) } }, option)
      .toArray();
    return new Set(
      versions.flatMap(({ actions }) =>
        actions.flatMap((action) =>
          action.type === 'email.confirmation' && action.replyToId ? [action.replyToId] : [],
        ),
      ),
    );
  }
}
