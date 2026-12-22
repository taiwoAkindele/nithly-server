import {
  createParamDecorator,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.service.js';

type SignedIn = Awaited<ReturnType<AuthService['requireSession']>>;

/** Who signed in, by request: set by the guard, read by the decorators below. */
const signedIn = new WeakMap<Request, SignedIn>();

/**
 * Requires a valid dashboard session before the handler runs, and answers 401 otherwise. It runs
 * before body and parameter validation, so a signed-out caller learns nothing about its input.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<Request>();
    signedIn.set(request, await this.auth.requireSession(request));
    return true;
  }
}

const read = (context: ExecutionContext) => {
  const value = signedIn.get(context.switchToHttp().getRequest<Request>());
  if (!value) {
    throw new Error('This handler needs @UseGuards(SessionGuard).');
  }
  return value;
};

/** The signed-in user, on a handler guarded by SessionGuard. */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => read(context).user,
);

/** The signed-in session, on a handler guarded by SessionGuard. */
export const CurrentSession = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => read(context).session,
);
