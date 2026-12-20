import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  createOrganization,
  id,
  invitationProof,
  invitationPageQuery,
  inviteMember,
  joinInvitedOrganization,
  memberPageQuery,
  renameOrganization,
  type InvitationPageQuery,
  type MemberPageQuery,
  type Organization,
  type Role,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { AccessModule, AccessService, missingWorkspace, permissionsFor } from './access.js';
import { AuditModule, AuditService } from './audit.js';
import { AuthModule, AuthService, token, tokenHash } from './auth.js';
import { CONFIG, type Config } from './config.js';
import { Database, duplicateKey, type Invitation } from './database.js';
import { ApiException, requestId, Validate } from './http.js';
import { hashPassword, matchesPassword, passwordIdentity } from './password-credentials.js';
import { PasswordMail } from './password-mail.js';
import { limitPasswordSignIn, rateLimit } from './rate-limit.js';
import { readInvitations, readMembers } from './team-directory.js';
import { workspacePolicy } from './workspace-policy.js';

/** A workspace as the caller sees it, including what they may do there. */
const workspaceView = (id: string, name: string, role: Role): Organization => ({
  id,
  name,
  role,
  permissions: permissionsFor(role),
});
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
class OrganizationsService {
  constructor(
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
    private readonly mail: PasswordMail,
    private readonly auth: AuthService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  async list(userId: string): Promise<Organization[]> {
    const memberships = await this.db.memberships.find({ userId }).toArray();
    const roles = new Map(memberships.map((membership) => [membership.orgId, membership.role]));
    const organizations = await this.db.organizations
      .find({ _id: { $in: [...roles.keys()] } })
      .sort({ name: 1, _id: 1 })
      .toArray();
    return organizations.flatMap(({ _id, name }) => {
      const role = roles.get(_id);
      return role ? [workspaceView(_id, name, role)] : [];
    });
  }

  async create(
    userId: string,
    input: z.infer<typeof createOrganization>,
    context: string,
  ): Promise<Organization> {
    const orgId = randomUUID();
    const key = { createdBy: userId, operationId: input.operationId };
    try {
      await this.db.transaction(async (session) => {
        await this.db.organizations.insertOne(
          {
            _id: orgId,
            name: input.name,
            createdAt: new Date(),
            seatLimit: this.config.DEFAULT_ORGANIZATION_SEATS,
            ...key,
          },
          { session },
        );
        await this.db.memberships.insertOne(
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
      return workspaceView(orgId, input.name, 'owner');
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
      const previous = await this.db.organizations.findOne(key);
      if (!previous || previous.name !== input.name) {
        throw new ApiException(
          409,
          'conflict',
          'This registration request already has different information.',
        );
      }
      // A replay answers only to someone still in the workspace, with their current role.
      const membership = await this.access.require(previous._id, userId, 'workspace.read');
      return workspaceView(previous._id, previous.name, membership.role);
    }
  }

  async get(orgId: string, userId: string): Promise<Organization> {
    const { role } = await this.access.require(orgId, userId, 'workspace.read');
    const organization = await this.db.organizations.findOne({ _id: orgId });
    if (!organization) {
      throw missingWorkspace();
    }
    return workspaceView(orgId, organization.name, role);
  }

  /** Changes only the name. Permission is checked and locked inside the same transaction. */
  async rename(
    orgId: string,
    userId: string,
    { name }: z.infer<typeof renameOrganization>,
    context: string,
  ): Promise<Organization> {
    return this.db.transaction(async (session) => {
      const membership = await this.access.require(orgId, userId, 'workspace.update', {
        session,
        lock: true,
      });
      const previous = await this.db.organizations.findOneAndUpdate(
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
      return workspaceView(orgId, name, membership.role);
    });
  }

  async members(orgId: string, userId: string) {
    await this.access.require(orgId, userId, 'members.read');
    const memberships = await this.db.memberships
      .find({ orgId })
      .sort({ role: -1, _id: 1 })
      .toArray();
    const users = await this.db.users
      .find({ _id: { $in: memberships.map((item) => item.userId) } })
      .toArray();
    const addresses = new Map(users.map((user) => [user._id, user.email]));
    return memberships.flatMap((item) => {
      const address = addresses.get(item.userId);
      return address ? [{ id: item._id, email: address, role: item.role }] : [];
    });
  }

  async invitations(orgId: string, userId: string) {
    await this.access.require(orgId, userId, 'invitations.read');
    const rows = await this.db.invitations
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
    await this.access.require(orgId, userId, 'members.read');
    return readMembers(this.db, orgId, query);
  }

  async invitationsPage(orgId: string, userId: string, query: InvitationPageQuery) {
    await this.access.require(orgId, userId, 'invitations.read');
    return readInvitations(this.db, orgId, query);
  }

  private async lockSeats(orgId: string, session: ClientSession) {
    const organization = await this.db.organizations.findOneAndUpdate(
      { _id: orgId },
      { $inc: { seatRevision: 1 } },
      { session, returnDocument: 'after' },
    );
    if (!organization) {
      throw missingWorkspace();
    }
    return organization;
  }

  private async seatUsage(orgId: string, limit: number, session: ClientSession) {
    const occupied = await this.db.memberships.countDocuments({ orgId }, { session });
    const reserved = await this.db.invitations.countDocuments(
      { orgId, expiresAt: { $gt: new Date() } },
      { session },
    );
    return { limit, occupied, reserved, available: Math.max(0, limit - occupied - reserved) };
  }

  async seats(orgId: string, userId: string) {
    await this.access.require(orgId, userId, 'workspace.read');
    return this.db.transaction(async (session) => {
      const organization = await this.db.organizations.findOne({ _id: orgId }, { session });
      if (!organization) {
        throw missingWorkspace();
      }
      return this.seatUsage(orgId, workspacePolicy(this.config, organization).seatLimit, session);
    });
  }

  async invite(
    orgId: string,
    userId: string,
    target: { email: string } | { id: string },
    context: string,
  ) {
    // Checked before mail configuration so a member is refused for the right reason, and again
    // with a lock inside the transaction so a concurrent role change cannot slip in between.
    await this.access.require(orgId, userId, 'members.invite');
    this.mail.requireConfigured();
    const proof = token();
    const responseTokenHash = tokenHash(proof);
    const deliveryAttemptId = randomUUID();
    const { invite, organization } = await this.db.transaction(async (session) => {
      await this.access.require(orgId, userId, 'members.invite', { session, lock: true });
      const organization = await this.lockSeats(orgId, session);
      const now = new Date();
      const previous = await this.db.invitations.findOne(
        'id' in target ? { orgId, _id: target.id } : { orgId, email: target.email },
        { session },
      );
      const email = previous?.email ?? ('email' in target ? target.email : undefined);
      if (!email || ('id' in target && (!previous || previous.expiresAt <= now))) {
        throw missingInvitation();
      }
      const users = await this.db.users
        .find({ email }, { session })
        .project<{ _id: string }>({ _id: 1 })
        .toArray();
      const member = await this.db.memberships.findOne(
        { orgId, userId: { $in: users.map((user) => user._id) } },
        { session },
      );
      if (member) {
        throw new ApiException(409, 'conflict', 'This address already belongs to a member.');
      }

      const pending = previous && previous.expiresAt > now ? previous : undefined;
      const invite = pending ?? {
        _id: randomUUID(),
        orgId,
        email,
        tokenHash: tokenHash(token()),
        pendingResponseTokenHash: responseTokenHash,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60_000),
      };
      if (pending) {
        const history = await this.db.invitationHistory.findOne(
          { _id: invite._id, orgId },
          { session },
        );
        if (
          history?.delivery === 'sending' &&
          history.deliveryStartedAt &&
          now.getTime() - history.deliveryStartedAt.getTime() < 30_000
        ) {
          throw new ApiException(
            409,
            'conflict',
            'This invitation is already being sent. Try again shortly.',
          );
        }
        await this.db.invitations.updateOne(
          { _id: invite._id, orgId },
          { $set: { pendingResponseTokenHash: responseTokenHash } },
          { session },
        );
      } else {
        const seats = await this.seatUsage(
          orgId,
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
          await this.db.invitations.deleteOne({ _id: previous._id, orgId }, { session });
        }
        await this.db.invitations.insertOne(invite, { session });
      }
      await this.db.invitationHistory.updateOne(
        { _id: invite._id, orgId },
        {
          $setOnInsert: {
            email,
            state: 'pending',
            expiresAt: invite.expiresAt,
            purgeAt: new Date(invite.expiresAt.getTime() + historyRetention),
            ...(!pending && { invitedBy: userId }),
          },
          $set: { delivery: 'sending', deliveryAttemptId, deliveryStartedAt: now },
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
      return { invite, organization };
    });
    const url = new URL(`/invitations/${invite._id}`, this.config.appOrigin).href;
    const responseLink = new URL(`/invitations/${invite._id}/respond`, this.config.appOrigin);
    responseLink.hash = new URLSearchParams({ token: proof }).toString();
    const delivered = await this.mail
      .sendInvitation(invite.email, organization.name, responseLink.href)
      .then(
        () => true,
        () => false,
      );
    await this.db.transaction(async (session) => {
      await this.db.invitations.updateOne(
        { _id: invite._id, orgId, pendingResponseTokenHash: responseTokenHash },
        {
          $unset: { pendingResponseTokenHash: '' },
          ...(delivered && { $set: { responseTokenHash } }),
        },
        { session },
      );
      await this.db.invitationHistory.updateOne(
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
      await this.access.require(orgId, userId, 'invitations.manage', { session, lock: true });
      await this.lockSeats(orgId, session);
      const invitation = await this.db.invitations.findOneAndDelete(
        { orgId, _id: inviteId, expiresAt: { $gt: new Date() } },
        { session },
      );
      if (invitation) {
        await this.recordInvitationOutcome(invitation, 'cancelled', session);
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
      await this.access.require(orgId, userId, 'members.remove', { session, lock: true });
      await this.lockSeats(orgId, session);
      const target = await this.db.memberships.findOne({ orgId, _id: membershipId }, { session });
      // A data rule, not a role check: owners leave only through ownership transfer.
      if (target?.role === 'owner') {
        throw new ApiException(409, 'conflict', 'The organization owner cannot be removed.');
      }
      const removed = await this.db.memberships.deleteOne(
        { orgId, _id: membershipId, role: 'member' },
        { session },
      );
      if (removed.deletedCount === 1) {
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

  async preview(inviteId: string, email: string) {
    const invitation = await this.db.invitations.findOne({
      _id: inviteId,
      email,
      expiresAt: { $gt: new Date() },
    });
    const organization =
      invitation && (await this.db.organizations.findOne({ _id: invitation.orgId }));
    if (!invitation || !organization) {
      throw missingInvitation();
    }
    return { organizationName: organization.name, expiresAt: invitation.expiresAt.toISOString() };
  }

  private findInvitationResponse(inviteId: string, proof: string) {
    const hash = tokenHash(proof);
    return this.db.invitations.findOne({
      _id: inviteId,
      $or: [{ responseTokenHash: hash }, { pendingResponseTokenHash: hash }],
      expiresAt: { $gt: new Date() },
    });
  }

  async previewResponse(inviteId: string, proof: string, ip?: string) {
    await rateLimit(this.db, 'invitation-response:preview:ip', ip ?? 'unknown', 60, 60_000);
    const invite = await this.findInvitationResponse(inviteId, proof);
    if (!invite) {
      throw missingInvitation();
    }
    const organization = await this.db.organizations.findOne({ _id: invite.orgId });
    if (!organization) {
      throw missingInvitation();
    }
    const account = await this.db.users.findOne(passwordIdentity(invite.email), {
      projection: { _id: 1 },
    });
    return {
      organizationName: organization.name,
      expiresAt: invite.expiresAt.toISOString(),
      passwordMode: account ? 'existing' : 'new',
    } as const;
  }

  private async recordInvitationOutcome(
    invite: Invitation,
    state: 'accepted' | 'rejected' | 'cancelled',
    session: ClientSession,
  ) {
    await this.db.invitationHistory.updateOne(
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
    const organization = await this.lockSeats(invite.orgId, session);
    const responseHash = proof && tokenHash(proof);
    const consumed = await this.db.invitations.deleteOne(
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
    await this.recordInvitationOutcome(invite, state, session);
    return organization;
  }

  async rejectResponse(inviteId: string, proof: string, ip?: string) {
    await rateLimit(this.db, 'invitation-response:reject:ip', ip ?? 'unknown', 30, 60_000);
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
    orgId: string,
    userId: string,
    session: ClientSession,
    context: string,
  ) {
    const result = await this.db.memberships.findOneAndUpdate(
      { orgId, userId },
      {
        $setOnInsert: { _id: randomUUID(), role: 'member', joinedAt: new Date() },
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
      this.db,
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
    const account = await this.db.users.findOne(identity);
    if (input.mode === 'existing') {
      await limitPasswordSignIn(this.db, request.ip, invite.email);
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
        const organization = await this.consumeInvitation(invite, session, 'accepted', input.token);
        if (account) {
          const current = await this.db.users.findOne(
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
          await this.db.users.insertOne(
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
          organization._id,
          userId,
          session,
          requestId(response),
        );
        return {
          userId,
          passwordVersion: password.version,
          organization: workspaceView(organization._id, organization.name, membership.role),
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
      const invite = await this.db.invitations.findOne(
        { ...reference, email: current.user.email, expiresAt: { $gt: new Date() } },
        { session },
      );
      if (!invite) {
        throw missingInvitation();
      }
      const org = await this.consumeInvitation(invite, session, 'accepted');
      const membership = await this.joinOrganization(org._id, current.user._id, session, context);
      const active = await this.db.sessions.updateOne(
        { _id: current.session._id, userId: current.user._id, expiresAt: { $gt: new Date() } },
        { $unset: { inviteHash: '' } },
        { session },
      );
      if (active.matchedCount !== 1) {
        throw new ApiException(401, 'unauthenticated', 'Sign in to continue.');
      }
      return workspaceView(org._id, org.name, membership.role);
    });
  }
}

@Controller()
class OrganizationsController {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly auth: AuthService,
  ) {}

  @Get('organizations')
  async list(@Req() request: Request) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.list(user._id);
  }

  @Post('organizations')
  async create(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(createOrganization)) body: z.infer<typeof createOrganization>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.create(user._id, body, requestId(response));
  }

  @Get('organizations/:orgId')
  async get(@Req() request: Request, @Param('orgId', new Validate(id)) orgId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.get(orgId, user._id);
  }

  @Patch('organizations/:orgId')
  async rename(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(renameOrganization)) body: z.infer<typeof renameOrganization>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.rename(orgId, user._id, body, requestId(response));
  }

  @Get('organizations/:orgId/members')
  async members(@Req() request: Request, @Param('orgId', new Validate(id)) orgId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.members(orgId, user._id);
  }

  @Get('organizations/:orgId/invitations')
  async invitations(@Req() request: Request, @Param('orgId', new Validate(id)) orgId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.invitations(orgId, user._id);
  }

  @Get('organizations/:orgId/members/page')
  async membersPage(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(memberPageQuery)) query: MemberPageQuery,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.membersPage(orgId, user._id, query);
  }

  @Get('organizations/:orgId/invitations/page')
  async invitationsPage(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Query(new Validate(invitationPageQuery)) query: InvitationPageQuery,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.invitationsPage(orgId, user._id, query);
  }

  @Get('organizations/:orgId/seats')
  async seats(@Req() request: Request, @Param('orgId', new Validate(id)) orgId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.seats(orgId, user._id);
  }

  @Post('organizations/:orgId/invitations')
  async invite(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(inviteMember)) body: z.infer<typeof inviteMember>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.invite(orgId, user._id, body, requestId(response));
  }

  @Post('organizations/:orgId/invitations/:inviteId/resend')
  async resendInvite(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('inviteId', new Validate(id)) inviteId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.invite(orgId, user._id, { id: inviteId }, requestId(response));
  }

  @Delete('organizations/:orgId/invitations/:inviteId')
  async cancelInvite(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('inviteId', new Validate(id)) inviteId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.cancelInvite(orgId, user._id, inviteId, requestId(response));
  }

  @Delete('organizations/:orgId/members/:membershipId')
  async removeMember(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('membershipId', new Validate(id)) membershipId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.removeMember(orgId, user._id, membershipId, requestId(response));
  }

  @Post('invitations/accept')
  @HttpCode(200)
  async accept(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.orgs.accept(await this.auth.requireSession(request), requestId(response));
  }

  @Get('invitations/:inviteId')
  async preview(@Req() request: Request, @Param('inviteId', new Validate(id)) inviteId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.preview(inviteId, user.email);
  }

  @Post('invitations/:inviteId/accept')
  @HttpCode(200)
  async acceptLink(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('inviteId', new Validate(id)) inviteId: string,
  ) {
    return this.orgs.accept(await this.auth.requireSession(request), requestId(response), inviteId);
  }

  @Post('invitations/:inviteId/preview')
  @HttpCode(200)
  previewResponse(
    @Req() request: Request,
    @Param('inviteId', new Validate(id)) inviteId: string,
    @Body(new Validate(invitationProof)) body: z.infer<typeof invitationProof>,
  ) {
    return this.orgs.previewResponse(inviteId, body.token, request.ip);
  }

  @Post('invitations/:inviteId/reject')
  @HttpCode(200)
  rejectResponse(
    @Req() request: Request,
    @Param('inviteId', new Validate(id)) inviteId: string,
    @Body(new Validate(invitationProof)) body: z.infer<typeof invitationProof>,
  ) {
    return this.orgs.rejectResponse(inviteId, body.token, request.ip);
  }

  @Post('invitations/:inviteId/join')
  @HttpCode(200)
  joinResponse(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Param('inviteId', new Validate(id)) inviteId: string,
    @Body(new Validate(joinInvitedOrganization)) body: z.infer<typeof joinInvitedOrganization>,
  ) {
    return this.orgs.acceptResponse(request, response, inviteId, body);
  }
}

@Module({
  imports: [AuthModule, AccessModule, AuditModule],
  controllers: [OrganizationsController],
  providers: [OrganizationsService, PasswordMail],
})
export class OrganizationsModule {}
