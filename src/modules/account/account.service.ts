import { Injectable } from '@nestjs/common';
import {
  changeAccountPassword,
  setWorkspacePreference,
  updateAccountProfile,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { ApiException, requestId } from '../../common/http.js';
import { limitPasswordSignIn } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type User, UsersRepository } from '../../core/users.repository.js';
import { AccessService } from '../../platform/access/access.service.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { AuthService } from '../auth/auth.service.js';
import { hashPassword, matchesPassword } from '../auth/password-credentials.js';
import { type Session, SessionsRepository } from '../auth/sessions.repository.js';

export const profile = (user: User) => ({
  id: user._id,
  email: user.email,
  firstName: user.firstName ?? '',
  lastName: user.lastName ?? '',
  emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
  canChangePassword: Boolean(user.password),
});

const sessionEnded = () => new ApiException(401, 'unauthenticated', 'Sign in to continue.');

@Injectable()
export class AccountService {
  constructor(
    private readonly rateLimitsRepository: RateLimitsRepository,
    private readonly usersRepository: UsersRepository,
    private readonly sessionsRepository: SessionsRepository,
    private readonly auth: AuthService,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  getProfile(user: User) {
    return profile(user);
  }

  async updateProfile(user: User, input: z.infer<typeof updateAccountProfile>) {
    const updated = await this.usersRepository.users.findOneAndUpdate(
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
  async getWorkspacePreference(user: User) {
    const orgId = user.lastOrganizationId;
    const member = orgId && (await this.access.find(orgId, user._id));
    return { organizationId: member ? member.orgId : null };
  }

  async setWorkspacePreference(
    user: User,
    { organizationId }: z.infer<typeof setWorkspacePreference>,
  ) {
    await this.access.require(organizationId, user._id, 'workspace.read');
    await this.usersRepository.users.updateOne(
      { _id: user._id },
      { $set: { lastOrganizationId: organizationId } },
    );
    return { organizationId };
  }

  async changePassword(
    { user, current }: { user: User; current: Session },
    request: Request,
    response: Response,
    input: z.infer<typeof changeAccountPassword>,
  ) {
    const previous = user.password;
    if (!previous) {
      throw new ApiException(409, 'conflict', 'This account uses an external sign-in provider.');
    }
    await limitPasswordSignIn(this.rateLimitsRepository, request.ip, user.email);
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
      const active = await this.sessionsRepository.sessions.findOne(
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
      const result = await this.usersRepository.users.updateOne(
        { _id: user._id, 'password.version': previous.version },
        { $set: { password } },
        { session },
      );
      if (result.matchedCount !== 1) {
        throw sessionEnded();
      }
      await this.sessionsRepository.sessions.deleteMany({ userId: user._id }, { session });
      await this.audit.record(session, {
        scope: 'account',
        actorUserId: user._id,
        action: 'account.password_changed',
        resource: { type: 'account', id: user._id },
        requestId: requestId(response),
      });
      return { userId: user._id, passwordVersion: password.version };
    });
    return { ok: true } as const;
  }
}
