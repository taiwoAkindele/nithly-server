import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { Body, Controller, HttpCode, Injectable, Module, Post, Req, Res } from '@nestjs/common';
import { confirmPasswordCode, passwordSignIn, requestPasswordCode } from '@nithly/contracts';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { AuthModule, AuthService, tokenHash } from './auth.js';
import { Database, duplicateKey } from './database.js';
import { ApiException, Validate } from './http.js';
import { hashPassword, matchesPassword } from './password-credentials.js';
import { PasswordMail, type PasswordCodePurpose } from './password-mail.js';

type Confirm = z.infer<typeof confirmPasswordCode>;
const passwordIdentity = (email: string) => ({ issuer: 'urn:nithly:password', subject: email });
const codeKey = (purpose: PasswordCodePurpose, email: string) => tokenHash(`${purpose}:${email}`);
const codeDigest = (secret: string, key: string, code: string) =>
  createHmac('sha256', Buffer.from(secret, 'hex')).update(`${key}:${code}`).digest('hex');
const invalidCode = () =>
  new ApiException(
    422,
    'validation_failed',
    'That code is invalid or expired. Request a new code and try again.',
  );
const codeLifetime = 10 * 60_000;
const maxCodeAttempts = 5;

@Injectable()
class PasswordAuth {
  constructor(
    private readonly database: Database,
    private readonly mail: PasswordMail,
    private readonly sessions: AuthService,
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

  private async deliverCode(email: string, purpose: PasswordCodePurpose, secret: string) {
    const existing = await this.database.users.findOne(passwordIdentity(email));
    if (purpose === 'registration' ? !!existing : !existing?.password) {
      return;
    }

    const code = String(randomInt(10_000_000_000)).padStart(10, '0');
    const key = codeKey(purpose, email);
    const digest = codeDigest(secret, key, code);
    const now = new Date();
    try {
      await this.database.passwordCodes.updateOne(
        { _id: key, refreshAfter: { $lte: now } },
        {
          $set: {
            digest,
            attempts: 0,
            expiresAt: new Date(now.getTime() + codeLifetime),
            refreshAfter: new Date(now.getTime() + 60_000),
            ...(existing?.password ? { passwordVersion: existing.password.version } : {}),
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

    try {
      await this.mail.sendCode(email, purpose, code);
    } catch (error) {
      await this.database.passwordCodes.deleteOne({ _id: key, digest });
      throw error;
    }
  }

  async requestCode(request: Request, email: string, purpose: PasswordCodePurpose) {
    const { secret } = this.mail.requireConfigured();
    await this.rateLimit(`code:${purpose}:ip`, request.ip ?? 'unknown', 25, 10 * 60_000);
    await this.rateLimit(`code:${purpose}:email`, email, 3, 10 * 60_000);
    // Respond independently of account lookup and delivery to avoid exposing account existence.
    void this.deliverCode(email, purpose, secret).catch(() => {
      console.warn(JSON.stringify({ event: 'account_code_delivery_failed', purpose }));
    });
    return { ok: true } as const;
  }

  async confirmCode(request: Request, input: Confirm, purpose: PasswordCodePurpose) {
    const { secret } = this.mail.requireConfigured();
    await this.rateLimit(`confirm:${purpose}:ip`, request.ip ?? 'unknown', 40, 10 * 60_000);
    const key = codeKey(purpose, input.email);
    const digest = codeDigest(secret, key, input.code);
    const usable = { _id: key, attempts: { $lt: maxCodeAttempts }, expiresAt: { $gt: new Date() } };
    const candidate = await this.database.passwordCodes.findOne({ ...usable, digest });
    if (!candidate) {
      await this.database.passwordCodes.updateOne(
        { ...usable, digest: { $ne: digest } },
        { $inc: { attempts: 1 } },
      );
      throw invalidCode();
    }

    const password = await hashPassword(input.password);
    const identity = passwordIdentity(input.email);
    try {
      await this.database.transaction(async (session) => {
        const code = await this.database.passwordCodes.findOneAndDelete(
          { ...usable, digest, expiresAt: { $gt: new Date() } },
          { session },
        );
        if (!code) {
          throw invalidCode();
        }

        if (purpose === 'registration') {
          await this.database.users.insertOne(
            {
              _id: randomUUID(),
              ...identity,
              email: input.email,
              password,
            },
            { session },
          );
          return;
        }

        if (!code.passwordVersion) {
          throw invalidCode();
        }
        const user = await this.database.users.findOneAndUpdate(
          { ...identity, 'password.version': code.passwordVersion },
          { $set: { password } },
          { session, returnDocument: 'after' },
        );
        if (!user) {
          throw invalidCode();
        }
        await this.database.sessions.deleteMany({ userId: user._id }, { session });
      });
    } catch (error) {
      if (duplicateKey(error)) {
        throw invalidCode();
      }
      throw error;
    }
    return { ok: true } as const;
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
    @Body(new Validate(requestPasswordCode)) body: z.infer<typeof requestPasswordCode>,
  ) {
    return this.auth.requestCode(request, body.email, 'registration');
  }

  @Post('registration/confirm')
  @HttpCode(200)
  confirmRegistration(
    @Req() request: Request,
    @Body(new Validate(confirmPasswordCode)) body: Confirm,
  ) {
    return this.auth.confirmCode(request, body, 'registration');
  }

  @Post('reset')
  @HttpCode(202)
  startReset(
    @Req() request: Request,
    @Body(new Validate(requestPasswordCode)) body: z.infer<typeof requestPasswordCode>,
  ) {
    return this.auth.requestCode(request, body.email, 'reset');
  }

  @Post('reset/confirm')
  @HttpCode(200)
  confirmReset(@Req() request: Request, @Body(new Validate(confirmPasswordCode)) body: Confirm) {
    return this.auth.confirmCode(request, body, 'reset');
  }
}

@Module({
  imports: [AuthModule],
  controllers: [PasswordController],
  providers: [PasswordAuth, PasswordMail],
})
export class PasswordAuthModule {}
