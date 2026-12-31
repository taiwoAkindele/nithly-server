import { Injectable, type OnModuleInit } from '@nestjs/common';
import { collectionHold } from '@nithly/contracts';
import { collectionReasons, WorkspacesRepository } from '../../core/workspaces.repository.js';
import { systemScope } from '../../platform/access/scopes.js';
import {
  latestBy,
  Recovery,
  type RecoveryContext,
  type RecoveryResult,
} from '../../platform/safety/recovery.js';

/** After a restore: a workspace that support has suspended or flagged since is so again. */
@Injectable()
export class CollectionRecovery implements OnModuleInit {
  constructor(
    private readonly workspaces: WorkspacesRepository,
    private readonly recovery: Recovery,
  ) {}

  onModuleInit() {
    this.recovery.register({
      name: 'suspensions',
      reconcile: (context) => this.reconcile(context),
    });
  }

  private async reconcile({ decided, now, reference }: RecoveryContext): Promise<RecoveryResult> {
    let held = 0;
    const lifted: string[] = [];
    const decisions = latestBy(decided, [
      'workspace.collection_flagged',
      'workspace.collection_review_approved',
      'workspace.collection_review_rejected',
      'workspace.collection_suspended',
      'workspace.collection_restored',
    ]);
    for (const [orgId, { details }] of decisions) {
      const status = collectionHold.safeParse(details['to']).data;
      if (!status) {
        // Lifted since. It stays as the backup has it until support looks at it.
        lifted.push(orgId);
        continue;
      }
      const reason = collectionReasons.find((name) => name === details['reason']) ?? 'other';
      const { modifiedCount } = await this.workspaces
        .organizations(systemScope(orgId, 'recovery'))
        .updateOne(
          { 'collectionHold.status': { $ne: status } },
          {
            $set: { collectionHold: { status, reason, at: now, operator: 'recovery', reference } },
            $inc: { intakeSequence: 1 },
          },
        );
      held += modifiedCount;
    }
    return { done: { workspacesHeld: held }, review: { holdsLiftedSince: lifted } };
  }
}
