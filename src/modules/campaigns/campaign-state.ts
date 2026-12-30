import type { CampaignState } from '@nithly/contracts';
import type { Filter } from 'mongodb';
import type { Campaign } from '../campaign-catalog/campaigns.repository.js';

type Times = Pick<Campaign, 'archivedAt' | 'startedAt' | 'endedAt' | 'startsOn' | 'endsOn'>;

/**
 * A campaign's state on a day in its workspace's time zone. The first that applies wins:
 * archived, draft, ended, scheduled, active. It follows from stored times alone, so restoring an
 * archived campaign returns it to whatever its dates say now.
 */
export const stateOf = (campaign: Times, today: string): CampaignState => {
  if (campaign.archivedAt) {
    return 'archived';
  }
  if (!campaign.startedAt) {
    return 'draft';
  }
  if (campaign.endedAt || (campaign.endsOn && campaign.endsOn < today)) {
    return 'ended';
  }
  return campaign.startsOn && campaign.startsOn > today ? 'scheduled' : 'active';
};

/** The same rule as a query. test/campaigns.test.mjs holds the two to the same answers. */
export const stateFilter = (
  state: CampaignState | 'current' | 'all',
  today: string,
): Filter<Campaign> => {
  const missing = { $exists: false } as const;
  const running = { archivedAt: missing, startedAt: { $exists: true } };
  const notPast = { endedAt: missing, endsOn: { $not: { $lt: today } } };
  switch (state) {
    case 'all':
      return {};
    case 'current':
      return { archivedAt: missing };
    case 'archived':
      return { archivedAt: { $exists: true } };
    case 'draft':
      return { archivedAt: missing, startedAt: missing };
    case 'ended':
      return { ...running, $or: [{ endedAt: { $exists: true } }, { endsOn: { $lt: today } }] };
    case 'scheduled':
      return { ...running, ...notPast, startsOn: { $gt: today } };
    case 'active':
      return { ...running, ...notPast, startsOn: { $not: { $gt: today } } };
  }
};
