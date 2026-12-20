import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { apiBase, email, signIn } from '@nithly/contracts';
import type { CookieOptions, Request, Response } from 'express';
import type { ClientSession } from 'mongodb';
import * as oidc from 'openid-client';
import type { z } from 'zod';
import { Database, duplicateKey } from './database.js';
import { CONFIG, type Config } from './config.js';
import { ApiException, requestId, Validate } from './http.js';

export const token = () => randomBytes(32).toString('base64url');
export const tokenHash = (value: string) => createHash('sha256').update(value).digest('hex');
const validToken = /^[A-Za-z0-9_-]{43}$/;
type SessionAccount = { userId: string; inviteHash?: string; passwordVersion?: string };

const readCookie = (request: Request, name: string) => {
  const parts = (request.headers.cookie ?? '').split(';').map((part) => part.trim());
  const matches = parts.filter((part) => part.startsWith(`${name}=`));
  const value = matches[0]?.slice(name.length + 1);
  return matches.length === 1 && value && validToken.test(value) ? value : undefined;
};

@Injectable()
export class AuthService {
  private provider: Promise<oidc.Configuration> | undefined;
  private readonly sessionCookie: string;
  private readonly attemptCookie: string;
  private readonly cookieOptions: CookieOptions;

  constructor(
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
  ) {
    const secure = config.appOrigin.protocol === 'https:';
    this.sessionCookie = secure ? '__Host-nithly_session' : 'nithly_session';
    this.attemptCookie = secure ? '__Host-nithly_login' : 'nithly_login';
    this.cookieOptions = { secure, httpOnly: true, sameSite: 'lax', path: '/' };
  }

  private get callbackUrl() {
    return new URL(`${apiBase}/auth/callback`, this.config.appOrigin);
  }

  private getProvider() {
    const { issuer, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET } = this.config;
    if (!issuer || !OIDC_CLIENT_ID || !OIDC_CLIENT_SECRET) {
      return Promise.reject(new Error('OIDC is disabled.'));
    }
    this.provider ??= oidc
      .discovery(
        issuer,
        OIDC_CLIENT_ID,
        OIDC_CLIENT_SECRET,
        undefined,
        this.config.NODE_ENV === 'test' && issuer.protocol === 'http:'
          ? { execute: [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks] }
          : { execute: [oidc.enableNonRepudiationChecks] },
      )
      .catch((error: unknown) => {
        this.provider = undefined;
        throw error;
      });
    return this.provider;
  }

  private async limitSignIn(request: Request, response: Response) {
    const minute = Math.floor(Date.now() / 60_000);
    const rateId = tokenHash(`sign-in:${request.ip ?? 'unknown'}:${minute}`);
    const rate = await this.db.rateLimits.findOneAndUpdate(
      { _id: rateId },
      {
        $inc: { count: 1 },
        $setOnInsert: { expiresAt: new Date((minute + 2) * 60_000) },
      },
      { upsert: true, returnDocument: 'after' },
    );
    if (rate && rate.count > 60) {
      response.setHeader('Retry-After', '60');
      throw new ApiException(
        429,
        'rate_limited',
        'Too many sign-in attempts. Try again in a minute.',
      );
    }
  }

  async start(request: Request, response: Response, invite?: string) {
    await this.limitSignIn(request, response);
    const provider = await this.getProvider().catch(() => {
      throw new ApiException(
        503,
        'unavailable',
        'The identity provider is unavailable. Try again soon.',
      );
    });
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const binding = token();
    const duration = 10 * 60_000;
    const authorization = oidc.buildAuthorizationUrl(provider, {
      redirect_uri: this.callbackUrl.href,
      scope: 'openid email',
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      ...(invite ? { prompt: 'select_account' } : {}),
    });
    await this.db.signInAttempts.insertOne({
      _id: tokenHash(state),
      binding: tokenHash(binding),
      verifier,
      nonce,
      expiresAt: new Date(Date.now() + duration),
      ...(invite ? { inviteHash: tokenHash(invite) } : {}),
    });
    response.cookie(this.attemptCookie, binding, { ...this.cookieOptions, maxAge: duration });
    return { authorizationUrl: authorization.href };
  }

