import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { type User, UsersRepository } from '../../core/users.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { systemScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { hashPassword, passwordIdentity } from '../auth/password-credentials.js';
import { OrganizationsService } from './organizations.service.js';

/** The name that marks the verification workspace; the deployed browser tests check it. */
export const syntheticWorkspaceName = 'Nithly verification (synthetic)';
/** Fixed, so creating the workspace again finds the first one instead of making another. */
const operationId = '5e7e5e7e-5e7e-4e7e-8e7e-5e7e5e7e5e7e';

/**
 * Addresses that can never belong to a real person: the names reserved for testing and
 * documentation (RFC 2606, RFC 6761).
 */
export const isSyntheticEmail = (email: string) => {
  const domain = email.toLowerCase().split('@')[1] ?? '';
  return (
    /(^|\.)(test|example|invalid)$/.test(domain) || /(^|\.)example\.(com|net|org)$/.test(domain)
  );
};

export type SyntheticPeople = { owner: string; member: string; password: string };
export type SyntheticPlan = {
  owner: 'create' | 'exists';
  member: 'create' | 'exists';
  workspace: 'create' | 'exists';
  membership: 'create' | 'exists';
  workspaceId: string | null;
};

/**
 * The accounts and workspace the deployed browser tests sign in to: an owner and a member with
 * verified synthetic addresses, in one workspace marked by its name. Running it again changes
 * nothing that is already there. It never sends email: the member joins directly, where the
 * product would send an invitation.
 */
@Injectable()
export class SyntheticWorkspace {
  constructor(
    private readonly usersRepository: UsersRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly organizations: OrganizationsService,
    private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  private findUser(email: string) {
    return this.usersRepository.users.findOne(passwordIdentity(email));
  }

  /** A verified account with this password, created if missing; its password is set either way. */
  private async ensureUser(email: string, firstName: string, password: string) {
    const credential = await hashPassword(password);
    const now = new Date();
    const user = await this.usersRepository.users.findOneAndUpdate(
      passwordIdentity(email),
      {
        $set: { password: credential },
        $setOnInsert: {
          _id: randomUUID(),
          email,
          emailVerifiedAt: now,
          firstName,
          lastName: 'Synthetic',
        } satisfies Partial<User>,
      },
      { upsert: true, returnDocument: 'after' },
    );
    if (!user) {
      throw new Error('The synthetic account was not stored.');
    }
    return user;
  }

  private async findWorkspace(ownerId: string) {
    const workspaces = await this.organizations.list(ownerId);
    return (
      workspaces.find(({ name, role }) => name === syntheticWorkspaceName && role === 'owner') ??
      null
    );
  }

  /** What `ensure` would do, changing nothing. */
  async plan(people: SyntheticPeople): Promise<SyntheticPlan> {
    const [owner, member] = await Promise.all([
      this.findUser(people.owner),
      this.findUser(people.member),
    ]);
    const workspace = owner ? await this.findWorkspace(owner._id) : null;
    const membership =
      workspace && member
        ? await this.workspacesRepository.findMembership(workspace.id, member._id)
        : null;
    return {
      owner: owner ? 'exists' : 'create',
      member: member ? 'exists' : 'create',
      workspace: workspace ? 'exists' : 'create',
      membership: membership ? 'exists' : 'create',
      workspaceId: workspace?.id ?? null,
    };
  }

  async ensure(people: SyntheticPeople, request: string) {
    const owner = await this.ensureUser(people.owner, 'Owner', people.password);
    const member = await this.ensureUser(people.member, 'Member', people.password);
    const workspace = await this.organizations.create(
      owner._id,
      { name: syntheticWorkspaceName, operationId },
      request,
    );
    const scope = systemScope(workspace.id, 'support_tool');
    await this.db.transaction(async (session) => {
      const joined = await this.workspacesRepository.memberships(scope).updateOne(
        { userId: member._id },
        {
          $setOnInsert: { _id: randomUUID(), role: 'member', joinedAt: new Date() },
        },
        { upsert: true, session },
      );
      if (joined.upsertedCount === 1) {
        await this.audit.record(session, {
          scope: 'workspace',
          orgId: workspace.id,
          actorUserId: 'synthetic-fixtures',
          action: 'member.joined',
          resource: { type: 'membership', id: member._id },
          requestId: request,
          details: { synthetic: true },
        });
      }
    });
    return { workspaceId: workspace.id, ownerId: owner._id, memberId: member._id };
  }
}
