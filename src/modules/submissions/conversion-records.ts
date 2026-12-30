import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { type ContactMark, SubmissionsRepository } from './submissions.repository.js';

const batch = 500;
/** Every time zone's day starts on a quarter of an hour, so no report's day changes. */
const quarterHour = { $dateTrunc: { date: '$occurredAt', unit: 'minute', binSize: 15 } };

/** What modules outside the responses context may record on conversions. */
@Injectable()
export class ConversionRecords {
  constructor(private readonly submissionsRepository: SubmissionsRepository) {}

  /** Says of these responses' conversions whether they brought a new contact, or takes it back. */
  async mark(
    scope: WorkspaceScope,
    submissionIds: string[],
    mark: ContactMark | null,
    session: ClientSession,
  ) {
    if (submissionIds.length === 0) {
      return;
    }
    await this.submissionsRepository
      .conversions(scope)
      .updateMany(
        { submissionId: { $in: submissionIds } },
        mark ? { $set: { contact: mark } } : { $unset: { contact: true } },
        { session },
      );
  }

  /**
   * Counted conversions whose response was deleted, that nobody could say were a new contact's:
   * earlier responses that may have been anyone's. Oldest first, before a time.
   */
  async *withoutResponse(scope: WorkspaceScope, before: Date, session?: ClientSession) {
    const found = this.submissionsRepository.conversions(scope).find(
      {
        status: 'counted',
        responseDeletedAt: { $exists: true },
        contact: { $nin: ['new', 'existing'] },
        occurredAt: { $lt: before },
      },
      {
        projection: { submissionId: 1, occurredAt: 1, contact: 1 },
        sort: { occurredAt: 1 },
        batchSize: batch,
        ...(session && { session }),
      },
    );
    let rows: { submissionId: string; occurredAt: Date; contact?: ContactMark }[] = [];
    for await (const row of found) {
      rows.push(row);
      if (rows.length === batch) {
        yield rows;
        rows = [];
      }
    }
    if (rows.length > 0) {
      yield rows;
    }
  }

  /**
   * Leaves conversions as numbers only, when the person behind them is erased: nothing links
   * them to the response, to each other or to a moment precise enough to find the person by.
   * They still count, on the same day, from the same place.
   */
  async anonymise(scope: WorkspaceScope, submissionIds: string[], session: ClientSession) {
    const day = { $dateTrunc: { date: '$$NOW', unit: 'day' } };
    for (const submissionId of submissionIds) {
      // One at a time, because each gets a reference of its own that leads nowhere.
      await this.submissionsRepository.conversions(scope).updateOne(
        { submissionId },
        [
          {
            $set: {
              submissionId: { $literal: randomUUID() },
              occurredAt: quarterHour,
              responseDeletedAt: day,
              updatedAt: day,
            },
          },
          { $unset: ['history', 'voidedAt', 'voidReason'] },
        ],
        { session },
      );
    }
  }
}
