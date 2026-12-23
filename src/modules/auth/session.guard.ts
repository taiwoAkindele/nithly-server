import {
  createParamDecorator,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { PUBLIC_ROUTE } from '../../platform/access/public.decorator.js';
import { AuthService } from './auth.service.js';

type SignedIn = Awaited<ReturnType<AuthService['requireSession']>>;

/**
 * Who made the request. Only signed-in users exist today; another kind (a scoped API key) would
 * be added here without changing the controllers that read the current user.
 */
export type Principal = { kind: 'user' } & SignedIn;

/** Who signed in, by request: set by the guard, read by the decorators below. */
const principals = new WeakMap<Request, Principal>();

/**
 * Applied to every route (it's the application's global guard): a route needs a valid dashboard
 * session unless it is marked @Public, and answers 401 otherwise. It runs before body and
 * parameter validation, so a signed-out caller learns nothing about its input. Authorization
 * (membership and permission) is decided afterwards, per resource, by AccessService.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext) {
    const reason = this.reflector.getAllAndOverride<string | undefined>(PUBLIC_ROUTE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (reason) {
      return true;
    }
    const request = context.switchToHttp().getRequest<Request>();
    principals.set(request, { kind: 'user', ...(await this.auth.requireSession(request)) });
    return true;
  }
}

const read = (context: ExecutionContext) => {
  const value = principals.get(context.switchToHttp().getRequest<Request>());
  if (!value) {
    throw new Error('This handler is public: it has no signed-in user.');
  }
  return value;
};

/** The signed-in user, on any route that isn't @Public. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => read(context).user,
);

/** The signed-in session, on any route that isn't @Public. */
export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => read(context).session,
);
