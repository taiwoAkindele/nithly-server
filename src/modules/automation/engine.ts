import { Injectable } from '@nestjs/common';
import { automationLimits, type WorkflowAction, type WorkflowTriggerType } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { derivedId } from '../../platform/crypto/tokens.js';
import {
  GiveUp,
  type JobContext,
  JobQueue,
  type NewJob,
  Postpone,
  RetryLater,
} from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import type { Job } from '../../platform/jobs/jobs.repository.js';
import {
  AutomationRepository,
  type StoredRun,
  type StoredRunAction,
  type WorkflowVersion,
} from './automation.repository.js';
import {
  type ActionDefinition,
  type ActionResult,
  Definitions,
  type Execution,
  type Step,
  type TriggerSubject,
} from './definitions.js';
import { type FinalResult, isOpen, runStatusOf, settled } from './run-state.js';

export const followJob = 'automation.follow';
export const haltJob = 'automation.halt';
const dayMs = 86_400_000;
/**
 * Something older than this never starts a run. Runs are kept much longer, so whatever still can
 * start one has its history to say that it already did.
 */
export const startWithinMs = 30 * dayMs;
const haltBatch = 100;
/** What stops a run while its subject doesn't count, and only then can be undone. */
export const withdrawnReason = 'response_withdrawn';

export const runIdOf = (workflowId: string, subjectId: string) =>
  derivedId('workflow-run', workflowId, subjectId);
export const actionJobKey = (
  definition: Pick<ActionDefinition, 'job'>,
  runId: string,
  id: string,
) => `${definition.job}:${runId}:${id}`;

/**
 * Carries out workflows. It follows what happens, starts one run for each workflow that was on at
 * the time, and gives every action its own job.
 *
 * What may run is decided from records, never from when a job happens to be processed: the
 * periods a workflow was on, the versions it had, and the subject as it is now. So events that
 * repeat, arrive late or out of order, and servers that stop halfway, all end the same way.
 */
@Injectable()
export class Engine {
  constructor(
    private readonly repository: AutomationRepository,
    private readonly definitions: Definitions,
    private readonly workspaces: WorkspacesRepository,
    private readonly db: Database,
    private readonly jobs: JobQueue,
    private readonly runner: JobRunner,
  ) {}

  /** Registers the engine's own jobs, and one for each action, once they are all known. */
  start() {
    this.runner.register(haltJob, (job, context) => this.halt(job, context));
    for (const definition of this.definitions.allActions()) {
      this.runner.register(
        definition.job,
        (job, context) => this.act(definition, job, context),
        definition.policy,
      );
    }
  }

  /**
   * Makes the runs about one subject right, as it is now: started if it counts and workflows were
   * on when it happened, stopped while it doesn't count, and carried on when it counts again.
   */
  follow(
    scope: WorkspaceScope,
    type: WorkflowTriggerType,
    subjectId: string,
  ): Promise<'followed' | 'gone'> {
    return this.db.transaction(async (session) => {
      const subject = await this.definitions.trigger(type).lock(scope, subjectId, session);
      if (!subject) {
        return 'gone' as const;
      }
      const runs = await this.repository
        .runs(scope)
        .find({ subjectId, trigger: type }, { session })
        .toArray();
      if (subject.state === 'withdrawn') {
        for (const run of runs) {
          await this.stop(scope, run, withdrawnReason, session);
        }
        return 'followed' as const;
      }
      for (const run of runs) {
        await this.carryOn(scope, run, session);
      }
      await this.begin(scope, type, subject, new Set(runs.map((run) => run.workflowId)), session);
      return 'followed' as const;
    });
  }

