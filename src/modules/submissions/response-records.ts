import { Injectable } from '@nestjs/common';
import type { Scope } from '../../database/tenant-collection.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { SubmissionsRepository } from './submissions.repository.js';

/** What modules outside the responses context may know about stored responses. */
@Injectable()
export class ResponseRecords {
  constructor(private readonly submissionsRepository: SubmissionsRepository) {}

  /** What a notification needs to know about a response: whether it still counts. */
  forNotification(scope: WorkspaceScope, submissionId: string) {
    return this.submissionsRepository.submissions(scope).findOne(
      { _id: submissionId },
      {
        projection: {
          orgId: 1,
          formId: 1,
          source: 1,
          environment: 1,
          status: 1,
          restrictedAt: 1,
        },
      },
    );
  }

  /** Which of these responses still exist. */
  async existing(scope: Scope, submissionIds: string[]) {
    const found = await this.submissionsRepository
      .submissions(scope)
      .find({ _id: { $in: submissionIds } }, { projection: { _id: 1 } })
      .toArray();
    return new Set(found.map(({ _id }) => _id));
  }
}
