import { createHmac, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  confirmPasswordReset,
  confirmRegistrationLink,
  passwordSignIn,
  requestPasswordReset,
  requestRegistrationLink,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { ApiException, requestId } from '../../common/http.js';
import { limitPasswordSignIn, rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { type Config, CONFIG } from '../../config/config.js';
import { Logger } from '../../platform/logging/logger.js';
import { UsersRepository } from '../../core/users.repository.js';
import { Database, duplicateKey } from '../../database/database.js';
import { MailDeliveryError } from '../../platform/mail/mail.js';
import { token, tokenHash } from '../../platform/crypto/tokens.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import {
  acceptedAccountAgreements,
  auditAccountAgreements,
  requireAccountAgreements,
} from './account-agreements.js';
import { AuthService } from './auth.service.js';
import { hashPassword, matchesPassword, passwordIdentity } from './password-credentials.js';
import { PasswordLinksRepository } from './password-links.repository.js';
import { PasswordMail } from './password-mail.js';
import { SessionsRepository } from './sessions.repository.js';

export type Register = z.infer<typeof requestRegistrationLink>;
export type ResetRequest = z.infer<typeof requestPasswordReset>;
export type ResetConfirmation = z.infer<typeof confirmPasswordReset>;
const resetLinkDigest = (secret: string, proof: string) =>
  createHmac('sha256', Buffer.from(secret, 'hex')).update(`reset-link:${proof}`).digest('hex');
const invalidResetLink = () =>
  new ApiException(
    422,
    'validation_failed',
    'This reset link is invalid, expired, or already used. Request a new link and try again.',
  );
const invalidRegistration = () =>
  new ApiException(
    422,
    'validation_failed',
    'This sign-up link is invalid, expired, or already used. Request a new link and try again.',
  );
const linkLifetime = 10 * 60_000;

@Injectable()
export class PasswordAuth {
  constructor(
    private readonly rateLimitsRepository: RateLimitsRepository,
    private readonly passwordLinksRepository: PasswordLinksRepository,
    private readonly usersRepository: UsersRepository,
    private readonly sessionsRepository: SessionsRepository,
    private readonly database: Database,
    private readonly mail: PasswordMail,
    private readonly sessions: AuthService,
    @Inject(CONFIG) private readonly config: Config,
    private readonly logger: Logger,
    private readonly audit: AuditService,
  ) {}

  private async deliverRegistrationLink(input: Register) {
    const { email, inviteId } = input;
    const proof = token();
    const digest = tokenHash(proof);
    const key = tokenHash(email);
    const now = Date.now();
    try {
      await this.passwordLinksRepository.registrationLinks.updateOne(
        { _id: key, refreshAfter: { $lte: new Date(now) } },
        {
          $set: {
            email,
            tokenHash: digest,
            inviteId: inviteId ?? null,
            expiresAt: new Date(now + linkLifetime),
            refreshAfter: new Date(now + 60_000),
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (duplicateKey(error)) {
        throw new ApiException(
          429,
          'rate_limited',
          'Wait a minute before requesting another sign-up email.',
        );
      }
      throw error;
    }

    try {
      const account = await this.usersRepository.users.findOne(passwordIdentity(email));
      if (account) {
        const link = new URL('/sign-in', this.config.surfaces.app);
        if (inviteId) {
          link.searchParams.set('invite', inviteId);
        }
        await this.mail.sendExistingAccountSignIn(email, link.href);
      } else {
        const link = new URL('/sign-up/complete', this.config.surfaces.app);
        link.hash = new URLSearchParams({ token: proof }).toString();
        await this.mail.sendRegistrationLink(email, link.href);
      }
    } catch (error) {
      await this.passwordLinksRepository.registrationLinks.deleteOne({
        _id: key,
        tokenHash: digest,
      });
      throw error;
    }
  }

  async requestRegistration(request: Request, response: Response, input: Register) {
    this.mail.requireConfigured();
    requireAccountAgreements(this.config);
    await rateLimit(
      this.rateLimitsRepository,
      'code:registration:ip',
      request.ip ?? 'unknown',
      25,
      linkLifetime,
    );
    await rateLimit(
      this.rateLimitsRepository,
      'code:registration:email',
      input.email,
      3,
      linkLifetime,
    );
    try {
      await this.deliverRegistrationLink(input);
    } catch (error) {
      if (!(error instanceof MailDeliveryError)) {
        throw error;
      }
      this.logger.warn({
        event: 'account_link_delivery_failed',
        requestId: requestId(response),
        ...error.logFields,
      });
      throw new ApiException(
        503,
        'unavailable',
        'We couldn’t send the sign-up email. Try again in a few minutes.',
      );
    }
    return { ok: true } as const;
  }

  async confirmRegistration(
    request: Request,
    response: Response,
    input: z.infer<typeof confirmRegistrationLink>,
  ) {
    await rateLimit(
      this.rateLimitsRepository,
      'confirm:registration:ip',
      request.ip ?? 'unknown',
      40,
      linkLifetime,
    );
    const digest = tokenHash(input.token);
    if (
      !(await this.passwordLinksRepository.registrationLinks.findOne({
        tokenHash: digest,
        expiresAt: { $gt: new Date() },
      }))
    ) {
      throw invalidRegistration();
    }
    // Checked before the link is used, so a page with old versions can reload and try again.
    const agreements = acceptedAccountAgreements(this.config, input.agreements, new Date());

    const password = await hashPassword(input.password);
    try {
      return await this.database.transaction(async (session) => {
        const link = await this.passwordLinksRepository.registrationLinks.findOneAndDelete(
          { tokenHash: digest, expiresAt: { $gt: new Date() } },
          { session },
        );
        if (!link) {
          throw invalidRegistration();
        }
        const userId = randomUUID();
        await this.usersRepository.users.insertOne(
          {
            _id: userId,
            ...passwordIdentity(link.email),
            email: link.email,
            emailVerifiedAt: new Date(),
            password,
            agreements,
          },
          { session },
        );
        await auditAccountAgreements(this.audit, session, userId, agreements, requestId(response));
        return { ok: true, ...(link.inviteId && { inviteId: link.inviteId }) } as const;
      });
    } catch (error) {
      if (duplicateKey(error)) {
        throw invalidRegistration();
      }
      throw error;
    }
  }

  private async deliverResetLink({ email, inviteId }: ResetRequest, secret: string) {
    const existing = await this.usersRepository.users.findOne(passwordIdentity(email));
    if (!existing?.password) {
      return;
    }

    const proof = token();
    const key = tokenHash(`reset:${email}`);
    const digest = resetLinkDigest(secret, proof);
    const now = new Date();
    try {
      await this.passwordLinksRepository.passwordResets.updateOne(
        { _id: key, refreshAfter: { $lte: now } },
        {
          $set: {
            digest,
            expiresAt: new Date(now.getTime() + linkLifetime),
            refreshAfter: new Date(now.getTime() + 60_000),
            userId: existing._id,
            passwordVersion: existing.password.version,
            inviteId: inviteId ?? null,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (duplicateKey(error)) {
        return;
      }
      throw error;
    }

    const link = new URL('/forgot-password/complete', this.config.surfaces.app);
    link.hash = new URLSearchParams({ token: proof }).toString();
    try {
      await this.mail.sendResetLink(email, link.href);
    } catch (error) {
      await this.passwordLinksRepository.passwordResets.deleteOne({ _id: key, digest });
      throw error;
    }
  }

  async requestReset(request: Request, response: Response, input: ResetRequest) {
    const { secret } = this.mail.requireConfigured();
    await rateLimit(
      this.rateLimitsRepository,
      'code:reset:ip',
      request.ip ?? 'unknown',
      25,
      linkLifetime,
    );
    await rateLimit(this.rateLimitsRepository, 'code:reset:email', input.email, 3, linkLifetime);
    const id = requestId(response);
    // Respond independently of account lookup and delivery to avoid exposing account existence.
    void this.deliverResetLink(input, secret).catch((error: unknown) => {
      this.logger.warn({
        event: 'password_reset_delivery_failed',
        requestId: id,
        ...(error instanceof MailDeliveryError && error.logFields),
      });
    });
    return { ok: true } as const;
  }

  async confirmReset(request: Request, input: ResetConfirmation) {
    const { secret } = this.mail.requireConfigured();
    await rateLimit(
      this.rateLimitsRepository,
      'confirm:reset:ip',
      request.ip ?? 'unknown',
      40,
      linkLifetime,
    );
    const digest = resetLinkDigest(secret, input.token);
    const candidate = await this.passwordLinksRepository.passwordResets.findOne({
      digest,
      expiresAt: { $gt: new Date() },
    });
    if (!candidate?.userId || !candidate.passwordVersion) {
      throw invalidResetLink();
    }

    const password = await hashPassword(input.password);
    return this.database.transaction(async (session) => {
      const link = await this.passwordLinksRepository.passwordResets.findOneAndDelete(
        { _id: candidate._id, digest, expiresAt: { $gt: new Date() } },
        { session },
      );
      if (!link?.userId || !link.passwordVersion) {
        throw invalidResetLink();
      }
      const updated = await this.usersRepository.users.updateOne(
        { _id: link.userId, 'password.version': link.passwordVersion },
        { $set: { password } },
        { session },
      );
      if (updated.matchedCount !== 1) {
        throw invalidResetLink();
      }
      await this.sessionsRepository.sessions.deleteMany({ userId: link.userId }, { session });
      return { ok: true, ...(link.inviteId && { inviteId: link.inviteId }) } as const;
    });
  }

  async signIn(request: Request, response: Response, input: z.infer<typeof passwordSignIn>) {
    await limitPasswordSignIn(this.rateLimitsRepository, request.ip, input.email);
    const user = await this.usersRepository.users.findOne(passwordIdentity(input.email));
    const valid = await matchesPassword(input.password, user?.password);
    if (!user?.password || !valid) {
      throw new ApiException(401, 'unauthenticated', 'The email or password is incorrect.');
    }
    await this.sessions.createSession(request, response, user._id, {
      passwordVersion: user.password.version,
    });
    return { ok: true } as const;
  }
}