  private async begin(
    scope: WorkspaceScope,
    type: WorkflowTriggerType,
    subject: TriggerSubject,
    begun: ReadonlySet<string>,
    session: ClientSession,
  ) {
    const now = new Date();
    if (now.getTime() - subject.occurredAt.getTime() > startWithinMs) {
      return;
    }
    // On when it happened, whatever has become of the workflow since.
    const activations = await this.repository
      .activations(scope)
      .find(
        {
          triggerKey: subject.key,
          from: { $lte: subject.occurredAt },
          $or: [{ to: { $exists: false } }, { to: { $gt: subject.occurredAt } }],
        },
        // Two periods can overlap by the difference between two servers' clocks: the later one
        // counts, and only that one.
        { session, sort: { from: -1 } },
      )
      .toArray();
    const started = new Set(begun);
    for (const activation of activations) {
      if (started.has(activation.workflowId)) {
        continue;
      }
      started.add(activation.workflowId);
      const [version] = await this.repository
        .versions(scope)
        .find(
          { workflowId: activation.workflowId, publishedAt: { $lte: subject.occurredAt } },
          { session, sort: { version: -1 }, limit: 1 },
        )
        .toArray();
      if (!version) {
        continue;
      }
      // Turned off before this was looked at: its history says so, and it never runs.
      const ended = activation.to && (activation.endReason ?? 'workflow_paused');
      const actions = version.actions.map(({ id, type }): StoredRunAction => ({
        id,
        type,
        status: ended ? 'cancelled' : 'waiting',
        ...(ended && { reason: ended, finishedAt: now }),
        attempts: 0,
      }));
      const run: StoredRun = {
        _id: runIdOf(activation.workflowId, subject.id),
        orgId: scope.orgId,
        workflowId: activation.workflowId,
        versionId: version._id,
        version: version.version,
        activationId: activation._id,
        trigger: type,
        subjectId: subject.id,
        ...subject.facts,
        occurredAt: subject.occurredAt,
        status: runStatusOf(actions),
        actions,
        createdAt: now,
        updatedAt: now,
        ...(ended && { finishedAt: now }),
        purgeAt: new Date(now.getTime() + automationLimits.historyDays * dayMs),
      };
      await this.repository.runs(scope).insertOne(run, { session });
      if (!ended) {
        for (const action of actions) {
          const job = this.jobFor(run, action);
          if (job) {
            await this.jobs.enqueue(session, job);
          }
        }
      }
    }
  }

  private jobFor(run: Pick<StoredRun, '_id' | 'orgId'>, action: StoredRunAction): NewJob | null {
    const definition = this.definitions.action(action.type);
    return definition
      ? {
          key: actionJobKey(definition, run._id, action.id),
          type: definition.job,
          orgId: run.orgId,
          payload: { runId: run._id, actionId: action.id },
          maxAttempts: definition.maxAttempts,
        }
      : null;
  }

  /** What was stopped because the subject didn't count goes on, if its workflow never went off. */
  private async carryOn(scope: WorkspaceScope, run: StoredRun, session: ClientSession) {
    const stopped = run.actions.filter(
      ({ status, reason }) => status === 'cancelled' && reason === withdrawnReason,
    );
    if (stopped.length === 0 || (await this.endOf(scope, run, session))) {
      return;
    }
    const actions = run.actions.map((action): StoredRunAction => {
      if (!stopped.includes(action)) {
        return action;
      }
      const { id, type, attempts } = action;
      return { id, type, attempts, status: 'waiting' };
    });
    await this.save(scope, run, actions, session);
    for (const action of stopped) {
      const job = this.jobFor(run, action);
      if (job) {
        await this.jobs.restart(session, job);
      }
    }
  }

  /** Why the workflow went off since this run began, or null while it is still on. */
  private async endOf(scope: WorkspaceScope, run: StoredRun, session: ClientSession) {
    const activation = await this.repository
      .activations(scope)
      .findOne({ _id: run.activationId }, { session });
    if (!activation) {
      return 'workflow_paused';
    }
    return activation.to ? (activation.endReason ?? 'workflow_paused') : null;
  }

  /** Stops what a run hasn't finished. What it has done stays done. */
  async stop(scope: WorkspaceScope, run: StoredRun, reason: string, session: ClientSession) {
    if (!run.actions.some(isOpen)) {
      return;
    }
    const now = new Date();
    const actions: StoredRunAction[] = [];
    for (const action of run.actions) {
      if (!isOpen(action)) {
        actions.push(action);
        continue;
      }
      const definition = this.definitions.action(action.type);
      actions.push(
        settled(action, await this.interrupted(scope, run, action, reason, session), now),
      );
      if (definition) {
        await this.jobs.cancel(session, actionJobKey(definition, run._id, action.id), reason);
      }
    }
    await this.save(scope, run, actions, session);
  }

  private async interrupted(
    scope: WorkspaceScope,
    run: StoredRun,
    action: StoredRunAction,
    reason: string,
    session: ClientSession,
  ): Promise<FinalResult> {
    const result =
      action.status === 'running'
        ? await this.definitions
            .action(action.type)
            ?.interrupt?.(scope, run, action.id, reason, session)
        : undefined;
    return !result || result.kind === 'wait' || result.kind === 'retry'
      ? { kind: 'cancelled', reason }
      : result;
  }

  /** Always inside a transaction that read the run, so two changes to it can't both apply. */
  private async save(
    scope: WorkspaceScope,
    run: Pick<StoredRun, '_id'>,
    actions: StoredRunAction[],
    session: ClientSession,
  ) {
    const now = new Date();
    const status = runStatusOf(actions);
    await this.repository
      .runs(scope)
      .updateOne(
        { _id: run._id },
        status === 'waiting'
          ? { $set: { actions, status, updatedAt: now }, $unset: { finishedAt: true } }
          : { $set: { actions, status, updatedAt: now, finishedAt: now } },
        { session },
      );
  }

