import { Injectable } from '@nestjs/common';
import type { Permission } from '@nithly/contracts';
import { UsersRepository } from '../../core/users.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { allows } from './access.service.js';
import type { WorkspaceScope } from './scopes.js';

export type Person = { id: string; name: string | null; email: string };

/** Members as pages name them, and which of them may do something. */
@Injectable()
export class People {
  constructor(
    private readonly usersRepository: UsersRepository,
    private readonly workspacesRepository: WorkspacesRepository,
  ) {}

  /** Looks people up once, and answers for each identifier: the person, or null. */
  async find(userIds: Iterable<string | undefined>) {
    const ids = [...new Set(userIds)].filter((id) => id !== undefined);
    const users =
      ids.length === 0
        ? []
        : await this.usersRepository.users
            .find({ _id: { $in: ids } }, { projection: { email: 1, firstName: 1, lastName: 1 } })
            .toArray();
    const found = new Map(
      users.map(({ _id, email, firstName, lastName }): [string, Person] => [
        _id,
        { id: _id, name: [firstName, lastName].filter(Boolean).join(' ').trim() || null, email },
      ]),
    );
    return (userId: string | undefined) => (userId && found.get(userId)) || null;
  }

  /** Members with a permission, by name. */
  async who(scope: WorkspaceScope, permission: Permission): Promise<Person[]> {
    const members = (
      await this.workspacesRepository.memberships(scope).find({}, { limit: 1_000 }).toArray()
    ).filter((membership) => allows(membership, permission));
    const person = await this.find(members.map(({ userId }) => userId));
    return members
      .flatMap(({ userId }) => person(userId) ?? [])
      .sort((one, other) => (one.name ?? one.email).localeCompare(other.name ?? other.email));
  }
}
