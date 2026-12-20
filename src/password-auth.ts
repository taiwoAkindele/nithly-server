import { createHmac, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  confirmPasswordReset,
  confirmRegistrationLink,
  passwordSignIn,
  requestPasswordReset,
  requestRegistrationLink,
} from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { AuthModule, AuthService, token, tokenHash } from './auth.js';
import { CONFIG, type Config } from './config.js';
import { Database, duplicateKey } from './database.js';
import { ApiException, requestId, Validate } from './http.js';
import { hashPassword, matchesPassword } from './password-credentials.js';
import { MailDeliveryError, PasswordMail } from './password-mail.js';

type Register = z.infer<typeof requestRegistrationLink>;
type ResetRequest = z.infer<typeof requestPasswordReset>;
type ResetConfirmation = z.infer<typeof confirmPasswordReset>;
const passwordIdentity = (email: string) => ({ issuer: 'urn:nithly:password', subject: email });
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
class PasswordAuth {
  constructor(
    private readonly database: Database,
    private readonly mail: PasswordMail,
    private readonly sessions: AuthService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  private async rateLimit(action: string, key: string, maximum: number, interval: number) {
    const window = Math.floor(Date.now() / interval);
    const filter = { _id: tokenHash(`${action}:${key}:${window}`) };
    const update = {
      $inc: { count: 1 },
      $setOnInsert: { expiresAt: new Date((window + 2) * interval) },
    };

    let counter;
    try {
      counter = await this.database.rateLimits.findOneAndUpdate(filter, update, {
        upsert: true,
        returnDocument: 'after',
      });
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
      counter = await this.database.rateLimits.findOneAndUpdate(filter, update, {
        returnDocument: 'after',
      });
    }
    if (!counter || counter.count > maximum) {
      throw new ApiException(
        429,
        'rate_limited',
        'Too many attempts. Wait a few minutes and try again.',
      );
    }
  }

  private async deliverRegistrationLink(input: Register) {
    const { email, inviteId } = input;
    const proof = token();
    const digest = tokenHash(proof);
    const key = tokenHash(email);
    const now = Date.now();
    try {
      await this.database.registrationLinks.updateOne(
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
      const account = await this.database.users.findOne(passwordIdentity(email));
      if (account) {
        const link = new URL('/sign-in', this.config.appOrigin);
        if (inviteId) {
          link.searchParams.set('invite', inviteId);
        }
        await this.mail.sendExistingAccountSignIn(email, link.href);
      } else {
        const link = new URL('/sign-up/complete', this.config.appOrigin);
        link.hash = new URLSearchParams({ token: proof }).toString();
        await this.mail.sendRegistrationLink(email, link.href);
      }
    } catch (error) {
      await this.database.registrationLinks.deleteOne({ _id: key, tokenHash: digest });
      throw error;
    }
  }

  async requestRegistration(request: Request, response: Response, input: Register) {
    this.mail.requireConfigured();
    await this.rateLimit('code:registration:ip', request.ip ?? 'unknown', 25, linkLifetime);
    await this.rateLimit('code:registration:email', input.email, 3, linkLifetime);
    try {
      await this.deliverRegistrationLink(input);
    } catch (error) {
      if (!(error instanceof MailDeliveryError)) {
        throw error;
      }
      console.warn(
        JSON.stringify({
          event: 'account_link_delivery_failed',
          requestId: requestId(response),
          ...error.details,
        }),
      );
      throw new ApiException(
        503,
        'unavailable',
        'We couldn’t send the sign-up email. Try again in a few minutes.',
      );
    }
    return { ok: true } as const;
  }

  async confirmRegistration(request: Request, input: z.infer<typeof confirmRegistrationLink>) {
    await this.rateLimit('confirm:registration:ip', request.ip ?? 'unknown', 40, linkLifetime);
    const digest = tokenHash(input.token);
    if (
      !(await this.database.registrationLinks.findOne({
        tokenHash: digest,
        expiresAt: { $gt: new Date() },
      }))
    ) {
      throw invalidRegistration();
    }

    const password = await hashPassword(input.password);
    try {
      return await this.database.transaction(async (session) => {
        const link = await this.database.registrationLinks.findOneAndDelete(
          { tokenHash: digest, expiresAt: { $gt: new Date() } },
          { session },
        );
        if (!link) {
          throw invalidRegistration();
        }
        await this.database.users.insertOne(
          {
            _id: randomUUID(),
            ...passwordIdentity(link.email),
            email: link.email,
            password,
          },
          { session },
        );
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
    const existing = await this.database.users.findOne(passwordIdentity(email));
    if (!existing?.password) {
      return;
    }

    const proof = token();
    const key = tokenHash(`reset:${email}`);
    const digest = resetLinkDigest(secret, proof);
    const now = new Date();
    try {
      await this.database.passwordResets.updateOne(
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

    const link = new URL('/forgot-password/complete', this.config.appOrigin);
    link.hash = new URLSearchParams({ token: proof }).toString();
    try {
      await this.mail.sendResetLink(email, link.href);
    } catch (error) {
      await this.database.passwordResets.deleteOne({ _id: key, digest });
      throw error;
    }
  }

  async requestReset(request: Request, response: Response, input: ResetRequest) {
    const { secret } = this.mail.requireConfigured();
    await this.rateLimit('code:reset:ip', request.ip ?? 'unknown', 25, linkLifetime);
    await this.rateLimit('code:reset:email', input.email, 3, linkLifetime);
    const id = requestId(response);
    // Respond independently of account lookup and delivery to avoid exposing account existence.
    void this.deliverResetLink(input, secret).catch((error: unknown) => {
      console.warn(
        JSON.stringify({
          event: 'password_reset_delivery_failed',
          requestId: id,
          ...(error instanceof MailDeliveryError && error.details),
        }),
      );
    });
    return { ok: true } as const;
  }

  async confirmReset(request: Request, input: ResetConfirmation) {
    const { secret } = this.mail.requireConfigured();
    await this.rateLimit('confirm:reset:ip', request.ip ?? 'unknown', 40, linkLifetime);
    const digest = resetLinkDigest(secret, input.token);
    const candidate = await this.database.passwordResets.findOne({
      digest,
      expiresAt: { $gt: new Date() },
    });
    if (!candidate?.userId || !candidate.passwordVersion) {
      throw invalidResetLink();
    }

    const password = await hashPassword(input.password);
    return this.database.transaction(async (session) => {
      const link = await this.database.passwordResets.findOneAndDelete(
        { _id: candidate._id, digest, expiresAt: { $gt: new Date() } },
        { session },
      );
      if (!link?.userId || !link.passwordVersion) {
        throw invalidResetLink();
      }
      const updated = await this.database.users.updateOne(
        { _id: link.userId, 'password.version': link.passwordVersion },
        { $set: { password } },
        { session },
      );
      if (updated.matchedCount !== 1) {
        throw invalidResetLink();
      }
      await this.database.sessions.deleteMany({ userId: link.userId }, { session });
      return { ok: true, ...(link.inviteId && { inviteId: link.inviteId }) } as const;
    });
  }

  async signIn(request: Request, response: Response, input: z.infer<typeof passwordSignIn>) {
    await this.rateLimit('password-login:ip', request.ip ?? 'unknown', 40, 5 * 60_000);
    await this.rateLimit('password-login:email', input.email, 10, 5 * 60_000);
    const user = await this.database.users.findOne(passwordIdentity(input.email));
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

@Controller('auth/password')
class PasswordController {
  constructor(private readonly auth: PasswordAuth) {}

  @Post('sign-in')
  @HttpCode(200)
  signIn(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(passwordSignIn)) body: z.infer<typeof passwordSignIn>,
  ) {
    return this.auth.signIn(request, response, body);
  }

  @Post('registration')
  @HttpCode(202)
  startRegistration(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(requestRegistrationLink)) body: Register,
  ) {
    return this.auth.requestRegistration(request, response, body);
  }

  @Post('registration/confirm')
  @HttpCode(200)
  confirmRegistration(
    @Req() request: Request,
    @Body(new Validate(confirmRegistrationLink)) body: z.infer<typeof confirmRegistrationLink>,
  ) {
    return this.auth.confirmRegistration(request, body);
  }

  @Post('reset')
  @HttpCode(202)
  startReset(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(requestPasswordReset)) body: ResetRequest,
  ) {
    return this.auth.requestReset(request, response, body);
  }

  @Post('reset/confirm')
  @HttpCode(200)
  confirmReset(
    @Req() request: Request,
    @Body(new Validate(confirmPasswordReset)) body: ResetConfirmation,
  ) {
    return this.auth.confirmReset(request, body);
  }
}

@Module({
  imports: [AuthModule],
  controllers: [PasswordController],
  providers: [PasswordAuth, PasswordMail],
})
export class PasswordAuthModule {}
