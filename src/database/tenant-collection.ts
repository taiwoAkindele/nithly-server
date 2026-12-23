import type { Collection, Document } from 'mongodb';
import {
  CrossTenantScope,
  ScopeViolation,
  type WorkspaceScope,
} from '../platform/access/scopes.js';

/**
 * Collections of workspace data, as repositories hand them out: every read, write and delete is
 * limited to the scope's workspace by the collection itself. A filter that names another
 * workspace, or a document stamped with one, is refused as a defect (ScopeViolation).
 *
 * The methods keep the driver's own signatures, so queries read as they always did; the only
 * difference is that the workspace filter can't be left out.
 */
export type TenantCollection<T extends Document> = Pick<
  Collection<T>,
  | 'find'
  | 'findOne'
  | 'countDocuments'
  | 'distinct'
  | 'updateOne'
  | 'updateMany'
  | 'replaceOne'
  | 'deleteOne'
  | 'deleteMany'
  | 'findOneAndUpdate'
  | 'findOneAndDelete'
  | 'findOneAndReplace'
  | 'insertOne'
  | 'insertMany'
  | 'aggregate'
  | 'collectionName'
>;

/** Where each method takes its filter and its options. */
const filterAt: Record<string, number> = {
  find: 0,
  findOne: 0,
  countDocuments: 0,
  distinct: 1,
  updateOne: 0,
  updateMany: 0,
  replaceOne: 0,
  deleteOne: 0,
  deleteMany: 0,
  findOneAndUpdate: 0,
  findOneAndDelete: 0,
  findOneAndReplace: 0,
};
const optionsAt: Record<string, number> = {
  find: 1,
  findOne: 1,
  countDocuments: 1,
  distinct: 2,
  updateOne: 2,
  updateMany: 2,
  replaceOne: 2,
  deleteOne: 1,
  deleteMany: 1,
  findOneAndUpdate: 2,
  findOneAndDelete: 1,
  findOneAndReplace: 2,
  insertOne: 1,
  insertMany: 1,
  aggregate: 1,
};

/** The field that names a document's workspace: `orgId`, or `_id` for the workspace itself. */
export type TenantKey = 'orgId' | '_id';

const limit = (filter: unknown, key: TenantKey, orgId: string) => {
  const given = (filter ?? {}) as Record<string, unknown>;
  if (given[key] === undefined) {
    return { ...given, [key]: orgId };
  }
  if (given[key] !== orgId) {
    throw new ScopeViolation();
  }
  return given;
};

const stamp = (document: unknown, key: TenantKey, orgId: string) => {
  if ((document as Record<string, unknown> | null)?.[key] !== orgId) {
    throw new ScopeViolation();
  }
  return document;
};

/** One workspace's documents in a collection. */
export const scoped = <T extends Document>(
  collection: Collection<T>,
  scope: WorkspaceScope,
  key: TenantKey = 'orgId',
): TenantCollection<T> =>
  new Proxy(collection, {
    get(target, property, receiver) {
      if (property === 'collectionName') {
        return target.collectionName;
      }
      const name = String(property);
      const method = Reflect.get(target, property, receiver) as unknown;
      if (typeof method !== 'function' || !(name in optionsAt)) {
        if (typeof method === 'function') {
          // Anything else (bulk writes, index management) isn't for scoped use.
          return () => {
            throw new Error(`${name} is not available on workspace-scoped collections.`);
          };
        }
        return method;
      }
      return (...args: unknown[]) => {
        const filterIndex = filterAt[name];
        if (filterIndex !== undefined) {
          args[filterIndex] = limit(args[filterIndex], key, scope.orgId);
        } else if (name === 'insertOne') {
          stamp(args[0], key, scope.orgId);
        } else if (name === 'insertMany') {
          for (const document of args[0] as unknown[]) {
            stamp(document, key, scope.orgId);
          }
        } else if (name === 'aggregate') {
          args[0] = [{ $match: { [key]: scope.orgId } }, ...(args[0] as unknown[])];
        }
        return (method as (...values: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as unknown as TenantCollection<T>;

/**
 * A collection across workspaces, for a reviewed reason. Every command carries the reason as its
 * MongoDB comment, so it shows in the server's logs and profiler, and the test monitor can tell a
 * deliberate cross-tenant query from a forgotten filter.
 */
export const acrossTenants = <T extends Document>(
  collection: Collection<T>,
  scope: CrossTenantScope,
): TenantCollection<T> =>
  new Proxy(collection, {
    get(target, property, receiver) {
      const name = String(property);
      const method = Reflect.get(target, property, receiver) as unknown;
      const index = optionsAt[name];
      if (typeof method !== 'function' || index === undefined) {
        return method;
      }
      return (...args: unknown[]) => {
        while (args.length < index) {
          args.push(undefined);
        }
        args[index] = {
          ...(args[index] as object | undefined),
          comment: `cross-tenant:${scope.reason}`,
        };
        if (name === 'distinct' && args[1] === undefined) {
          args[1] = {};
        }
        return (method as (...values: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as unknown as TenantCollection<T>;

export type Scope = WorkspaceScope | CrossTenantScope;

/**
 * A repository's tenant collection for a scope: one workspace's documents, or every workspace's
 * for a reviewed cross-tenant reason.
 */
export const tenant = <T extends Document>(
  collection: Collection<T>,
  scope: Scope,
  key: TenantKey = 'orgId',
): TenantCollection<T> =>
  scope instanceof CrossTenantScope
    ? acrossTenants(collection, scope)
    : scoped(collection, scope, key);
