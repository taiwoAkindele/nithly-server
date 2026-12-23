import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { apiBase } from '@nithly/contracts';
import { ApiException } from '../../common/http.js';
import type { Config } from '../../config/config.js';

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
 * cookies). Dashboard requests arrive on the API's host: API_ORIGIN when it's set, otherwise
 * the dashboard's own, forwarded by its host. `request.hostname` honours X-Forwarded-Host only
 * from proxies named in TRUST_PROXY. Any other host name gets a 404, except the health checks
 * infrastructure uses.
 */
export const routeByHost =
  (config: Pick<Config, 'surfaces'>) =>
  (request: Request, response: Response, next: NextFunction) => {
    const { hostname } = request;
    if (request.path.startsWith(healthPrefix)) {
      response.locals['surface'] = 'dashboard';
      next();
      return;
    }
    if (hostname === config.surfaces.api.hostname) {
      response.locals['surface'] = 'dashboard';
      response.locals['offSurface'] = isPublicPath(request.path);
      next();
      return;
    }
    if (config.surfaces.public && hostname === config.surfaces.public.hostname) {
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

const allowedMethods = 'GET, HEAD, POST, PUT, PATCH, DELETE';

/**
 * CORS for the dashboard, when it calls the API on another origin (API_ORIGIN). Only the
 * dashboard's own origin (APP_ORIGIN, compared exactly) may read responses or send credentials;
 * for any other origin no CORS header is sent, so the browser withholds the response. This
 * grants reading, nothing more: writes still need that exact Origin (`originGuard`), and every
 * route its own session and permission checks. It runs before every check, so a refusal carries
 * the headers and the dashboard can read why.
 */
export const dashboardCors =
  (appOrigin: string) => (request: Request, response: Response, next: NextFunction) => {
    response.vary('Origin');
    const allowed = request.get('origin') === appOrigin;
    if (allowed) {
      response.setHeader('Access-Control-Allow-Origin', appOrigin);
      response.setHeader('Access-Control-Allow-Credentials', 'true');
      // The export file's name, which the dashboard reads for the download.
      response.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Request-ID');
    }
    const preflight = request.method === 'OPTIONS' && request.get('access-control-request-method');
    if (!preflight) {
      next();
      return;
    }
    if (!allowed) {
      next(new ApiException(403, 'forbidden', 'This request origin is not allowed.'));
      return;
    }
    response.vary('Access-Control-Request-Headers');
    response.setHeader('Access-Control-Allow-Methods', allowedMethods);
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    response.setHeader('Access-Control-Max-Age', '7200');
    response.status(204).end();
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
