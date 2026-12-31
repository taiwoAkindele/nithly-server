import { Injectable, type OnModuleInit } from '@nestjs/common';
import { retentionDefaults } from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import type { DeletedReceipt } from '../../platform/erasure/deletions.repository.js';
import { Erasure, type ErasureContext, personErased } from '../../platform/erasure/erasure.js';
import { Events } from '../../platform/jobs/events.js';
import { ConversionRecords } from './conversion-records.js';
import { erasedFingerprint, SubmissionsRepository } from './submissions.repository.js';
import { submissionAccepted } from './submissions.service.js';

const receiptDays = retentionDefaults.receiptDays;

/**
 * The responses' own part in erasure: the answers, their consent evidence and history go, and so
 * does what receipts say about the answers; conversions stay counted, marked as deleted, with
 * nothing personal behind them (when the person asked, with nothing linking to them either); and
 * every subscriber's waiting work about the response is cancelled.
 */
@Injectable()
export class ResponseErasure implements OnModuleInit {
  constructor(
    private readonly submissionsRepository: SubmissionsRepository,
    private readonly conversions: ConversionRecords,
    private readonly erasure: Erasure,
    private readonly events: Events,
  ) {}

  onModuleInit() {
    this.erasure.register({
      name: 'responses',
      collections: [
        'submissions',
        'consent_records',
        'submission_events',
        'submission_receipts',
        'conversions',
      ],
      eraseResponses: (session, scope, ids, context) => this.erase(session, scope, ids, context),
      personRecords: async (session, scope, { email }) => {
        if (!email) {
          return {};
        }
        const consents = await this.submissionsRepository
          .consentRecords(scope)
          .find({ email }, { session, projection: { _id: 1 } })
          .toArray();
        return { consents: consents.map(({ _id }) => _id) };
      },
      eraseRecords: async (session, scope, { consents }) => {
        await this.submissionsRepository
          .consentRecords(scope)
          .deleteMany({ _id: { $in: consents } }, { session });
      },
      receiptsOf: async (session, submissionIds) => {
        const receipts = await this.submissionsRepository.submissionReceipts
          .find({ submissionId: { $in: submissionIds } }, { session })
          .toArray();
        return receipts.map(({ _id, submissionId }) => ({ key: _id, responseId: submissionId }));
      },
      keepReceipts: (session, receipts, now) => this.keepReceipts(session, receipts, now),
    });
  }

  /**
   * A restored backup may never have heard of these requests. An integration that sends one again
   * is told that it was received, and nobody who was deleted comes back.
   */
  private async keepReceipts(session: ClientSession, receipts: DeletedReceipt[], now: Date) {
    if (receipts.length === 0) {
      return;
    }
    await this.submissionsRepository.submissionReceipts.bulkWrite(
      receipts.map(({ key, responseId }) => ({
        updateOne: {
          filter: { _id: key },
          update: {
            $set: { fingerprint: erasedFingerprint },
            $setOnInsert: {
              formId: '',
              submissionId: responseId,
              status: 'accepted' as const,
              createdAt: now,
              expiresAt: new Date(now.getTime() + receiptDays * 86_400_000),
            },
          },
          upsert: true,
        },
      })),
      { session },
    );
  }

  private async erase(
    session: ClientSession,
    scope: WorkspaceScope,
    submissionIds: string[],
    { now, reason }: ErasureContext,
  ) {
    const attached = { submissionId: { $in: submissionIds } };
    await this.submissionsRepository
      .submissions(scope)
      .deleteMany({ _id: { $in: submissionIds } }, { session });
    // Consent evidence goes with its response, unless it belongs to a contact: whether that
    // person may be written to must not depend on how long one response is kept.
    await this.submissionsRepository
      .consentRecords(scope)
      .deleteMany({ ...attached, contactId: { $exists: false } }, { session });
    await this.submissionsRepository
      .consentRecords(scope)
      .updateMany(attached, { $set: { responseDeletedAt: now, updatedAt: now } }, { session });
    await this.submissionsRepository.submissionEvents(scope).deleteMany(attached, { session });
    // Receipts stay until they expire, so sending the same request again doesn't bring the
    // response back. The digest of its answers goes: someone could test a guess against it.
    await this.submissionsRepository.submissionReceipts.updateMany(
      attached,
      { $set: { fingerprint: erasedFingerprint } },
      { session },
    );
    if (reason === personErased) {
      await this.conversions.anonymise(scope, submissionIds, session);
    } else {
      await this.submissionsRepository
        .conversions(scope)
        .updateMany(attached, { $set: { responseDeletedAt: now, updatedAt: now } }, { session });
    }
    for (const submissionId of submissionIds) {
      await this.events.retract(
        session,
        { type: submissionAccepted, subjectId: submissionId },
        reason,
      );
    }
  }
}
