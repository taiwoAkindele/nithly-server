import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { Erasure, type ErasureContext } from '../../platform/erasure/erasure.js';
import { Events } from '../../platform/jobs/events.js';
import { SubmissionsRepository } from './submissions.repository.js';
import { submissionAccepted } from './submissions.service.js';

/**
 * The responses' own part in erasure: the answers, their consent evidence, history and replay
 * receipts go; conversions stay counted, marked as deleted, with nothing personal behind them;
 * and every subscriber's waiting work about the response is cancelled.
 */
@Injectable()
export class ResponseErasure implements OnModuleInit {
  constructor(
    private readonly submissionsRepository: SubmissionsRepository,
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
    });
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
    await this.submissionsRepository.consentRecords(scope).deleteMany(attached, { session });
    await this.submissionsRepository.submissionEvents(scope).deleteMany(attached, { session });
    // Receipts hold no personal data and no workspace; they are found by their response.
    await this.submissionsRepository.submissionReceipts.deleteMany(attached, { session });
    await this.submissionsRepository
      .conversions(scope)
      .updateMany(attached, { $set: { responseDeletedAt: now, updatedAt: now } }, { session });
    for (const submissionId of submissionIds) {
      await this.events.retract(
        session,
        { type: submissionAccepted, subjectId: submissionId },
        reason,
      );
    }
  }
}
