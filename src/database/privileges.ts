import type { Db } from 'mongodb';

type Privilege = {
  resource: { db?: string; collection?: string; cluster?: true; anyResource?: true };
  actions: string[];
};

/** Actions that change data or structure. */
const writes = new Set([
  'insert',
  'update',
  'remove',
  'createCollection',
  'createIndex',
  'dropCollection',
  'dropDatabase',
  'dropIndex',
  'renameCollectionSameDB',
  'collMod',
]);
/** Actions that manage people and their roles. */
const userAdministration = new Set([
  'createUser',
  'dropUser',
  'grantRole',
  'revokeRole',
  'createRole',
  'dropRole',
  'updateUser',
  'changePassword',
  'changeCustomData',
]);
/** Cluster actions an application never needs. */
const clusterAdministration = new Set([
  'shutdown',
  'replSetConfigure',
  'replSetReconfig',
  'addShard',
  'removeShard',
  'setParameter',
  'setFeatureCompatibilityVersion',
  'fsync',
  'killop',
  'killAnyCursor',
  'dropConnections',
  'enableSharding',
  'impersonate',
]);
const internalDatabases = new Set(['admin', 'local', 'config']);

export type PrivilegeFinding =
  | 'no_authentication'
  | 'any_resource'
  | 'every_database'
  | 'other_databases'
  | 'user_administration'
  | 'cluster_administration';

/**
 * Reviews what the connection's user can actually do (its effective privileges, whatever roles
 * grant them), against what the application needs: reading and writing its own database. Returns
 * the broader powers it found; an empty list means none. Reading privileges needs no extra rights.
 */
export const reviewPrivileges = async (db: Db): Promise<PrivilegeFinding[]> => {
  const status = await db.command({ connectionStatus: 1, showPrivileges: true });
  const info = (status['authInfo'] ?? {}) as {
    authenticatedUsers?: unknown[];
    authenticatedUserPrivileges?: Privilege[];
  };
  const findings = new Set<PrivilegeFinding>();
  if (!info.authenticatedUsers?.length) {
    // Without authentication, anyone who can reach the server can do anything.
    findings.add('no_authentication');
  }
  for (const { resource, actions } of info.authenticatedUserPrivileges ?? []) {
    if (actions.some((action) => userAdministration.has(action))) {
      findings.add('user_administration');
    }
    if (resource.anyResource) {
      findings.add('any_resource');
      continue;
    }
    if (resource.cluster) {
      if (actions.some((action) => clusterAdministration.has(action))) {
        findings.add('cluster_administration');
      }
      continue;
    }
    const writesHere = actions.some((action) => writes.has(action));
    if (resource.db === '' && writesHere) {
      findings.add('every_database');
    } else if (
      resource.db !== undefined &&
      resource.db !== db.databaseName &&
      !internalDatabases.has(resource.db) &&
      writesHere
    ) {
      findings.add('other_databases');
    }
  }
  return [...findings];
};
