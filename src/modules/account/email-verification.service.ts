import { Inject, Injectable } from '@nestjs/common';
import { ApiException } from '../../common/http.js';
import { rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { CONFIG, type Config } from '../../config/config.js';
import { UsersRepository, type User } from '../../core/users.repository.js';
import { Database } from '../../database/database.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { token, tokenHash } from '../../platform/crypto/tokens.js';
import { Logger } from '../../platform/logging/logger.js';
import { MailDeliveryError, PasswordMail } from '../auth/password-mail.js';
import { SessionsRepository, type Session } from '../auth/sessions.repository.js';

const lifetime = 10 * 60_000;
const invalidLink = () =>
  new ApiException(
    422,
    'validation_failed',
    'This verification link is invalid, expired, or already used. Request a new link from Profile.',
  );

// A change of address or account invalidates the link, even if the token is still current.
const digestFor = (user: User, proof: string) =>
  tokenHash(`email-verification:${user._id}:${user.email}:${proof}`);

@Injectable()
export class EmailVerification {
  constructor(
    private readonly users: UsersRepository,
    private readonly sessions: SessionsRepository,
    private readonly limits: RateLimitsRepository,
    private readonly mail: PasswordMail,
    private readonly db: Database,
    private readonly audit: AuditService,
    private readonly logger: Logger,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async request(user: User, client: string | undefined, requestId: string) {
    this.mail.requireConfigured();
    await rateLimit(this.limits, 'verify-email:ip', client ?? 'unknown', 25, lifetime);
    await rateLimit(this.limits, 'verify-email:account', user._id, 3, lifetime);
    const proof = token();
    const digest = digestFor(user, proof);
    const saved = await this.users.users.updateOne(
      { _id: user._id, email: user.email, emailVerifiedAt: null },
      { $set: { emailVerification: { digest, expiresAt: new Date(Date.now() + lifetime) } } },
    );
    if (!saved.matchedCount) {
      throw new ApiException(
        409,
        'conflict',
        'Your account has changed. Reload Profile and try again.',
      );
    }

    const link = new URL('/verify-email', this.config.surfaces.app);
    link.hash = new URLSearchParams({ token: proof }).toString();
    try {
      await this.mail.sendVerificationLink(user.email, link.href);
    } catch (error) {
      // A failed send must never clear a newer request.
      await this.users.users.updateOne(
        { _id: user._id, 'emailVerification.digest': digest },
        { $unset: { emailVerification: true } },
      );
      if (!(error instanceof MailDeliveryError)) {
        throw error;
      }
      this.logger.warn({ event: 'verification_delivery_failed', requestId, ...error.logFields });
      throw new ApiException(
        503,
        'unavailable',
        'We couldn’t send the verification email. Try again later.',
      );
    }
    return { ok: true } as const;
  }

  async confirm(
    user: User,
    current: Session,
    proof: string,
    client: string | undefined,
    requestId: string,
  ) {
    await rateLimit(this.limits, 'confirm-email:ip', client ?? 'unknown', 40, lifetime);
    const digest = digestFor(user, proof);
    await this.db.transaction(async (session) => {
      const now = new Date();
      const active = await this.sessions.sessions.findOne(
        { _id: current._id, userId: user._id, expiresAt: { $gt: now } },
        { session, projection: { _id: 1 } },
      );
      if (!active) {
        throw new ApiException(401, 'unauthenticated', 'Sign in to continue.');
      }
      const updated = await this.users.users.updateOne(
        {
          _id: user._id,
          email: user.email,
          emailVerifiedAt: null,
          'emailVerification.digest': digest,
          'emailVerification.expiresAt': { $gt: now },
          'password.version': current.passwordVersion ?? { $exists: false },
        },
        { $set: { emailVerifiedAt: now }, $unset: { emailVerification: true } },
        { session },
      );
      if (!updated.matchedCount) {
        throw invalidLink();
      }
      await this.audit.record(session, {
        scope: 'account',
        actorUserId: user._id,
        action: 'account.email_verified',
        resource: { type: 'account', id: user._id },
        requestId,
      });
    });
    return { ok: true } as const;
  }
}
