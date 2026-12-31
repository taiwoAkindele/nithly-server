import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { Scope } from '../../database/tenant-collection.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { type Submission, SubmissionsRepository } from './submissions.repository.js';

/** What a contact is made from: who answered, what, when, and where they came from. */
export type ContactResponse = Pick<
  Submission,
  | '_id'
  | 'orgId'
  | 'websiteId'
  | 'formId'
  | 'versionId'
  | 'environment'
  | 'status'
  | 'restrictedAt'
  | 'email'
  | 'answers'
  | 'attribution'
  | 'receivedAt'
>;
const contactResponse = {
  orgId: 1,
  websiteId: 1,
  formId: 1,
  versionId: 1,
  environment: 1,
  status: 1,
  restrictedAt: 1,
  email: 1,
  answers: 1,
  attribution: 1,
  receivedAt: 1,
} as const;

/** What a workflow needs to know about a response: whether it counts, and who it came from. */
export type AutomationResponse = Pick<
  Submission,
  | '_id'
  | 'orgId'
  | 'websiteId'
  | 'formId'
  | 'environment'
  | 'source'
  | 'status'
  | 'restrictedAt'
  | 'email'
  | 'receivedAt'
  | 'confirmationRequested'
>;
const automationResponse = {
  orgId: 1,
  websiteId: 1,
  formId: 1,
  environment: 1,
  source: 1,
  status: 1,
  restrictedAt: 1,
  email: 1,
  receivedAt: 1,
  confirmationRequested: 1,
} as const;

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

  /**
   * A response as it is now, written so that erasing it at the same moment conflicts: the two
   * then run one after the other, and a contact is never left behind for someone just erased.
   */
  lockForContact(scope: WorkspaceScope, submissionId: string, session: ClientSession) {
    return this.submissionsRepository
      .submissions(scope)
      .findOneAndUpdate(
        { _id: submissionId },
        { $inc: { contactSequence: 1 } },
        { session, returnDocument: 'after', projection: contactResponse },
      ) as Promise<ContactResponse | null>;
  }

  forContact(scope: WorkspaceScope, submissionIds: string[], session: ClientSession) {
    return this.submissionsRepository
      .submissions(scope)
      .find({ _id: { $in: submissionIds } }, { session, projection: contactResponse })
      .toArray() as Promise<ContactResponse[]>;
  }

  /**
   * A response as it is now, for a step of a workflow. Written, so that erasing, restricting or
   * reviewing it at the same moment conflicts and the two run one after the other.
   */
  lockForAutomation(scope: WorkspaceScope, submissionId: string, session: ClientSession) {
    return this.submissionsRepository
      .submissions(scope)
      .findOneAndUpdate(
        { _id: submissionId },
        { $inc: { automationSequence: 1 } },
        { session, returnDocument: 'after', projection: automationResponse },
      ) as Promise<AutomationResponse | null>;
  }

  /** Whether whoever sent a response asked for an email confirming it. */
  async wantsConfirmation(scope: WorkspaceScope, submissionId: string) {
    const response = await this.submissionsRepository
      .submissions(scope)
      .findOne({ _id: submissionId }, { projection: { confirmationRequested: 1 } });
    return response?.confirmationRequested === true;
  }

  /** The API key a response was sent with, or null for one from a form's own page or an embed. */
  async apiKeyOf(scope: WorkspaceScope, submissionId: string, session?: ClientSession) {
    const received = await this.submissionsRepository
      .submissionEvents(scope)
      .findOne(
        { submissionId, type: 'received' },
        { projection: { 'details.apiKeyId': 1 }, ...(session && { session }) },
      );
    const keyId = received?.details?.['apiKeyId'];
    return typeof keyId === 'string' ? keyId : null;
  }

  /**
   * Accepted responses to a form that no server that knows workflows has looked at: one from
   * before them took it in. Oldest first.
   */
  async withoutAutomation(
    scope: WorkspaceScope,
    formId: string,
    from: Date,
    to: Date,
    limit: number,
  ) {
    const found = await this.submissionsRepository
      .submissions(scope)
      .find(
        {
          formId,
          environment: 'production',
          status: 'accepted',
          receivedAt: { $gte: from, $lt: to },
          automationSequence: { $exists: false },
        },
        { projection: { _id: 1 }, sort: { receivedAt: 1 }, limit },
      )
      .toArray();
    return found.map(({ _id }) => _id);
  }

  /** Every response from one address, up to a limit, for erasing the person. */
  async idsOf(scope: WorkspaceScope, email: string, limit: number, session?: ClientSession) {
    const found = await this.submissionsRepository
      .submissions(scope)
      .find({ email }, { projection: { _id: 1 }, limit, ...(session && { session }) })
      .toArray();
    return found.map(({ _id }) => _id);
  }

  /** Counted responses no contact was made from yet, by address, through the email index. */
  withoutContact(scope: WorkspaceScope, from: string, except: string[], limit: number) {
    return this.submissionsRepository
      .submissions(scope)
      .find(
        {
          email: { $gte: from },
          environment: 'production',
          status: 'accepted',
          contactSequence: { $exists: false },
          _id: { $nin: except },
        },
        { projection: { email: 1 }, sort: { email: 1 }, limit },
      )
      .toArray();
  }

  /** The same across workspaces, for a period, as a cursor to read through. */
  missedContacts(scope: Scope, from: Date, to: Date, orgId?: string) {
    return this.submissionsRepository.submissions(scope).find(
      {
        environment: 'production',
        status: 'accepted',
        receivedAt: { $gte: from, $lt: to },
        ...(orgId && { orgId }),
        email: { $exists: true },
        contactSequence: { $exists: false },
      },
      { projection: { orgId: 1 }, sort: { receivedAt: 1 } },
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
