import { SetMetadata } from '@nestjs/common';

export const PUBLIC_ROUTE = 'nithly:public-route';

/**
 * Marks a route, or every route of a controller, as reachable without signing in. Everything
 * else needs a dashboard session: the global guard refuses it otherwise. The reason is required
 * and is listed by the route-coverage test, so each public route is a deliberate, reviewed choice.
 */
export const Public = (reason: string) => SetMetadata(PUBLIC_ROUTE, reason);
