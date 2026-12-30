import { Injectable } from '@nestjs/common';
import { type AttributionModel, contactLimits } from '@nithly/contracts';
import type { Document } from 'mongodb';
import { within } from '../../common/result-tags.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { JobQueue } from '../../platform/jobs/job-queue.js';
import { ContactsRepository } from './contacts.repository.js';

export const contactHistoryJob = 'contacts.history';
export const contactHistoryKey = (orgId: string) => `${contactHistoryJob}:${orgId}`;

export type CreditedContacts = {
  /** The campaign names credited. */
  names: readonly string[];
  model: AttributionModel;
  first?: Date | undefined;
  last?: Date | undefined;
  contact?: 'new' | 'existing' | undefined;
};

/** Each contact with a response credited to the names, once, with what those responses were. */
const credited = ({ names, model, contact, ...time }: CreditedContacts): Document[] => [
  {
    $match: {
      type: 'response',
      [`${model}.campaign`]: { $in: [...names] },
      ...within('at', time),
    },
  },
  {
    $group: { _id: '$contactId', marks: { $addToSet: '$acquisition' }, last: { $max: '$at' } },
  },
  // Someone it gained who came back is still someone it gained, so counted once, as new.
  ...(contact === 'new' ? [{ $match: { marks: 'new' } }] : []),
  ...(contact === 'existing'
    ? [{ $match: { $and: [{ marks: 'existing' }, { marks: { $ne: 'new' } }] } }]
    : []),
];

/** Which contacts campaigns reached, read from the responses in their timelines. */
@Injectable()
export class ContactEngagement {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly jobs: JobQueue,
  ) {}

  /** The contacts, those who responded last first; one more than a list counts, at most. */
  async contactIds(scope: WorkspaceScope, filter: CreditedContacts) {
    const rows = await this.repository
      .activity(scope)
      .aggregate<{ _id: string }>(
        [
          ...credited(filter),
          { $sort: { last: -1, _id: 1 } },
          { $limit: contactLimits.total + 1 },
          { $project: { _id: 1 } },
        ],
        { maxTimeMS: 10_000 },
      )
      .toArray();
    return rows.map(({ _id }) => _id);
  }

  /** How many different contacts, who were contacts already. */
  async existing(scope: WorkspaceScope, filter: Omit<CreditedContacts, 'contact'>) {
    const [row] = await this.repository
      .activity(scope)
      .aggregate<{ count: number }>(
        [...credited({ ...filter, contact: 'existing' }), { $count: 'count' }],
        { maxTimeMS: 10_000 },
      )
      .toArray();
    return row?.count ?? 0;
  }

  /** Whether responses from before contacts were told apart have been gone through. */
  async ready(orgId: string) {
    const job = await this.jobs.find(contactHistoryKey(orgId));
    return !job || job.status === 'succeeded';
  }
}