  /** Changes one action of a run, if `change` returns something for it as it is now. */
  private change(
    scope: WorkspaceScope,
    runId: string,
    actionId: string,
    change: (
      action: StoredRunAction,
      run: StoredRun,
      session: ClientSession,
    ) => Promise<StoredRunAction | null> | StoredRunAction | null,
  ) {
    return this.db.transaction(async (session) => {
      const run = await this.repository.runs(scope).findOne({ _id: runId }, { session });
      const action = run?.actions.find(({ id }) => id === actionId);
      const next = run && action && (await change(action, run, session));
      if (run && next) {
        await this.save(
          scope,
          run,
          run.actions.map((item) => (item.id === actionId ? next : item)),
          session,
        );
      }
    });
  }

  /**
   * Records what became of an action. One that was given up as unconfirmed can still turn out to
   * be done, when its answer arrives after all; nothing else that is settled changes.
   */
  settle(scope: WorkspaceScope, runId: string, actionId: string, result: FinalResult) {
    return this.change(scope, runId, actionId, (action) =>
      isOpen(action) || (action.status === 'unconfirmed' && result.kind === 'done')
        ? settled(action, result, new Date())
        : null,
    );
  }

  /** Ends an action that ran out of attempts, however far it got. */
  exhaust(scope: WorkspaceScope, runId: string, actionId: string, reason: string) {
    return this.change(scope, runId, actionId, async (action, run, session) => {
      if (!isOpen(action)) {
        return null;
      }
      const result = await this.interrupted(scope, run, action, reason, session);
      return settled(
        action,
        result.kind === 'cancelled' ? { kind: 'failed', reason } : result,
        new Date(),
      );
    });
  }

  private pending(
    scope: WorkspaceScope,
    runId: string,
    actionId: string,
    { reason, attempts, delayMs }: { reason: string; attempts: number; delayMs?: number },
  ) {
    return this.change(scope, runId, actionId, (action) =>
      isOpen(action)
        ? {
            ...action,
            reason,
            attempts,
            ...(delayMs !== undefined && { nextAttemptAt: new Date(Date.now() + delayMs) }),
          }
        : null,
    );
  }

  /** Runs one action of one run. */
  private async act(
    definition: ActionDefinition,
    job: Job,
    { attempt, signal }: JobContext,
  ): Promise<void | { cancelled: string }> {
    const { runId, actionId } = job.payload;
    if (!job.orgId || typeof runId !== 'string' || typeof actionId !== 'string') {
      throw new GiveUp('invalid_payload');
    }
    const scope = systemScope(job.orgId, 'job');
    const run = await this.repository.runs(scope).findOne({ _id: runId });
    const state = run?.actions.find(({ id }) => id === actionId);
    if (!run || !state) {
      return { cancelled: 'run_deleted' };
    }
    if (!isOpen(state)) {
      return;
    }
    const version = await this.repository.versions(scope).findOne({ _id: run.versionId });
    const action = version?.actions.find(({ id }) => id === actionId);
    if (!version || !action || version.format !== 1) {
      await this.settle(scope, runId, actionId, { kind: 'failed', reason: 'version_unreadable' });
      return;
    }

    const last = attempt >= job.maxAttempts;
    let result: ActionResult;
    try {
      result = await definition.perform({
        scope,
        run,
        version,
        action,
        signal,
        step: (work) => this.step(scope, definition, run, action, attempt, work),
      });
    } catch (error) {
      if (last && !signal.aborted) {
        await this.exhaust(scope, runId, actionId, 'error');
      }
      throw error;
    }
    if (result.kind === 'wait') {
      const { reason, delayMs } = result;
      if (state.reason !== reason || delayMs >= 60_000) {
        await this.pending(scope, runId, actionId, { reason, attempts: attempt - 1, delayMs });
      }
      throw new Postpone(reason, delayMs);
    }
    if (result.kind === 'retry') {
      const { reason, delayMs } = result;
      if (last) {
        await this.exhaust(scope, runId, actionId, reason);
      } else {
        await this.pending(scope, runId, actionId, {
          reason,
          attempts: attempt,
          ...(delayMs !== undefined && { delayMs }),
        });
      }
      throw new RetryLater(reason, delayMs);
    }
    await this.settle(scope, runId, actionId, result);
    return result.kind === 'cancelled' ? { cancelled: result.reason } : undefined;
  }

