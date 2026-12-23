import { ModulesContainer } from '@nestjs/core';
import { PUBLIC_ROUTE } from '../dist/platform/access/public.decorator.js';

const methods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];
const join = (...parts) =>
  `/${parts
    .flatMap((part) => (Array.isArray(part) ? part : [part]))
    .map((part) => String(part ?? '').replace(/^\/|\/$/g, ''))
    .filter(Boolean)
    .join('/')}`;

/** Every controller route: its method, full path, and the reason it is public, if it is. */
export const routesOf = (app) => {
  const routes = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype;
      const base = Reflect.getMetadata('path', controller);
      for (const key of Object.getOwnPropertyNames(controller.prototype)) {
        if (key === 'constructor') {
          continue;
        }
        const handler = controller.prototype[key];
        const path = typeof handler === 'function' && Reflect.getMetadata('path', handler);
        if (path === undefined || path === false) {
          continue;
        }
        routes.push({
          method: methods[Reflect.getMetadata('method', handler)],
          path: join('api/v1', base, path),
          reason:
            Reflect.getMetadata(PUBLIC_ROUTE, handler) ??
            Reflect.getMetadata(PUBLIC_ROUTE, controller),
        });
      }
    }
  }
  return routes;
};
