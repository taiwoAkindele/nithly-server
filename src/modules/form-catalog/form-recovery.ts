import { Injectable, type OnModuleInit } from '@nestjs/common';
import { crossTenant } from '../../platform/access/scopes.js';
import {
  latestBy,
  Recovery,
  type RecoveryContext,
  type RecoveryResult,
} from '../../platform/safety/recovery.js';
import { FormsRepository } from './forms.repository.js';

/** After a restore: a form closed or archived since doesn't take responses again. */
@Injectable()
export class FormRecovery implements OnModuleInit {
  constructor(
    private readonly forms: FormsRepository,
    private readonly recovery: Recovery,
  ) {}

  onModuleInit() {
    this.recovery.register({ name: 'forms', reconcile: (context) => this.reconcile(context) });
  }

  private async reconcile({ decided, now }: RecoveryContext): Promise<RecoveryResult> {
    const ended = [
      ...latestBy(decided, ['form.closed', 'form.reopened', 'form.archived', 'form.restored']),
    ].filter(([, { action }]) => action !== 'form.reopened');
    const websites = [...latestBy(decided, ['website.archived', 'website.restored'])]
      .filter(([, { action }]) => action === 'website.archived')
      .map(([websiteId]) => websiteId);
    // Closed is enough: it takes nothing in, and an owner can still open or archive it.
    const { modifiedCount } = await this.forms.forms(crossTenant('recovery')).updateMany(
      {
        status: 'live',
        $or: [{ _id: { $in: ended.map(([id]) => id) } }, { websiteId: { $in: websites } }],
      },
      { $set: { status: 'closed', updatedAt: now }, $inc: { revision: 1 } },
    );
    return { done: { formsClosed: modifiedCount } };
  }
}