  private step<Value>(
    scope: WorkspaceScope,
    definition: ActionDefinition,
    { _id: runId }: StoredRun,
    { id: actionId }: WorkflowAction,
    attempts: number,
    work: Parameters<Execution<WorkflowAction>['step']>[0],
  ): Promise<Step<Value>> {
    return this.db.transaction(async (session) => {
      const run = await this.repository.runs(scope).findOne({ _id: runId }, { session });
      const state = run?.actions.find(({ id }) => id === actionId);
      if (!run || !state) {
        return { kind: 'cancelled', reason: 'run_deleted' };
      }
      if (!isOpen(state)) {
        return { kind: 'cancelled', reason: state.reason ?? 'already_settled' };
      }
      const allowed = await this.allowed(scope, run, session);
      const result =
        'stopped' in allowed
          ? await this.interrupted(scope, run, state, allowed.stopped, session)
          : await work(session, allowed.subject);
      if (result.kind === 'wait' || result.kind === 'retry') {
        return result;
      }
      const now = new Date();
      const next: StoredRunAction =
        result.kind === 'proceed'
          ? { ...state, status: 'running', attempts, startedAt: state.startedAt ?? now }
          : settled({ ...state, attempts, startedAt: state.startedAt ?? now }, result, now);
      await this.save(
        scope,
        run,
        run.actions.map((item) => (item.id === actionId ? next : item)),
        session,
      );
      return result as Step<Value>;
    });
  }

  /** The subject, if the run may still act on it; otherwise why not. */
  private async allowed(
    scope: WorkspaceScope,
    run: StoredRun,
    session: ClientSession,
  ): Promise<{ subject: TriggerSubject } | { stopped: string }> {
    const subject = await this.definitions.trigger(run.trigger).lock(scope, run.subjectId, session);
    if (!subject) {
      return { stopped: 'response_deleted' };
    }
    if (subject.state === 'withdrawn') {
      return { stopped: withdrawnReason };
    }
    const ended = await this.endOf(scope, run, session);
    if (ended) {
      return { stopped: ended };
    }
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({}, { session, projection: { collectionHold: 1 } });
    // A hold on collecting real data stops what is done with it too.
    return !workspace || workspace.collectionHold
      ? { stopped: 'workspace_suspended' }
      : { subject };
  }

  /** Queues the end of what a workflow was still doing when it went off. */
  queueHalt(
    session: ClientSession,
    scope: WorkspaceScope,
    { activationId, reason }: { activationId: string; reason: string },
  ) {
    return this.jobs.enqueue(session, {
      key: `${haltJob}:${activationId}`,
      type: haltJob,
      orgId: scope.orgId,
      payload: { activationId, reason },
      maxAttempts: 10,
    });
  }

  private async halt({ orgId, payload }: Job, { signal, progress }: JobContext) {
    const { activationId, reason } = payload;
    if (!orgId || typeof activationId !== 'string' || typeof reason !== 'string') {
      throw new GiveUp('invalid_payload');
    }
    const scope = systemScope(orgId, 'job');
    let done = 0;
    while (!signal.aborted) {
      const waiting = await this.repository
        .runs(scope)
        .find({ activationId, status: 'waiting' }, { projection: { _id: 1 }, limit: haltBatch })
        .toArray();
      for (const { _id } of waiting) {
        await this.db.transaction(async (session) => {
          const run = await this.repository.runs(scope).findOne({ _id }, { session });
          if (run) {
            await this.stop(scope, run, reason, session);
          }
        });
      }
      done += waiting.length;
      progress(done);
      if (waiting.length < haltBatch) {
        return;
      }
    }
    throw new RetryLater('interrupted', 0);
  }

  /**
   * Puts right an action whose job ended without saying so: a process that stopped on its last
   * attempt, or a job that was never queued. Returns whether anything changed.
   */
  async recover(scope: WorkspaceScope, run: StoredRun) {
    let changed = false;
    for (const action of run.actions.filter(isOpen)) {
      const job = this.jobFor(run, action);
      if (!job) {
        continue;
      }
      const queued = await this.jobs.find(job.key);
      if (!queued) {
        await this.jobs.enqueue(undefined, job);
        changed = true;
      } else if (queued.status !== 'pending' && queued.status !== 'running') {
        await this.exhaust(scope, run._id, action.id, queued.lastReason ?? 'attempts_exhausted');
        changed = true;
      }
    }
    return changed;
  }

  /** The version a run keeps, for what shows it. */
  versionOf(scope: WorkspaceScope, versionId: string): Promise<WorkflowVersion | null> {
    return this.repository.versions(scope).findOne({ _id: versionId });
  }
}
