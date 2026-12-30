import { Injectable } from '@nestjs/common';
import { effectivePermissions, type Permission } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { ApiException } from '../../common/http.js';
import {
  type MemberAccess,
  roleOf,
  WorkspacesRepository,
} from '../../core/workspaces.repository.js';
import { WorkspaceScope } from './scopes.js';

/** The workspace's existence is not revealed to people outside it. */
export const missingWorkspace = () => new ApiException(404, 'not_found', 'Organization not found.');

const refusals: Record<Permission, string> = {
  'workspace.read': 'You don’t have access to this workspace.',
  'workspace.update': 'You don’t have permission to change this workspace’s settings.',
  'members.read': 'You don’t have permission to see this workspace’s members.',
  'members.invite': 'You don’t have permission to invite people to this workspace.',
  'members.remove': 'You don’t have permission to remove members from this workspace.',
  'members.access': 'You don’t have permission to change what members can do.',
  'members.roles': 'You don’t have permission to change who is an administrator.',
  'invitations.read': 'You don’t have permission to see this workspace’s invitations.',
  'invitations.manage': 'You don’t have permission to manage this workspace’s invitations.',
  'websites.read': 'You don’t have permission to see this workspace’s websites.',
  'websites.create': 'You don’t have permission to add websites to this workspace.',
  'websites.update': 'You don’t have permission to change this website.',
  'websites.verify': 'You don’t have permission to verify this website’s domain.',
  'websites.lifecycle':
    'You don’t have permission to archive, restore or release this website’s domain.',
  'forms.read': 'You don’t have permission to see this workspace’s forms.',
  'integrations.manage': 'You don’t have permission to manage API keys.',
  'forms.manage': 'You don’t have permission to change this workspace’s forms.',
  'submissions.read': 'You don’t have permission to see form responses.',
  'submissions.manage': 'You don’t have permission to change form responses.',
  'submissions.export': 'You don’t have permission to export form responses.',
  'submissions.delete': 'You don’t have permission to delete form responses.',
  'privacy.read': 'You don’t have permission to see this workspace’s privacy settings.',
  'privacy.manage': 'You don’t have permission to change this workspace’s privacy settings.',
  'reports.read': 'You don’t have permission to see this workspace’s reports.',
  'contacts.read': 'You don’t have permission to see contacts.',
  'contacts.create': 'You don’t have permission to add contacts.',
  'contacts.edit': 'You don’t have permission to change contacts.',
  'contacts.assign': 'You don’t have permission to assign contacts.',
  'contacts.import': 'You don’t have permission to import contacts.',
  'contacts.export': 'You don’t have permission to export contacts.',
  'contacts.delete': 'You don’t have permission to delete contacts.',
  'contacts.settings': 'You don’t have permission to manage contact tags, views and settings.',
  'campaigns.read': 'You don’t have permission to see campaigns.',
  'campaigns.manage': 'You don’t have permission to change campaigns.',
  'campaigns.budget.read': 'You don’t have permission to see campaign budgets.',
  'campaigns.budget.manage': 'You don’t have permission to change campaign budgets.',
  'automation.read': 'You don’t have permission to see workflows.',
  'automation.manage': 'You don’t have permission to change workflows.',
  'automation.publish': 'You don’t have permission to turn workflows on or publish them.',
};

/** What a membership may do: its role's permissions, and its own access where it was set. */
export const permissionsFor = (membership: MemberAccess) =>
  effectivePermissions(roleOf(membership), membership);

export const allows = (membership: MemberAccess, permission: Permission) =>
  permissionsFor(membership).includes(permission);

type Check = { session?: ClientSession; lock?: false } | { session: ClientSession; lock: true };

/**
 * The one place workspace permissions are decided, and the only issuer of member scopes. Deny by
 * default: no membership is a 404, a membership without the permission is a 403. The scope it
 * returns is what repositories of workspace data require, so a query can only reach the workspace
 * whose membership and permission were just confirmed.
 */
@Injectable()
export class AccessService {
  constructor(private readonly workspacesRepository: WorkspacesRepository) {}

  /**
   * With `lock`, the check writes the caller's membership inside the transaction. A role change
   * or removal committed at the same time then conflicts, so the write never runs on stale
   * authority: MongoDB retries the transaction and the check sees the new state.
   */
  async require(orgId: string, userId: string, permission: Permission, check: Check = {}) {
    const membership = check.lock
      ? await this.workspacesRepository.lockMembership(orgId, userId, check.session)
      : await this.workspacesRepository.findMembership(orgId, userId, check.session);
    if (!membership) {
      throw missingWorkspace();
    }
    if (!allows(membership, permission)) {
      throw new ApiException(403, 'forbidden', refusals[permission]);
    }
    return WorkspaceScope.forMember(membership);
  }

  /** The caller's scope, or null. For reads that degrade quietly instead of failing. */
  async find(orgId: string, userId: string, session?: ClientSession) {
    const membership = await this.workspacesRepository.findMembership(orgId, userId, session);
    return membership && WorkspaceScope.forMember(membership);
  }
}
