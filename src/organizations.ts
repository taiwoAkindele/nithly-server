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
  Post,
  Req,
} from '@nestjs/common';
import { createOrganization, id, inviteMember, type Organization } from '@nithly/contracts';
import type { Request } from 'express';
import type { ClientSession } from 'mongodb';
import type { z } from 'zod';
import { AuthModule, AuthService, token, tokenHash } from './auth.js';
import { CONFIG, type Config } from './config.js';
import { Database, duplicateKey } from './database.js';
import { ApiException, Validate } from './http.js';
import { PasswordMail } from './password-mail.js';

const missingOrganization = () => new ApiException(404, 'not_found', 'Organization not found.');
const missingInvitation = () =>
  new ApiException(404, 'not_found', 'This invitation has expired or is no longer available.');

@Injectable()
class OrganizationsService {
  constructor(
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
    private readonly mail: PasswordMail,
  ) {}

  async access(orgId: string, userId: string, owner = false) {
    const membership = await this.db.memberships.findOne({ orgId, userId });
    if (!membership) {
      throw missingOrganization();
    }
    if (owner && membership.role !== 'owner') {
      throw new ApiException(403, 'forbidden', 'Only an organization owner can manage members.');
    }
    return membership;
  }

  async list(userId: string): Promise<Organization[]> {
    const memberships = await this.db.memberships.find({ userId }).toArray();
    const roles = new Map(memberships.map((membership) => [membership.orgId, membership.role]));
    const organizations = await this.db.organizations
      .find({ _id: { $in: [...roles.keys()] } })
      .sort({ name: 1, _id: 1 })
      .toArray();
    return organizations.flatMap(({ _id, name }) => {
      const role = roles.get(_id);
      return role ? [{ id: _id, name, role }] : [];
    });
  }

