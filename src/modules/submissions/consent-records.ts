import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { Scope } from '../../database/tenant-collection.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { SubmissionsRepository } from './submissions.repository.js';

const recent = 50;

/** Marketing consent as the contacts module needs it: by person, not by response. */
@Injectable()
export class ConsentRecords {
  constructor(private readonly submissionsRepository: SubmissionsRepository) {}

  private records(scope: WorkspaceScope) {
    return this.submissionsRepository.consentRecords(scope);
  }

  /** The newest evidence for an address, given or withdrawn. */
  forPerson(scope: WorkspaceScope, email: string, session?: ClientSession) {
    return this.records(scope)
      .find(
        { email },
        { sort: { createdAt: -1, _id: -1 }, limit: recent, ...(session && { session }) },
      )
      .toArray();
  }

  /** Addresses that withdrew consent, and when they last did, in address order. */
  withdrawnPeople(scope: WorkspaceScope, after: string | undefined, limit: number) {
    return this.records(scope)
      .aggregate<{ email: string; at: Date }>([
        { $match: { status: 'withdrawn', email: { $exists: true, ...(after && { $gt: after }) } } },
        { $group: { _id: '$email', at: { $max: '$updatedAt' } } },
        { $sort: { _id: 1 } },
        { $limit: limit },
        { $project: { _id: 0, email: '$_id', at: 1 } },
      ])
      .toArray();
  }

  /** Everyone with consent on record that wasn't withdrawn. */
  givenPeople(scope: Scope) {
    return this.submissionsRepository
      .consentRecords(scope)
      .aggregate<{ orgId: string; email: string }>([
        { $match: { status: 'given', email: { $exists: true } } },
        { $group: { _id: { orgId: '$orgId', email: '$email' } } },
        { $replaceRoot: { newRoot: '$_id' } },
      ]);
  }

  /** Ties an address's evidence to its contact, so it outlives the responses it came with. */
  async link(scope: WorkspaceScope, email: string, contactId: string, session: ClientSession) {
    await this.records(scope).updateMany(
      { email, contactId: { $ne: contactId } },
      { $set: { contactId } },
      { session },
    );
  }

  /**
   * The contact is going. Evidence whose response still exists stays with that response; the
   * rest has nothing left to belong to.
   */
  async release(scope: WorkspaceScope, contactId: string, session: ClientSession) {
    await this.records(scope).deleteMany(
      {
        contactId,
        $or: [{ responseDeletedAt: { $exists: true } }, { submissionId: { $exists: false } }],
      },
      { session },
    );
    await this.records(scope).updateMany(
      { contactId },
      { $unset: { contactId: true } },
      { session },
    );
  }

  /** What the business says the person agreed to, and how it knows. */
  async record(
    scope: WorkspaceScope,
    entry: {
      email: string;
      contactId: string;
      source: 'member' | 'import';
      note: string;
      userId: string;
      at: Date;
    },
    session: ClientSession,
  ) {
    const { email, contactId, source, note, userId, at } = entry;
    await this.records(scope).insertOne(
      {
        _id: randomUUID(),
        orgId: scope.orgId,
        contactId,
        source,
        note,
        purpose: 'Marketing',
        email,
        status: 'given',
        history: [
          {
            status: 'given',
            at,
            channel: source === 'import' ? 'import' : 'dashboard',
            recordedBy: userId,
          },
        ],
        createdAt: at,
        updatedAt: at,
      },
      { session },
    );
  }

  /** Every consent an address gave is withdrawn, or those given until a time. */
  async withdraw(
    scope: WorkspaceScope,
    email: string,
    change: {
      at: Date;
      channel: 'dashboard' | 'import' | 'request';
      userId: string;
      until?: Date;
    },
    session: ClientSession,
  ) {
    const { modifiedCount } = await this.records(scope).updateMany(
      { email, status: 'given', ...(change.until && { createdAt: { $lte: change.until } }) },
      {
        $set: { status: 'withdrawn', updatedAt: change.at },
        $push: {
          history: {
            status: 'withdrawn',
            at: change.at,
            channel: change.channel,
            recordedBy: change.userId,
          },
        },
      },
      { session },
    );
    return modifiedCount;
  }
}
