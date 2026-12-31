import { Injectable, type OnModuleInit } from '@nestjs/common';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import {
  latestBy,
  Recovery,
  type RecoveryContext,
  type RecoveryResult,
} from '../../platform/safety/recovery.js';
import { AutomationRepository } from './automation.repository.js';
import { Workflows } from './workflows.service.js';

/**
 * After a restore: a workflow that was published, paused or archived since the backup is off, as
 * what the backup has on may be what someone turned off. All of them are when nobody can say.
 * Whoever may publish turns them on again after a look.
 */
@Injectable()
export class AutomationRecovery implements OnModuleInit {
  constructor(
    private readonly repository: AutomationRepository,
    private readonly workflows: Workflows,
    private readonly recovery: Recovery,
  ) {}

  onModuleInit() {
    this.recovery.register({ name: 'workflows', reconcile: (context) => this.reconcile(context) });
  }

  private async reconcile({
    complete,
    decided,
    reference,
  }: RecoveryContext): Promise<RecoveryResult> {
    const changed = latestBy(decided, [
      'workflow.published',
      'workflow.activated',
      'workflow.paused',
      'workflow.archived',
      'workflow.restored',
      'workflow.deleted',
    ]);
    const active = this.repository
      .workflows(crossTenant('recovery'))
      .find(
        { status: 'active', ...(complete && { _id: { $in: [...changed.keys()] } }) },
        { projection: { orgId: 1 } },
      );
    const stopped: string[] = [];
    for await (const { _id, orgId } of active) {
      const archive = changed.get(_id)?.action === 'workflow.archived';
      await this.workflows.stopForRecovery(systemScope(orgId, 'recovery'), _id, archive, reference);
      stopped.push(_id);
    }
    return {
      done: { workflowsTurnedOff: stopped.length },
      review: { workflowsTurnedOff: stopped },
    };
  }
}
