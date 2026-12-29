import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { tokenHash } from '../../platform/crypto/tokens.js';
import { type Suppression, SuppressionsRepository } from './suppressions.repository.js';

/** The digest that stands for one address in one workspace. */
export const suppressionId = (orgId: string, email: string) =>
  tokenHash(`marketing:${orgId}:${email.trim().toLowerCase()}`);

/**
 * The workspace's marketing opt-outs. One outlives the response it came from, the contact, and a
 * request to erase the person, so nothing done later (an import, another form, a new contact)
 * can start marketing to them again by accident. Only a member confirming that the person asked
 * to be written to lifts it. There is no list to read: other modules ask about one address.
 */
@Injectable()
export class Suppressions {
  constructor(private readonly repository: SuppressionsRepository) {}

  find(scope: WorkspaceScope, email: string, session?: ClientSession) {
    return this.repository
      .suppressions(scope)
      .findOne({ _id: suppressionId(scope.orgId, email) }, session ? { session } : {});
  }

  /** The latest opt-out stands: it is what a later opt-in is compared with. */
  async add(
    scope: WorkspaceScope,
    email: string,
    { at, source }: Pick<Suppression, 'at' | 'source'>,
    session: ClientSession,
  ) {
    await this.repository
      .suppressions(scope)
      .updateOne(
        { _id: suppressionId(scope.orgId, email) },
        { $max: { at }, $setOnInsert: { source } },
        { upsert: true, session },
      );
  }

  /** Lifted on the word of a member who confirmed it with the person. */
  async lift(scope: WorkspaceScope, email: string, session: ClientSession) {
    const { deletedCount } = await this.repository
      .suppressions(scope)
      .deleteOne({ _id: suppressionId(scope.orgId, email) }, { session });
    return deletedCount === 1;
  }
}
