import type {
  Permission,
  WorkflowAction,
  WorkflowActionType,
  WorkflowTrigger,
  WorkflowTriggerType,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import type { JobPolicy } from '../../platform/jobs/job-runner.js';
import type { StoredRun, WorkflowVersion } from './automation.repository.js';

/**
 * What a new trigger or action has to say about itself. The engine knows only these types: how
 * responses are stored, contacts are tagged and emails are sent stays with the modules that own
 * them.
 */

/** The thing a workflow acts on, as it is at this moment. */
export type TriggerSubject = {
  id: string;
  /** Which workflows listen to it (`WorkflowActivation.triggerKey`). */
  key: string;
  /** `withdrawn`: it no longer counts, though it may again. */
  state: 'live' | 'withdrawn';
  occurredAt: Date;
  facts: Pick<StoredRun, 'formId' | 'websiteId' | 'source'>;
  /** The person asked for an email confirming it. */
  confirmationRequested: boolean;
  /** Who it came from, for actions that write to them. Never stored on a run. */
  email?: string;
};

export type Issue = { code: string; blocking: boolean };

export type TriggerDefinition<Settings extends WorkflowTrigger = WorkflowTrigger> = {
  type: Settings['type'];
  key(settings: Settings): string;
  /**
   * Writes what the trigger listens to, so two workflows turned on for it at once run one after
   * the other. False if it is gone.
   */
  lockSource(scope: WorkspaceScope, settings: Settings, session: ClientSession): Promise<boolean>;
  issues(scope: WorkspaceScope, settings: Settings, session?: ClientSession): Promise<Issue[]>;
  /** The subject, written so that a change to it at the same moment conflicts. Null: it's gone. */
  lock(
    scope: WorkspaceScope,
    subjectId: string,
    session: ClientSession,
  ): Promise<TriggerSubject | null>;
};

export type ActionResult =
  | { kind: 'done'; reason?: string }
  /** It doesn't apply, and won't later. */
  | { kind: 'skipped'; reason: string }
  | { kind: 'cancelled'; reason: string }
  | { kind: 'failed'; reason: string }
  /** It may have been done; doing it again could repeat it. */
  | { kind: 'unconfirmed'; reason: string }
  /** Something else has to happen first. Doesn't use up an attempt. */
  | { kind: 'wait'; reason: string; delayMs: number }
  /** It failed, and may work later. */
  | { kind: 'retry'; reason: string; delayMs?: number };

/** `proceed`: the step is saved, and the action goes on outside the transaction with `value`. */
export type Step<Value> = ActionResult | { kind: 'proceed'; value: Value };

export type Execution<Action extends WorkflowAction> = {
  scope: WorkspaceScope;
  run: StoredRun;
  version: WorkflowVersion;
  action: Action;
  signal: AbortSignal;
  /**
   * One step, in a transaction: the subject is locked and everything that allows the action is
   * checked again first, and a final result is saved with it. When the action isn't allowed any
   * more the step isn't run, and the result says why.
   */
  step<Value>(
    work: (session: ClientSession, subject: TriggerSubject) => Promise<Step<Value>>,
  ): Promise<Step<Value>>;
};

export type ActionDefinition<Action extends WorkflowAction = WorkflowAction> = {
  type: Action['type'];
  /** Its job type: each has its own, so one kind of work can't crowd out the others. */
  job: string;
  maxAttempts: number;
  policy?: JobPolicy;
  /** What publishing it needs besides `automation.publish`. */
  permission?: Permission;
  /** Only one workflow that is on may do this for one source. */
  exclusive?: boolean;
  issues(
    scope: WorkspaceScope,
    action: Action,
    trigger: WorkflowTrigger,
    session?: ClientSession,
  ): Promise<Issue[]>;
  /** What is in the way of one workflow in particular, besides what it is made of. */
  stops?(scope: WorkspaceScope, workflowId: string, trigger: WorkflowTrigger): Promise<Issue[]>;
  /** What the version keeps for it, so a later change elsewhere can't change what it does. */
  pin?(
    scope: WorkspaceScope,
    action: Action,
    trigger: WorkflowTrigger,
    session: ClientSession,
  ): Promise<Record<string, string>>;
  perform(execution: Execution<Action>): Promise<ActionResult>;
  /**
   * It is being stopped after it began. Says what became of it; without this it is cancelled,
   * which is right for anything that finishes in one step.
   */
  interrupt?(
    scope: WorkspaceScope,
    run: Pick<StoredRun, '_id'>,
    actionId: string,
    reason: string,
    session: ClientSession,
  ): Promise<ActionResult>;
};

/** The triggers and actions this server knows. Each registers as its module starts. */
export class Definitions {
  private readonly triggers = new Map<WorkflowTriggerType, TriggerDefinition>();
  private readonly actions = new Map<WorkflowActionType, ActionDefinition>();

  addTrigger<Settings extends WorkflowTrigger>(definition: TriggerDefinition<Settings>) {
    this.triggers.set(definition.type, definition as unknown as TriggerDefinition);
  }

  addAction<Action extends WorkflowAction>(definition: ActionDefinition<Action>) {
    this.actions.set(definition.type, definition as unknown as ActionDefinition);
  }

  trigger(type: WorkflowTriggerType) {
    const definition = this.triggers.get(type);
    if (!definition) {
      throw new Error('This server has no such trigger.');
    }
    return definition;
  }

  /** An action of a type this server doesn't know (from a newer one) is left waiting. */
  action(type: WorkflowActionType) {
    return this.actions.get(type);
  }

  /** Action types by the permission that publishing them also needs. */
  permissionFor(action: WorkflowAction) {
    return this.actions.get(action.type)?.permission;
  }

  allActions() {
    return [...this.actions.values()];
  }
}
