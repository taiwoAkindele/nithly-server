import { Injectable, type OnModuleInit } from '@nestjs/common';
import {
  automationPermissions,
  campaignPermissions,
  contactPermissions,
  type Permission,
} from '@nithly/contracts';
import {
  type MemberAccess,
  type Membership,
  WorkspacesRepository,
} from '../../core/workspaces.repository.js';
import { UsersRepository } from '../../core/users.repository.js';
import { Database } from '../../database/database.js';
import { allows } from '../../platform/access/access.service.js';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import type { AuditDetails } from '../../platform/audit/audit.repository.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Events } from '../../platform/jobs/events.js';
import {
  latestBy,
  Recovery,
  type RecoveryContext,
  type RecoveryOperator,
  RecoveryRefused,
  type RecoveryResult,
  resourcesOf,
} from '../../platform/safety/recovery.js';
import { InvitationsRepository } from './invitations.repository.js';
import { memberRemoved } from './organizations.service.js';

const areas = {
  contacts: contactPermissions,
  campaigns: campaignPermissions,
  automation: automationPermissions,
} as const;

/** What was given, as `member.access_changed` records it. What it doesn't say isn't given. */
const accessIn = (details: AuditDetails): MemberAccess => {
  const listed = <Name extends Permission>(names: readonly Name[], text: unknown) => {
    const given = new Set(typeof text === 'string' ? text.split(' ') : []);
    return text === 'role default'
      ? {}
      : { access: names.filter((name) => given.has(name.slice(name.indexOf('.') + 1))) };
  };
  const contact = listed(areas.contacts, details['contacts']).access;
  const campaign = listed(areas.campaigns, details['campaigns']).access;
  const automation = listed(areas.automation, details['automation']).access;
  return {
    role: 'member',
    ...(details['role'] === 'administrator' && { administrator: true as const }),
    ...(contact && { contactAccess: contact }),
    ...(campaign && { campaignAccess: campaign }),
    ...(automation && { automationAccess: automation }),
  };
};
/** Only what someone could do both then and by the last decision about them. */
const leastOf = (one: MemberAccess, other: MemberAccess) => {
  const both = <Name extends Permission>(names: readonly Name[]) =>
    names.filter((name) => allows(one, name) && allows(other, name));
  return {
    administrator: Boolean(one.administrator && other.administrator),
    access: {
      contactAccess: both(areas.contacts),
      campaignAccess: both(areas.campaigns),
      automationAccess: both(areas.automation),
    },
  };
};

/**
 * After a restore: people removed since are removed again, and nobody gets back access that was
 * taken from them. Invitations sent before are void. Without a complete ledger, nobody but the
 * owners is a member until an owner invites them again, and an owner can't sign in until support
 * has checked who they are.
 */
@Injectable()
export class TeamRecovery implements OnModuleInit {
  constructor(
    private readonly workspaces: WorkspacesRepository,
    private readonly users: UsersRepository,
    private readonly invitations: InvitationsRepository,
    private readonly events: Events,
    private readonly audit: AuditService,
    private readonly db: Database,
    private readonly recovery: Recovery,
  ) {}

  onModuleInit() {
    this.recovery.register({ name: 'teams', reconcile: (context) => this.reconcile(context) });
  }

  private async remove({ _id, orgId, userId }: Membership, reference: string) {
    const scope = systemScope(orgId, 'recovery');
    await this.db.transaction(async (session) => {
      const { deletedCount } = await this.workspaces
        .memberships(scope)
        .deleteOne({ _id, role: 'member' }, { session });
      if (deletedCount === 1) {
        await this.events.publish(session, scope, {
          type: memberRemoved,
          subjectId: _id,
          payload: { userId },
        });
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: 'recovery',
          action: 'member.removed',
          resource: { type: 'membership', id: _id },
          requestId: reference,
        });
      }
    });
  }

  /** Holds every owner's account, but not again one that was checked in this same recovery. */
  private async holdOwners({ reference, now, begunAt }: RecoveryContext) {
    const owners = await this.workspaces
      .memberships(crossTenant('recovery'))
      .distinct('userId', { role: 'owner' });
    await this.users.users.updateMany(
      { _id: { $in: owners }, 'accessHold.at': { $not: { $gte: begunAt } } },
      { $set: { accessHold: { at: now, reference } } },
    );
    return this.ownersToVerify();
  }

  /** The accounts still waiting for support, by identifier. */
  async ownersToVerify() {
    const held = await this.users.users
      .find(
        { 'accessHold.at': { $exists: true }, 'accessHold.verifiedAt': { $exists: false } },
        { projection: { _id: 1 } },
      )
      .toArray();
    return held.map(({ _id }) => _id);
  }

  /** Support has checked who an owner is, in a way that doesn't rest on their mailbox alone. */
  async verifyOwner(operator: RecoveryOperator, userId: string, now = new Date()) {
    const { matchedCount } = await this.users.users.updateOne(
      {
        _id: userId,
        'accessHold.at': { $exists: true },
        'accessHold.verifiedAt': { $exists: false },
      },
      { $set: { 'accessHold.verifiedAt': now } },
    );
    if (matchedCount === 0) {
      throw new RecoveryRefused('No account with this identifier is waiting to be checked.');
    }
    await this.recovery.record('verify-owner', operator, userId, now);
  }

  private async reconcile(context: RecoveryContext): Promise<RecoveryResult> {
    const { complete, decided, reference } = context;
    const across = crossTenant('recovery');
    const invitations = await this.invitations.invitations(across).deleteMany({});
    await this.invitations
      .invitationHistory(across)
      .updateMany({ state: 'pending' }, { $set: { state: 'cancelled' } });
    const memberships = this.workspaces.memberships(across);
    let removed = 0;
    for await (const membership of memberships.find({
      role: 'member',
      ...(complete && { _id: { $in: resourcesOf(decided, 'member.removed') } }),
    })) {
      await this.remove(membership, reference);
      removed += 1;
    }
    let reduced = 0;
    for (const [_id, { details }] of latestBy(decided, ['member.access_changed'])) {
      const membership = await memberships.findOne({ _id, role: 'member' });
      if (membership) {
        const { administrator, access } = leastOf(membership, accessIn(details));
        await memberships.updateOne(
          { _id },
          {
            $set: { ...access, ...(administrator && { administrator: true as const }) },
            ...(!administrator && { $unset: { administrator: true as const } }),
            $inc: { accessRevision: 1 },
          },
        );
        reduced += 1;
      }
    }
    const ownersToVerify = complete ? await this.ownersToVerify() : await this.holdOwners(context);
    return {
      done: {
        invitationsCancelled: invitations.deletedCount,
        membersRemoved: removed,
        accessReduced: reduced,
      },
      review: { ownersToVerify },
    };
  }
}