  async create(userId: string, input: z.infer<typeof createOrganization>): Promise<Organization> {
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
          { _id: randomUUID(), orgId, userId, role: 'owner' },
          { session },
        );
      });
      return { id: orgId, name: input.name, role: 'owner' };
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
      await this.access(previous._id, userId, true);
      return { id: previous._id, name: previous.name, role: 'owner' };
    }
  }

  async get(orgId: string, userId: string): Promise<Organization> {
    const { role } = await this.access(orgId, userId);
    const organization = await this.db.organizations.findOne({ _id: orgId });
    if (!organization) {
      throw missingOrganization();
    }
    return { id: orgId, name: organization.name, role };
  }

  async members(orgId: string, userId: string) {
    await this.access(orgId, userId);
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
    await this.access(orgId, userId, true);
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

  private async lockSeats(orgId: string, session: ClientSession) {
    const organization = await this.db.organizations.findOneAndUpdate(
      { _id: orgId },
      { $inc: { seatRevision: 1 } },
      { session, returnDocument: 'after' },
    );
    if (!organization) {
      throw missingOrganization();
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
    await this.access(orgId, userId);
    return this.db.transaction(async (session) => {
      const organization = await this.db.organizations.findOne({ _id: orgId }, { session });
      if (!organization) {
        throw missingOrganization();
      }
      return this.seatUsage(
        orgId,
        organization.seatLimit ?? this.config.DEFAULT_ORGANIZATION_SEATS,
        session,
      );
    });
  }

  async invite(orgId: string, userId: string, email: string) {
    await this.access(orgId, userId, true);
    this.mail.requireConfigured();
    const { invite, organization } = await this.db.transaction(async (session) => {
      const organization = await this.lockSeats(orgId, session);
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

      const previous = await this.db.invitations.findOne({ orgId, email }, { session });
      if (previous && previous.expiresAt > new Date()) {
        return { invite: previous, organization };
      }
      const seats = await this.seatUsage(
        orgId,
        organization.seatLimit ?? this.config.DEFAULT_ORGANIZATION_SEATS,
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
        await this.db.invitations.deleteOne({ _id: previous._id }, { session });
      }
      const invite = {
        _id: randomUUID(),
        orgId,
        email,
        tokenHash: tokenHash(token()),
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60_000),
      };
      await this.db.invitations.insertOne(invite, { session });
      return { invite, organization };
    });
    const url = new URL(`/invitations/${invite._id}`, this.config.appOrigin).href;
    const delivered = await this.mail.sendInvitation(email, organization.name, url).then(
      () => true,
      () => false,
    );
    return { id: invite._id, email, expiresAt: invite.expiresAt.toISOString(), url, delivered };
  }

  async cancelInvite(orgId: string, userId: string, inviteId: string) {
    await this.access(orgId, userId, true);
    await this.db.transaction(async (session) => {
      await this.lockSeats(orgId, session);
      await this.db.invitations.deleteOne({ orgId, _id: inviteId }, { session });
    });
    return { ok: true } as const;
  }

  async removeMember(orgId: string, userId: string, membershipId: string) {
    await this.access(orgId, userId, true);
    await this.db.transaction(async (session) => {
      await this.lockSeats(orgId, session);
      const target = await this.db.memberships.findOne({ orgId, _id: membershipId }, { session });
      if (target?.role === 'owner') {
        throw new ApiException(409, 'conflict', 'The organization owner cannot be removed.');
      }
      await this.db.memberships.deleteOne(
        { orgId, _id: membershipId, role: 'member' },
        { session },
      );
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

  async accept(
    current: Awaited<ReturnType<AuthService['requireSession']>>,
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
      const org = await this.lockSeats(invite.orgId, session);
      const consumed = await this.db.invitations.deleteOne(
        { _id: invite._id, email: current.user.email, expiresAt: { $gt: new Date() } },
        { session },
      );
      if (!consumed.deletedCount) {
        throw missingInvitation();
      }
      const membership = await this.db.memberships.findOneAndUpdate(
        { orgId: org._id, userId: current.user._id },
        {
          $setOnInsert: { _id: randomUUID(), role: 'member' },
        },
        { upsert: true, returnDocument: 'after', session },
      );
      if (!membership) {
        throw new Error('Membership persistence failed.');
      }
      const active = await this.db.sessions.updateOne(
        { _id: current.session._id, userId: current.user._id, expiresAt: { $gt: new Date() } },
        { $unset: { inviteHash: '' } },
        { session },
      );
      if (active.matchedCount !== 1) {
        throw new ApiException(401, 'unauthenticated', 'Sign in to continue.');
      }
      return { id: org._id, name: org.name, role: membership.role };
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
    @Body(new Validate(createOrganization)) body: z.infer<typeof createOrganization>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.create(user._id, body);
  }

  @Get('organizations/:orgId')
  async get(@Req() request: Request, @Param('orgId', new Validate(id)) orgId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.get(orgId, user._id);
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

  @Get('organizations/:orgId/seats')
  async seats(@Req() request: Request, @Param('orgId', new Validate(id)) orgId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.seats(orgId, user._id);
  }

  @Post('organizations/:orgId/invitations')
  async invite(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Body(new Validate(inviteMember)) body: z.infer<typeof inviteMember>,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.invite(orgId, user._id, body.email);
  }

  @Delete('organizations/:orgId/invitations/:inviteId')
  async cancelInvite(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('inviteId', new Validate(id)) inviteId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.cancelInvite(orgId, user._id, inviteId);
  }

  @Delete('organizations/:orgId/members/:membershipId')
  async removeMember(
    @Req() request: Request,
    @Param('orgId', new Validate(id)) orgId: string,
    @Param('membershipId', new Validate(id)) membershipId: string,
  ) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.removeMember(orgId, user._id, membershipId);
  }

  @Post('invitations/accept')
  @HttpCode(200)
  async accept(@Req() request: Request) {
    return this.orgs.accept(await this.auth.requireSession(request));
  }

  @Get('invitations/:inviteId')
  async preview(@Req() request: Request, @Param('inviteId', new Validate(id)) inviteId: string) {
    const { user } = await this.auth.requireSession(request);
    return this.orgs.preview(inviteId, user.email);
  }

  @Post('invitations/:inviteId/accept')
  @HttpCode(200)
  async acceptLink(@Req() request: Request, @Param('inviteId', new Validate(id)) inviteId: string) {
    return this.orgs.accept(await this.auth.requireSession(request), inviteId);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [OrganizationsController],
  providers: [OrganizationsService, PasswordMail],
})
export class OrganizationsModule {}