  async callback(request: Request, response: Response) {
    const binding = readCookie(request, this.attemptCookie);
    response.clearCookie(this.attemptCookie, this.cookieOptions);
    const callback = this.callbackUrl;
    const query = request.originalUrl.indexOf('?');
    if (query >= 0) {
      callback.search = request.originalUrl.slice(query);
    }
    const state = callback.searchParams.get('state');
    if (!state || !binding) {
      return response.redirect(303, '/sign-in?error=identity');
    }
    const attempt = await this.db.signInAttempts.findOneAndDelete({
      _id: tokenHash(state),
      binding: tokenHash(binding),
      expiresAt: { $gt: new Date() },
    });
    if (!attempt) {
      return response.redirect(303, '/sign-in?error=identity');
    }

    const claims = await this.getProvider()
      .then((provider) =>
        oidc.authorizationCodeGrant(provider, callback, {
          expectedState: state,
          expectedNonce: attempt.nonce,
          idTokenExpected: true,
          pkceCodeVerifier: attempt.verifier,
        }),
      )
      .then((tokens) => tokens.claims())
      .catch(() => undefined);
    const address = email.safeParse(claims?.email);
    if (!claims?.sub || claims.email_verified !== true || !address.success) {
      console.warn(JSON.stringify({ event: 'sign_in_rejected', requestId: requestId(response) }));
      return response.redirect(303, '/sign-in?error=identity');
    }

    const identity = { issuer: claims.iss, subject: claims.sub };
    const profile = {
      $setOnInsert: { _id: randomUUID() },
      $set: { email: address.data.toLowerCase(), emailVerifiedAt: new Date() },
    };
    let user;
    try {
      user = await this.db.users.findOneAndUpdate(identity, profile, {
        upsert: true,
        returnDocument: 'after',
      });
    } catch (error) {
      if (!duplicateKey(error)) {
        throw error;
      }
      user = await this.db.users.findOneAndUpdate(identity, profile, { returnDocument: 'after' });
    }
    if (!user) {
      throw new Error('Identity persistence failed.');
    }

    await this.createSession(request, response, user._id, {
      ...(attempt.inviteHash ? { inviteHash: attempt.inviteHash } : {}),
    });
    return response.redirect(303, attempt.inviteHash ? '/invitations/accept' : '/organizations');
  }

  async createSession(
    request: Request,
    response: Response,
    userId: string,
    attributes: Omit<SessionAccount, 'userId'>,
  ) {
    await this.createSessionFor(request, response, () =>
      Promise.resolve({ userId, ...attributes }),
    );
  }

  async createSessionFor<T extends SessionAccount>(
    request: Request,
    response: Response,
    resolveAccount: (session: ClientSession) => Promise<T>,
  ): Promise<T> {
    const sessionToken = token();
    const expiresAt = new Date(Date.now() + 12 * 60 * 60_000);
    const previous = readCookie(request, this.sessionCookie);
    const account = await this.db.transaction(async (session) => {
      const result = await resolveAccount(session);
      if (previous) {
        await this.db.sessions.deleteOne({ _id: tokenHash(previous) }, { session });
      }
      await this.db.sessions.insertOne(
        {
          _id: tokenHash(sessionToken),
          userId: result.userId,
          expiresAt,
          ...(result.inviteHash !== undefined && { inviteHash: result.inviteHash }),
          ...(result.passwordVersion !== undefined && { passwordVersion: result.passwordVersion }),
        },
        { session },
      );
      return result;
    });
    response.cookie(this.sessionCookie, sessionToken, {
      ...this.cookieOptions,
      expires: expiresAt,
    });
    return account;
  }

  async requireSession(request: Request) {
    const value = readCookie(request, this.sessionCookie);
    const session =
      value &&
      (await this.db.sessions.findOne({ _id: tokenHash(value), expiresAt: { $gt: new Date() } }));
    const user = session && (await this.db.users.findOne({ _id: session.userId }));
    if (!session || !user || session.passwordVersion !== user.password?.version) {
      throw new ApiException(401, 'unauthenticated', 'Sign in to continue.');
    }
    return { session, user };
  }

  async logout(request: Request, response: Response) {
    const value = readCookie(request, this.sessionCookie);
    if (value) {
      await this.db.sessions.deleteOne({ _id: tokenHash(value) });
    }
    response.clearCookie(this.sessionCookie, this.cookieOptions);
    response.clearCookie(this.attemptCookie, this.cookieOptions);
    return { ok: true } as const;
  }
}

@Controller()
class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('auth/start')
  @HttpCode(200)
  start(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body(new Validate(signIn)) body: z.infer<typeof signIn>,
  ) {
    return this.auth.start(request, response, body.invite);
  }

  @Get('auth/callback')
  async callback(@Req() request: Request, @Res() response: Response) {
    await this.auth.callback(request, response);
  }

  @Get('session')
  async session(@Req() request: Request) {
    const { session, user } = await this.auth.requireSession(request);
    return {
      user: { id: user._id, email: user.email },
      expiresAt: session.expiresAt.toISOString(),
      invitationPending: !!session.inviteHash,
    };
  }

  @Post('session/logout')
  @HttpCode(200)
  logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.auth.logout(request, response);
  }
}

@Module({ controllers: [AuthController], providers: [AuthService], exports: [AuthService] })
export class AuthModule {}
