import { Controller, Get, Module } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { apiBase } from '@nithly/contracts';
import type { Config } from './config.js';
import { ApiException } from './http.js';

/**
 * The API answers on two host names. The dashboard host serves the signed-in product; the
 * public host serves forms to anyone. Each request belongs to exactly one of them, decided
 * by host name, and each surface has its own middleware.
 */
export type Surface = 'dashboard' | 'public';

/** Paths that exist only on the public host. */
const publicPrefixes = ['/f/', `${apiBase}/public/`, '/assets/forms/'];
const healthPrefix = `${apiBase}/health/`;

export const isPublicPath = (path: string) =>
  publicPrefixes.some((prefix) => path.startsWith(prefix));

const notFound = () => new ApiException(404, 'not_found', 'This endpoint does not exist.');

export const surfaceOf = (response: Response) => response.locals['surface'] as Surface | undefined;

/**
 * Decides the surface from the host name (ports are ignored, as browsers ignore them for
 * cookies). `request.hostname` honours X-Forwarded-Host only from proxies named in
 * TRUST_PROXY. Any other host name gets a 404, except the health checks infrastructure uses.
 */
export const routeByHost =
  (config: Pick<Config, 'appOrigin' | 'publicOrigin'>) =>
  (request: Request, response: Response, next: NextFunction) => {
    const { hostname } = request;
    if (request.path.startsWith(healthPrefix)) {
      response.locals['surface'] = 'dashboard';
      next();
      return;
    }
    if (hostname === config.appOrigin.hostname) {
      response.locals['surface'] = 'dashboard';
      response.locals['offSurface'] = isPublicPath(request.path);
      next();
      return;
    }
    if (config.publicOrigin && hostname === config.publicOrigin.hostname) {
      response.locals['surface'] = 'public';
      // Public routes never authenticate. Drop any cookie so nothing can read one by mistake,
      // and never set one.
      delete request.headers.cookie;
      const setHeader = response.setHeader.bind(response);
      response.setHeader = (name: string, value: number | string | readonly string[]) =>
        name.toLowerCase() === 'set-cookie' ? response : setHeader(name, value);
      response.locals['offSurface'] = !isPublicPath(request.path);
      next();
      return;
    }
    next(notFound());
  };

/**
 * Refuses a path that belongs to the other surface. It runs after each surface's security
 * headers, so the 404 carries them.
 */
export const refuseOffSurface = (_request: Request, response: Response, next: NextFunction) => {
  next(response.locals['offSurface'] === true ? notFound() : undefined);
};

/** Applies middleware to one surface only. */
export const onSurface =
  (surface: Surface, middleware: RequestHandler): RequestHandler =>
  (request, response, next) => {
    if (surfaceOf(response) === surface) {
      void middleware(request, response, next);
      return;
    }
    next();
  };

/**
 * Writes on the public host must come from the public origin itself (the hosted page).
 * Routes that later accept other origins will say so explicitly.
 */
export const publicOriginGuard =
  (origin: string | undefined) => (request: Request, _response: Response, next: NextFunction) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method) || request.get('origin') === origin) {
      next();
      return;
    }
    next(new ApiException(403, 'forbidden', 'This request origin is not allowed.'));
  };

@Controller('public')
class PublicStatus {
  /** Lets deployment checks confirm the public host reaches this service. */
  @Get('status')
  status() {
    return { ok: true };
  }
}

@Module({ controllers: [PublicStatus] })
export class PublicHostModule {}
