import { Injectable } from '@nestjs/common';
import type {
  RunActionStatus,
  RunStatus,
  WorkflowAction,
  WorkflowActionType,
  WorkflowStatus,
  WorkflowTrigger,
  WorkflowTriggerType,
} from '@nithly/contracts';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

/** What a workflow does, as it is edited and as it was published. */
export type WorkflowDefinition = { trigger: WorkflowTrigger; actions: WorkflowAction[] };

export type Workflow = {
  _id: string;
  orgId: string;
  name: string;
  /** The name for sorting and searching. */
  sortName: string;
  status: WorkflowStatus;
  /** What it listens to, from its trigger, so a list can be filtered by form. */
  triggerKey: string;
  draft: WorkflowDefinition;
  currentVersionId?: string;
  currentVersion?: number;
  /** The period it has been on since; missing while it is off. */
  activationId?: string;
  /**
   * What it alone may do while it is on, such as confirm responses to its form: unique in the
   * workspace, so two people turning two such workflows on at once can't both succeed.
   */
  exclusiveKeys?: string[];
  /** +1 by every change to its details, so two people editing at once are told. */
  revision: number;
  lockSequence: number;
  createdBy: string;
  createdAt: Date;
  updatedBy: string;
  updatedAt: Date;
  operationId: string;
};

/** A published workflow. It never changes, and a run keeps the one it started with. */
export type WorkflowVersion = WorkflowDefinition & {
  _id: string;
  orgId: string;
  workflowId: string;
  version: number;
  /** How `actions` are carried out. 1: all of them, each on its own, in no order. */
  format: 1;
  /** What an action needs as it was at publishing, by action ID. Names only, never people's data. */
  pins: Record<string, Record<string, string>>;
  publishedBy: string;
  publishedAt: Date;
};

/**
 * A period a workflow was on. Together these say whether it was on when something happened,
 * whenever that is worked out: late, twice, or after it was paused and turned on again.
 */
export type WorkflowActivation = {
  _id: string;
  orgId: string;
  workflowId: string;
  triggerKey: string;
  from: Date;
  startedBy: string;
  to?: Date;
  endedBy?: string;
  endReason?: 'workflow_paused' | 'workflow_archived';
};

export type StoredRunAction = {
  id: string;
  type: WorkflowActionType;
  status: RunActionStatus;
  /** Why it is waiting, or ended as it did: a code, never a message. */
  reason?: string;
  attempts: number;
  startedAt?: Date;
  finishedAt?: Date;
  nextAttemptAt?: Date;
};
/** One workflow acting on one thing that happened. Identifiers and codes only. */
export type StoredRun = {
  /** Made from the workflow and the subject, so there is one however often it is asked for. */
  _id: string;
  orgId: string;
  workflowId: string;
  versionId: string;
  version: number;
  activationId: string;
  trigger: WorkflowTriggerType;
  subjectId: string;
  /** Where it happened, for filters. */
  formId?: string;
  websiteId?: string;
  source: 'hosted' | 'embed' | 'api';
  occurredAt: Date;
  status: RunStatus;
  actions: StoredRunAction[];
  createdAt: Date;
  updatedAt: Date;
  finishedAt?: Date;
  purgeAt: Date;
};

/** Index names that callers map duplicate-key errors from. */
export const automationIndexes = {
  operation: 'workflow_operation',
  exclusive: 'workflow_exclusive',
  version: 'workflow_version',
  openActivation: 'workflow_activation_open',
} as const;

/** Owns `workflows`, `workflow_versions`, `workflow_activations`, `workflow_runs`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class AutomationRepository {
  constructor(private readonly database: Database) {}

  workflows(scope: Scope) {
    return tenant(this.database.collection<Workflow>('workflows'), scope);
  }
  versions(scope: Scope) {
    return tenant(this.database.collection<WorkflowVersion>('workflow_versions'), scope);
  }
  activations(scope: Scope) {
    return tenant(this.database.collection<WorkflowActivation>('workflow_activations'), scope);
  }
  runs(scope: Scope) {
    return tenant(this.database.collection<StoredRun>('workflow_runs'), scope);
  }
}
