import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AutomationPermission,
  automationPermissions,
  campaignPermissions,
  contactPermissions,
  createOrganization,
  currencyDigits,
  defaultReportingTimeZone,
  inviteMember,
  joinInvitedOrganization,
  renameOrganization,
  saveReportingSettings,
  type InvitationPageQuery,
  type MemberPageQuery,
  type Organization,
  type ReportingSettings,
  setMemberAccess,
  type CampaignPermission,
  type ContactPermission,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { ApiException, requestId } from '../../common/http.js';
import { limitPasswordSignIn, rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { UsersRepository } from '../../core/users.repository.js';
import {
  type MemberAccess,
  type Organization as StoredOrganization,
  roleOf,
  WorkspacesRepository,
} from '../../core/workspaces.repository.js';
import { Database, duplicateKey } from '../../database/database.js';
import {
  AccessService,
  allows,
  missingWorkspace,
  permissionsFor,
} from '../../platform/access/access.service.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { Events } from '../../platform/jobs/events.js';
import { token, tokenHash } from '../../platform/crypto/tokens.js';
import { AuthService } from '../auth/auth.service.js';
import { hashPassword, matchesPassword, passwordIdentity } from '../auth/password-credentials.js';
import { PasswordMail } from '../auth/password-mail.js';
import { SessionsRepository } from '../auth/sessions.repository.js';
import {
  type Invitation,
  type InvitedAccess,
  InvitationsRepository,
} from './invitations.repository.js';
import { readInvitations, readMembers } from './team-directory.js';
import { workspacePolicy } from '../../core/workspace-policy.js';

/** A workspace as the caller sees it, including what they may do there. */
const workspaceView = (id: string, name: string, membership: MemberAccess): Organization => ({
  id,
  name,
  role: roleOf(membership),
  permissions: permissionsFor(membership),
});

/** Published when someone leaves a workspace; the payload names them, by user ID. */
export const memberRemoved = 'member.removed';

/** Anything done to contacts needs to see them, so any access includes `contacts.read`. */
const contactAccessOf = (access: readonly ContactPermission[]) =>
  contactPermissions.filter(
    (name) => access.includes(name) || (name === 'contacts.read' && access.length > 0),
  );

/** Changing something needs to see it: a budget needs its campaign, and spending its budget. */
const campaignAccessOf = (access: readonly CampaignPermission[]) => {
  const managesMoney = access.includes('campaigns.budget.manage');
  return campaignPermissions.filter(
    (name) =>
      access.includes(name) ||
      (name === 'campaigns.read' && access.length > 0) ||
      (name === 'campaigns.budget.read' && managesMoney),
  );
};

/** Changing or publishing a workflow needs to see it. */
const automationAccessOf = (access: readonly AutomationPermission[]) =>
  automationPermissions.filter(
    (name) => access.includes(name) || (name === 'automation.read' && access.length > 0),
  );

/** A role and someone's own access, as they are stored. */
const storedAccess = (input: {
  role?: 'administrator' | 'member' | undefined;
  contactAccess?: readonly ContactPermission[] | null | undefined;
  campaignAccess?: readonly CampaignPermission[] | null | undefined;
  automationAccess?: readonly AutomationPermission[] | null | undefined;
}): InvitedAccess => ({
  ...(input.role === 'administrator' && { administrator: true as const }),
  ...(input.contactAccess && { contactAccess: contactAccessOf(input.contactAccess) }),
  ...(input.campaignAccess && { campaignAccess: campaignAccessOf(input.campaignAccess) }),
  ...(input.automationAccess && {
    automationAccess: automationAccessOf(input.automationAccess),
  }),
});

/** What to remove for access that is back to the role's. */
const clearedAccess = (access: InvitedAccess) => ({
  ...(!access.administrator && { administrator: true as const }),
  ...(!access.contactAccess && { contactAccess: true as const }),
  ...(!access.campaignAccess && { campaignAccess: true as const }),
  ...(!access.automationAccess && { automationAccess: true as const }),
});

const settingsView = (
  stored: Pick<StoredOrganization, 'reportingTimeZone' | 'currency'>,
): ReportingSettings => ({
  reportingTimeZone: stored.reportingTimeZone ?? defaultReportingTimeZone,
  currency: stored.currency?.code ?? null,
});

const accessRefused = (message: string) => new ApiException(403, 'forbidden', message);
const missingInvitation = () =>
  new ApiException(404, 'not_found', 'This invitation has expired or is no longer available.');
const historyRetention = 90 * 24 * 60 * 60_000;
const existingPasswordRequired = () =>
  new ApiException(
    409,
    'conflict',
    'This email already has an account. Reopen the invitation to continue with your current password.',
  );

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly rateLimitsRepository: RateLimitsRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly usersRepository: UsersRepository,
    private readonly invitationsRepository: InvitationsRepository,
    private readonly sessionsRepository: SessionsRepository,
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
    private readonly mail: PasswordMail,
    private readonly auth: AuthService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
    private readonly events: Events,
  ) {}

  async list(userId: string): Promise<Organization[]> {
    const own = crossTenant('own_memberships');
    const memberships = await this.workspacesRepository.memberships(own).find({ userId }).toArray();
    const byWorkspace = new Map(memberships.map((membership) => [membership.orgId, membership]));
    const organizations = await this.workspacesRepository
      .organizations(own)
      .find({ _id: { $in: [...byWorkspace.keys()] } })
      .sort({ name: 1, _id: 1 })
      .toArray();
    return organizations.flatMap(({ _id, name }) => {
      const membership = byWorkspace.get(_id);
      return membership ? [workspaceView(_id, name, membership)] : [];
    });
  }

  async create(
    userId: string,
    input: z.infer<typeof createOrganization>,
    context: string,
  ): Promise<Organization> {
    const orgId = randomUUID();
    const scope = systemScope(orgId, 'workspace_creation');
    const key = { createdBy: userId, operationId: input.operationId };
    try {
      await this.db.transaction(async (session) => {
        await this.workspacesRepository.organizations(scope).insertOne(
          {
            _id: orgId,
            name: input.name,
            createdAt: new Date(),
            seatLimit: this.config.limits.seats,
            ...key,
          },
          { session },
        );
        await this.workspacesRepository
          .memberships(scope)
          .insertOne(
            { _id: randomUUID(), orgId, userId, role: 'owner', joinedAt: new Date() },
            { session },
          );
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'workspace.created',
          resource: { type: 'workspace', id: orgId },
          requestId: context,
        });
      });
      return workspaceView(orgId, input.name, { role: 'owner' });
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
      // The caller's own earlier request, found by its creator and operation key.
      const previous = await this.workspacesRepository
        .organizations(crossTenant('own_memberships'))
        .findOne(key);
      if (!previous || previous.name !== input.name) {
        throw new ApiException(
          409,
          'conflict',
          'This registration request already has different information.',
        );
      }
      // A replay answers only to someone still in the workspace, with their current role.
      const scope = await this.access.require(previous._id, userId, 'workspace.read');
      return workspaceView(previous._id, previous.name, scope.membership);
    }
  }

  async get(orgId: string, userId: string): Promise<Organization> {
    const scope = await this.access.require(orgId, userId, 'workspace.read');
    const organization = await this.workspacesRepository
      .organizations(scope)
      .findOne({ _id: orgId });
    if (!organization) {
      throw missingWorkspace();
    }
    return workspaceView(orgId, organization.name, scope.membership);
  }

  /** Changes only the name. Permission is checked and locked inside the same transaction. */
  async rename(
    orgId: string,
    userId: string,
    { name }: z.infer<typeof renameOrganization>,
    context: string,
  ): Promise<Organization> {
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'workspace.update', {
        session,
        lock: true,
      });
      const previous = await this.workspacesRepository
        .organizations(scope)
        .findOneAndUpdate(
          { _id: orgId },
          { $set: { name } },
          { session, returnDocument: 'before' },
        );
      if (!previous) {
        throw missingWorkspace();
      }
      if (previous.name !== name) {
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'workspace.renamed',
          resource: { type: 'workspace', id: orgId },
          details: { previousName: previous.name, name },
          requestId: context,
        });
      }
      return workspaceView(orgId, name, scope.membership);
    });
  }

  /** The time zone reports count days in and the currency money is recorded in, for everyone. */
  async reportingSettings(orgId: string, userId: string): Promise<ReportingSettings> {
    const scope = await this.access.require(orgId, userId, 'workspace.read');
    const organization = await this.workspacesRepository
      .organizations(scope)
      .findOne({ _id: orgId }, { projection: { reportingTimeZone: 1, currency: 1 } });
    if (!organization) {
      throw missingWorkspace();
    }
    return settingsView(organization);
  }

  async saveReportingSettings(
    orgId: string,
    userId: string,
    { reportingTimeZone, currency: code }: z.infer<typeof saveReportingSettings>,
    context: string,
  ): Promise<ReportingSettings> {
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'workspace.update', {
        session,
        lock: true,
      });
      const previous = await this.workspacesRepository.organizations(scope).findOneAndUpdate(
        { _id: orgId },
        { $set: { reportingTimeZone } },
        {
          session,
          returnDocument: 'before',
          projection: { reportingTimeZone: 1, currency: 1 },
        },
      );
      if (!previous) {
        throw missingWorkspace();
      }
      const before = settingsView(previous);
      const previousTimeZone = before.reportingTimeZone;
      if (previousTimeZone !== reportingTimeZone) {
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'workspace.time_zone_changed',
          resource: { type: 'workspace', id: orgId },
          details: { previousTimeZone, timeZone: reportingTimeZone },
          requestId: context,
        });
      }
      if (code && code !== before.currency) {
        await this.workspacesRepository
          .organizations(scope)
          .updateOne(
            { _id: orgId },
            { $set: { currency: { code, digits: currencyDigits(code) } } },
            { session },
          );
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'workspace.currency_changed',
          resource: { type: 'workspace', id: orgId },
          details: { previousCurrency: before.currency, currency: code },
          requestId: context,
        });
      }
      return { reportingTimeZone, currency: code ?? before.currency };
    });
  }

  async members(orgId: string, userId: string) {
    const scope = await this.access.require(orgId, userId, 'members.read');
    const memberships = await this.workspacesRepository
      .memberships(scope)
      .find({ orgId })
      .sort({ role: -1, _id: 1 })
      .toArray();
    const users = await this.usersRepository.users
      .find({ _id: { $in: memberships.map((item) => item.userId) } })
      .toArray();
    const addresses = new Map(users.map((user) => [user._id, user.email]));
    return memberships.flatMap((item) => {
      const address = addresses.get(item.userId);
      return address ? [{ id: item._id, email: address, role: roleOf(item) }] : [];
    });
  }

  async invitations(orgId: string, userId: string) {
    const scope = await this.access.require(orgId, userId, 'invitations.read');
    const rows = await this.invitationsRepository
      .invitations(scope)
      .find({ orgId, expiresAt: { $gt: new Date() } })
      .sort({ email: 1 })
      .toArray();
    return rows.map((row) => ({
      id: row._id,
      email: row.email,
      expiresAt: row.expiresAt.toISOString(),
    }));
  }

  async membersPage(orgId: string, userId: string, query: MemberPageQuery) {
    const scope = await this.access.require(orgId, userId, 'members.read');
    return readMembers(this.workspacesRepository, scope, query);
  }

  async invitationsPage(orgId: string, userId: string, query: InvitationPageQuery) {
    const scope = await this.access.require(orgId, userId, 'invitations.read');
    return readInvitations(
      { invitations: this.invitationsRepository, users: this.usersRepository },
      scope,
      query,
    );
  }

  private async lockSeats(scope: WorkspaceScope, session: ClientSession) {
    const organization = await this.workspacesRepository
      .organizations(scope)
      .findOneAndUpdate(
        { _id: scope.orgId },
        { $inc: { seatRevision: 1 } },
        { session, returnDocument: 'after' },
      );
    if (!organization) {
      throw missingWorkspace();
    }
    return organization;
  }

  private async seatUsage(scope: WorkspaceScope, limit: number, session: ClientSession) {
    const occupied = await this.workspacesRepository
      .memberships(scope)
      .countDocuments({}, { session });
    const reserved = await this.invitationsRepository
      .invitations(scope)
      .countDocuments({ expiresAt: { $gt: new Date() } }, { session });
    return { limit, occupied, reserved, available: Math.max(0, limit - occupied - reserved) };
  }

  async seats(orgId: string, userId: string) {
    const scope = await this.access.require(orgId, userId, 'workspace.read');
    return this.db.transaction(async (session) => {
      const organization = await this.workspacesRepository
        .organizations(scope)
        .findOne({ _id: orgId }, { session });
      if (!organization) {
        throw missingWorkspace();
      }
      return this.seatUsage(scope, workspacePolicy(this.config, organization).seatLimit, session);
    });
  }

  async invite(
    orgId: string,
    userId: string,
    target: z.infer<typeof inviteMember> | { id: string },
    context: string,
  ) {
    // None given (an older dashboard, or sending again): an open invitation keeps its access.
    const asked =
      'email' in target &&
      (target.role !== undefined ||
        target.contactAccess !== undefined ||
        target.campaignAccess !== undefined ||
        target.automationAccess !== undefined)
        ? target
        : undefined;
    // Checked before mail configuration so a member is refused for the right reason, and again
    // with a lock inside the transaction so a concurrent role change cannot slip in between.
    await this.access.require(orgId, userId, 'members.invite');
    this.mail.requireConfigured();
    const proof = token();
    const responseTokenHash = tokenHash(proof);
    const deliveryAttemptId = randomUUID();
    const { invite, organization, scope } = await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'members.invite', {
        session,
        lock: true,
      });
      const invitations = this.invitationsRepository.invitations(scope);
      const history = this.invitationsRepository.invitationHistory(scope);
      const organization = await this.lockSeats(scope, session);
      const now = new Date();
      const previous = await invitations.findOne(
        'id' in target ? { orgId, _id: target.id } : { orgId, email: target.email },
        { session },
      );
      const email = previous?.email ?? ('email' in target ? target.email : undefined);
      if (!email || ('id' in target && (!previous || previous.expiresAt <= now))) {
        throw missingInvitation();
      }
      const users = await this.usersRepository.users
        .find({ email }, { session })
        .project<{ _id: string }>({ _id: 1 })
        .toArray();
      const member = await this.workspacesRepository
        .memberships(scope)
        .findOne({ orgId, userId: { $in: users.map((user) => user._id) } }, { session });
      if (member) {
        throw new ApiException(409, 'conflict', 'This address already belongs to a member.');
      }
      const pending = previous && previous.expiresAt > now ? previous : undefined;
      // A dashboard from before an area doesn't send its access: an open invitation keeps it.
      const access =
        asked &&
        storedAccess({
          ...asked,
          campaignAccess:
            asked.campaignAccess === undefined ? pending?.campaignAccess : asked.campaignAccess,
          automationAccess:
            asked.automationAccess === undefined
              ? pending?.automationAccess
              : asked.automationAccess,
        });
      if (access) {
        this.requireGrant(scope, access, previous);
      }
      const invite = pending ?? {
        _id: randomUUID(),
        orgId,
        email,
        tokenHash: tokenHash(token()),
        pendingResponseTokenHash: responseTokenHash,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60_000),
        ...access,
      };
      // Inviting an address again with other access changes what its open invitation gives.
      const grant = access && {
        $set: access,
        $unset: clearedAccess(access),
      };
      if (pending) {
        const record = await history.findOne({ _id: invite._id, orgId }, { session });
        if (
          record?.delivery === 'sending' &&
          record.deliveryStartedAt &&
          now.getTime() - record.deliveryStartedAt.getTime() < 30_000
        ) {
          throw new ApiException(
            409,
            'conflict',
            'This invitation is already being sent. Try again shortly.',
          );
        }
        await invitations.updateOne(
          { _id: invite._id, orgId },
          { ...grant, $set: { ...access, pendingResponseTokenHash: responseTokenHash } },
          { session },
        );
      } else {
        const seats = await this.seatUsage(
          scope,
          workspacePolicy(this.config, organization).seatLimit,
          session,
        );
        if (!seats.available) {
          throw new ApiException(
            409,
            'conflict',
            'No seats are available. Cancel an invitation or remove a member first.',
          );
        }
        if (previous) {
          await invitations.deleteOne({ _id: previous._id, orgId }, { session });
        }
        await invitations.insertOne(invite, { session });
      }
      await history.updateOne(
        { _id: invite._id, orgId },
        {
          $setOnInsert: {
            email,
            state: 'pending',
            expiresAt: invite.expiresAt,
            purgeAt: new Date(invite.expiresAt.getTime() + historyRetention),
            ...(!pending && { invitedBy: userId }),
          },
          ...(grant && { $unset: grant.$unset }),
          $set: { ...access, delivery: 'sending', deliveryAttemptId, deliveryStartedAt: now },
        },
        { upsert: true, session },
      );
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: pending ? 'invitation.resent' : 'invitation.sent',
        resource: { type: 'invitation', id: invite._id },
        requestId: context,
      });
      return { invite, organization, scope };
    });
    const url = new URL(`/invitations/${invite._id}`, this.config.surfaces.app).href;
    const responseLink = new URL(`/invitations/${invite._id}/respond`, this.config.surfaces.app);
    responseLink.hash = new URLSearchParams({ token: proof }).toString();
    const delivered = await this.mail
      .sendInvitation(invite.email, organization.name, responseLink.href)
      .then(
        () => true,
        () => false,
      );
    await this.db.transaction(async (session) => {
      await this.invitationsRepository.invitations(scope).updateOne(
        { _id: invite._id, orgId, pendingResponseTokenHash: responseTokenHash },
        {
          $unset: { pendingResponseTokenHash: '' },
          ...(delivered && { $set: { responseTokenHash } }),
        },
        { session },
      );
      await this.invitationsRepository.invitationHistory(scope).updateOne(
        { _id: invite._id, orgId, deliveryAttemptId },
        {
          $set: delivered ? { delivery: 'sent', sentAt: new Date() } : { delivery: 'failed' },
          $unset: { deliveryAttemptId: '', deliveryStartedAt: '' },
        },
        { session },
      );
    });
    return {
      id: invite._id,
      email: invite.email,
      expiresAt: invite.expiresAt.toISOString(),
      url,
      delivered,
    };
  }

  async cancelInvite(orgId: string, userId: string, inviteId: string, context: string) {
    await this.access.require(orgId, userId, 'invitations.manage');
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'invitations.manage', {
        session,
        lock: true,
      });
      await this.lockSeats(scope, session);
      const invitation = await this.invitationsRepository
        .invitations(scope)
        .findOneAndDelete({ orgId, _id: inviteId, expiresAt: { $gt: new Date() } }, { session });
      if (invitation) {
        await this.recordInvitationOutcome(scope, invitation, 'cancelled', session);
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'invitation.cancelled',
          resource: { type: 'invitation', id: invitation._id },
          requestId: context,
        });
      }
    });
    return { ok: true } as const;
  }

  async removeMember(orgId: string, userId: string, membershipId: string, context: string) {
    await this.access.require(orgId, userId, 'members.remove');
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'members.remove', {
        session,
        lock: true,
      });
      const memberships = this.workspacesRepository.memberships(scope);
      await this.lockSeats(scope, session);
      const target = await memberships.findOne({ orgId, _id: membershipId }, { session });
      // A data rule, not a role check: owners leave only through ownership transfer.
      if (target?.role === 'owner') {
        throw new ApiException(409, 'conflict', 'The organization owner cannot be removed.');
      }
      if (target?.administrator && !allows(scope.membership, 'members.roles')) {
        throw accessRefused('Only an owner can remove an administrator.');
      }
      const removed = await memberships.deleteOne(
        { orgId, _id: membershipId, role: 'member' },
        { session },
      );
      if (target && removed.deletedCount === 1) {
        await this.events.publish(session, scope, {
          type: memberRemoved,
          subjectId: membershipId,
          payload: { userId: target.userId },
        });
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'member.removed',
          resource: { type: 'membership', id: membershipId },
          requestId: context,
        });
      }
    });
    return { ok: true } as const;
  }

  /**
   * Nobody gives what they don't have: access to each area is limited to the grantor's own, and only someone who may change roles can create, or change the terms of, an
   * administrator.
   */
  private requireGrant(
    scope: WorkspaceScope,
    next: InvitedAccess,
    previous?: InvitedAccess | null,
  ) {
    const { membership } = scope;
    if ((next.administrator || previous?.administrator) && !allows(membership, 'members.roles')) {
      throw accessRefused('Only an owner can choose administrators or change what they can do.');
    }
    const areas = [
      ['contact', next.contactAccess, previous?.contactAccess],
      ['campaign', next.campaignAccess, previous?.campaignAccess],
      ['automation', next.automationAccess, previous?.automationAccess],
    ] as const;
    for (const [area, access, before] of areas) {
      if (JSON.stringify(access ?? null) === JSON.stringify(before ?? null)) {
        continue;
      }
      if (!allows(membership, 'members.access')) {
        throw accessRefused('You don’t have permission to change what members can do.');
      }
      if (access?.some((name) => !allows(membership, name))) {
        throw accessRefused(`You can only give ${area} access that you have yourself.`);
      }
    }
  }

  /** Changes someone's role, or their access to an area. It applies to their next request. */
  async setMemberAccess(
    orgId: string,
    userId: string,
    membershipId: string,
    input: z.infer<typeof setMemberAccess>,
    context: string,
  ) {
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'members.access', {
        session,
        lock: true,
      });
      const memberships = this.workspacesRepository.memberships(scope);
      const target = await memberships.findOne({ _id: membershipId }, { session });
      if (!target) {
        throw new ApiException(404, 'not_found', 'This member is no longer in the workspace.');
      }
      // Data rules, not role checks: ownership has its own process, and nobody edits themselves.
      if (target.role === 'owner') {
        throw new ApiException(409, 'conflict', 'An owner always has full access.');
      }
      if (target.userId === userId) {
        throw new ApiException(409, 'conflict', 'You can’t change your own access.');
      }
      const next = storedAccess({
        ...input,
        campaignAccess:
          input.campaignAccess === undefined ? target.campaignAccess : input.campaignAccess,
        automationAccess:
          input.automationAccess === undefined ? target.automationAccess : input.automationAccess,
      });
      this.requireGrant(scope, next, target);
      const listed = (names: readonly string[] | undefined) =>
        names
          ? names.map((name) => name.slice(name.indexOf('.') + 1)).join(' ') || 'none'
          : 'role default';
      const describe = (access: InvitedAccess) => ({
        role: access.administrator ? 'administrator' : 'member',
        contacts: listed(access.contactAccess),
        campaigns: listed(access.campaignAccess),
        automation: listed(access.automationAccess),
      });
      const before = describe(target);
      const after = describe(next);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        // Raises accessRevision, so a write this person has in progress conflicts and re-checks.
        await memberships.updateOne(
          { _id: membershipId },
          {
            $inc: { accessRevision: 1 },
            $set: next,
            $unset: clearedAccess(next),
          },
          { session },
        );
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'member.access_changed',
          resource: { type: 'membership', id: membershipId },
          details: {
            previousRole: before.role,
            role: after.role,
            previousContacts: before.contacts,
            contacts: after.contacts,
            previousCampaigns: before.campaigns,
            campaigns: after.campaigns,
            previousAutomation: before.automation,
            automation: after.automation,
          },
          requestId: context,
        });
      }
      return {
        id: membershipId,
        role: next.administrator ? ('administrator' as const) : ('member' as const),
        contactAccess: next.contactAccess ?? null,
        campaignAccess: next.campaignAccess ?? null,
        automationAccess: next.automationAccess ?? null,
      };
    });
  }

  async preview(inviteId: string, email: string) {
    const invitation = await this.invitationsRepository
      .invitations(crossTenant('invitation_link'))
      .findOne({ _id: inviteId, email, expiresAt: { $gt: new Date() } });
    const organization =
      invitation &&
      (await this.workspacesRepository
        .organizations(systemScope(invitation.orgId, 'invitation'))
        .findOne({ _id: invitation.orgId }));
    if (!invitation || !organization) {
      throw missingInvitation();
    }
    return { organizationName: organization.name, expiresAt: invitation.expiresAt.toISOString() };
  }

  private findInvitationResponse(inviteId: string, proof: string) {
    const hash = tokenHash(proof);
    return this.invitationsRepository.invitations(crossTenant('invitation_link')).findOne({
      _id: inviteId,
      $or: [{ responseTokenHash: hash }, { pendingResponseTokenHash: hash }],
      expiresAt: { $gt: new Date() },
    });
  }

  async previewResponse(inviteId: string, proof: string, ip?: string) {
    await rateLimit(
      this.rateLimitsRepository,
      'invitation-response:preview:ip',
      ip ?? 'unknown',
      60,
      60_000,
    );
    const invite = await this.findInvitationResponse(inviteId, proof);
    if (!invite) {
      throw missingInvitation();
    }
    const organization = await this.workspacesRepository
      .organizations(systemScope(invite.orgId, 'invitation'))
      .findOne({ _id: invite.orgId });
    if (!organization) {
      throw missingInvitation();
    }
    const account = await this.usersRepository.users.findOne(passwordIdentity(invite.email), {
      projection: { _id: 1 },
    });
    return {
      organizationName: organization.name,
      expiresAt: invite.expiresAt.toISOString(),
      passwordMode: account ? 'existing' : 'new',
    } as const;
  }

  private async recordInvitationOutcome(
    scope: WorkspaceScope,
    invite: Invitation,
    state: 'accepted' | 'rejected' | 'cancelled',
    session: ClientSession,
  ) {
    await this.invitationsRepository.invitationHistory(scope).updateOne(
      { _id: invite._id, orgId: invite.orgId },
      {
        $setOnInsert: { email: invite.email, expiresAt: invite.expiresAt },
        $set: { state, purgeAt: new Date(Date.now() + historyRetention) },
      },
      { upsert: true, session },
    );
  }

  private async consumeInvitation(
    invite: Invitation,
    session: ClientSession,
    state: 'accepted' | 'rejected',
    proof?: string,
  ) {
    const scope = systemScope(invite.orgId, 'invitation');
    const organization = await this.lockSeats(scope, session);
    const responseHash = proof && tokenHash(proof);
    const consumed = await this.invitationsRepository.invitations(scope).deleteOne(
      {
        _id: invite._id,
        orgId: invite.orgId,
        email: invite.email,
        tokenHash: invite.tokenHash,
        ...(responseHash && {
          $or: [{ responseTokenHash: responseHash }, { pendingResponseTokenHash: responseHash }],
        }),
        expiresAt: { $gt: new Date() },
      },
      { session },
    );
    if (!consumed.deletedCount) {
      throw missingInvitation();
    }
    await this.recordInvitationOutcome(scope, invite, state, session);
    return { organization, scope };
  }

  async rejectResponse(inviteId: string, proof: string, ip?: string) {
    await rateLimit(
      this.rateLimitsRepository,
      'invitation-response:reject:ip',
      ip ?? 'unknown',
      30,
      60_000,
    );
    const invite = await this.findInvitationResponse(inviteId, proof);
    if (!invite) {
      throw missingInvitation();
    }
    await this.db.transaction((session) =>
      this.consumeInvitation(invite, session, 'rejected', proof),
    );
    return { ok: true } as const;
  }

  private async joinOrganization(
    scope: WorkspaceScope,
    invite: Invitation,
    userId: string,
    session: ClientSession,
    context: string,
  ) {
    const { orgId } = scope;
    const result = await this.workspacesRepository.memberships(scope).findOneAndUpdate(
      { orgId, userId },
      {
        $setOnInsert: {
          _id: randomUUID(),
          role: 'member',
          ...(invite.administrator && { administrator: true as const }),
          ...(invite.contactAccess && { contactAccess: invite.contactAccess }),
          ...(invite.campaignAccess && { campaignAccess: invite.campaignAccess }),
          ...(invite.automationAccess && { automationAccess: invite.automationAccess }),
          joinedAt: new Date(),
        },
      },
      { upsert: true, returnDocument: 'after', session, includeResultMetadata: true },
    );
    const membership = result.value;
    if (!membership) {
      throw new Error('Membership persistence failed.');
    }
    // Only a membership this call created is a join; an existing one is a repeat.
    if (!result.lastErrorObject?.updatedExisting) {
      await this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: userId,
        action: 'member.joined',
        resource: { type: 'membership', id: membership._id },
        requestId: context,
      });
    }
    return membership;
  }

  async acceptResponse(
    request: Request,
    response: Response,
    inviteId: string,
    input: z.infer<typeof joinInvitedOrganization>,
  ): Promise<Organization> {
    await rateLimit(
      this.rateLimitsRepository,
      'invitation-response:accept:ip',
      request.ip ?? 'unknown',
      40,
      5 * 60_000,
    );
    const invite = await this.findInvitationResponse(inviteId, input.token);
    if (!invite) {
      throw missingInvitation();
    }
    const identity = passwordIdentity(invite.email);
    const account = await this.usersRepository.users.findOne(identity);
    if (input.mode === 'existing') {
      await limitPasswordSignIn(this.rateLimitsRepository, request.ip, invite.email);
      if (!(await matchesPassword(input.password, account?.password))) {
        throw new ApiException(401, 'unauthenticated', 'The password is incorrect.');
      }
    } else if (account) {
      throw existingPasswordRequired();
    }
    const userId = account?._id ?? randomUUID();
    const password = account?.password ?? (await hashPassword(input.password));
    try {
      const accepted = await this.auth.createSessionFor(request, response, async (session) => {
        const { organization, scope } = await this.consumeInvitation(
          invite,
          session,
          'accepted',
          input.token,
        );
        if (account) {
          const current = await this.usersRepository.users.findOne(
            { _id: userId, ...identity, 'password.version': password.version },
            { session, projection: { _id: 1 } },
          );
          if (!current) {
            throw new ApiException(
              401,
              'unauthenticated',
              'Enter your current password and try again.',
            );
          }
        } else {
          await this.usersRepository.users.insertOne(
            {
              _id: userId,
              ...identity,
              email: invite.email,
              emailVerifiedAt: new Date(),
              password,
            },
            { session },
          );
        }
        const membership = await this.joinOrganization(
          scope,
          invite,
          userId,
          session,
          requestId(response),
        );
        return {
          userId,
          passwordVersion: password.version,
          organization: workspaceView(organization._id, organization.name, membership),
        };
      });
      return accepted.organization;
    } catch (error) {
      if (input.mode === 'new' && duplicateKey(error)) {
        throw existingPasswordRequired();
      }
      throw error;
    }
  }

  async accept(
    current: Awaited<ReturnType<AuthService['requireSession']>>,
    context: string,
    inviteId?: string,
  ): Promise<Organization> {
    const hash = current.session.inviteHash;
    const reference = inviteId ? { _id: inviteId } : hash ? { tokenHash: hash } : undefined;
    if (!reference) {
      throw missingInvitation();
    }
    return this.db.transaction(async (session) => {
      const invite = await this.invitationsRepository
        .invitations(crossTenant('invitation_link'))
        .findOne(
          { ...reference, email: current.user.email, expiresAt: { $gt: new Date() } },
          { session },
        );
      if (!invite) {
        throw missingInvitation();
      }
      const { organization: org, scope } = await this.consumeInvitation(
        invite,
        session,
        'accepted',
      );
      const membership = await this.joinOrganization(
        scope,
        invite,
        current.user._id,
        session,
        context,
      );
      const active = await this.sessionsRepository.sessions.updateOne(
        { _id: current.session._id, userId: current.user._id, expiresAt: { $gt: new Date() } },
        { $unset: { inviteHash: '' } },
        { session },
      );
      if (active.matchedCount !== 1) {
        throw new ApiException(401, 'unauthenticated', 'Sign in to continue.');
      }
      return workspaceView(org._id, org.name, membership);
    });
  }
}
