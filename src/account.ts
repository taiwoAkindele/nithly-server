import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  Patch,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import {
  changeAccountPassword,
  setWorkspacePreference,
  updateAccountProfile,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { AuthModule, AuthService } from './auth.js';
import { Database, type User } from './database.js';
import { ApiException, requestId, Validate } from './http.js';
import { hashPassword, matchesPassword } from './password-credentials.js';
import { limitPasswordSignIn } from './rate-limit.js';

const profile = (user: User) => ({
  id: user._id,
  email: user.email,
  firstName: user.firstName ?? '',
  lastName: user.lastName ?? '',
  emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
  canChangePassword: Boolean(user.password),
});

const sessionEnded = () => new ApiException(401, 'unauthenticated', 'Sign in to continue.');

@Injectable()
class AccountService {
  constructor(
    private readonly database: Database,
    private readonly auth: AuthService,
  ) {}

  async getProfile(request: Request) {
    return profile((await this.auth.requireSession(request)).user);
  }

  async updateProfile(request: Request, input: z.infer<typeof updateAccountProfile>) {
    const { user } = await this.auth.requireSession(request);
    const updated = await this.database.users.findOneAndUpdate(
      { _id: user._id },
      { $set: input },
      { returnDocument: 'after' },
    );
    if (!updated) {
      throw sessionEnded();
    }
    return profile(updated);
  }

  /** The last opened workspace, only while the user still belongs to it. */
  async getWorkspacePreference(request: Request) {
    const { user } = await this.auth.requireSession(request);
    const orgId = user.lastOrganizationId;
    const member = orgId && (await this.database.memberships.findOne({ orgId, userId: user._id }));
    return { organizationId: member ? member.orgId : null };
  }

  async setWorkspacePreference(
    request: Request,
    { organizationId }: z.infer<typeof setWorkspacePreference>,
  ) {
    const { user } = await this.auth.requireSession(request);
    const member = await this.database.memberships.findOne({
      orgId: organizationId,
      userId: user._id,
    });
    if (!member) {
      throw new ApiException(404, 'not_found', 'Organization not found.');
    }
    await this.database.users.updateOne(
      { _id: user._id },
      { $set: { lastOrganizationId: organizationId } },
    );
    return { organizationId };
  }

  async changePassword(
    request: Request,
    response: Response,
    input: z.infer<typeof changeAccountPassword>,
  ) {
    const { user, session: current } = await this.auth.requireSession(request);
    const previous = user.password;
    if (!previous) {
      throw new ApiException(409, 'conflict', 'This account uses an external sign-in provider.');
    }
    await limitPasswordSignIn(this.database, request.ip, user.email);
    if (!(await matchesPassword(input.currentPassword, previous))) {
      throw new ApiException(422, 'validation_failed', 'The current password is incorrect.');
    }
    if (input.newPassword === input.currentPassword) {
      throw new ApiException(
        422,
        'validation_failed',
        'Choose a password different from your current one.',
      );
    }

    const password = await hashPassword(input.newPassword);
    await this.auth.createSessionFor(request, response, async (session) => {
      const active = await this.database.sessions.findOne(
        {
          _id: current._id,
          userId: user._id,
          expiresAt: { $gt: new Date() },
          passwordVersion: previous.version,
        },
        { session },
      );
      if (!active) {
        throw sessionEnded();
      }
      const result = await this.database.users.updateOne(
        { _id: user._id, 'password.version': previous.version },
        { $set: { password } },
        { session },
      );
      if (result.matchedCount !== 1) {
        throw sessionEnded();
      }
      await this.database.sessions.deleteMany({ userId: user._id }, { session });
      await this.database.auditEvents.insertOne(
        {
          _id: randomUUID(),
          scope: 'account',
          actorUserId: user._id,
          action: 'account.password_changed',
          resourceId: user._id,
          requestId: requestId(response),
          occurredAt: new Date(),
        },
        { session },
      );
      return { userId: user._id, passwordVersion: password.version };
    });
    return { ok: true } as const;
  }
}

@Controller('account')
class AccountController {
  constructor(private readonly account: AccountService) {}

  @Get('profile')
  getProfile(@Req() request: Request) {
    return this.account.getProfile(request);
  }

  @Patch('profile')
  updateProfile(
    @Req() request: Request,
    @Body(new Validate(updateAccountProfile)) body: z.infer<typeof updateAccountProfile>,
  ) {
    return this.account.updateProfile(request, body);
  }

  @Get('workspace-preference')
  getWorkspacePreference(@Req() request: Request) {
    return this.account.getWorkspacePreference(request);
  }

  @Put('workspace-preference')
  setWorkspacePreference(
    @Req() request: Request,
    @Body(new Validate(setWorkspacePreference)) body: z.infer<typeof setWorkspacePreference>,
  ) {
    return this.account.setWorkspacePreference(request, body);
  }

  @Post('password')
  @HttpCode(200)
  changePassword(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(changeAccountPassword)) body: z.infer<typeof changeAccountPassword>,
  ) {
    return this.account.changePassword(request, response, body);
  }
}

@Module({ imports: [AuthModule], controllers: [AccountController], providers: [AccountService] })
export class AccountModule {}
