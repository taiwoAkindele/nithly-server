import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

const present = (field: string) => ({ partialFilterExpression: { [field]: { $exists: true } } });

/**
 * Campaigns: their lists, one owner for each campaign name, one link for each set of tags, and
 * what belongs to each. On visits, conversions and contacts' timelines: finding what carries a
 * campaign name in a period. Those three only index documents that carry one. Creates only.
 */
export const campaignCollectionIndexes: Record<
  string,
  readonly (readonly [IndexSpecification, CreateIndexesOptions])[]
> = {
  campaigns: [
    [
      { orgId: 1, operationId: 1 },
      { unique: true, name: 'campaign_operation' },
    ],
    [{ orgId: 1, createdAt: -1 }, {}],
  ],
  campaign_names: [
    [
      { orgId: 1, name: 1 },
      { unique: true, name: 'campaign_name' },
    ],
    [{ orgId: 1, campaignId: 1, claimedAt: 1 }, {}],
  ],
  campaign_links: [
    [
      {
        orgId: 1,
        'tags.campaign': 1,
        'tags.source': 1,
        'tags.medium': 1,
        'tags.content': 1,
        'tags.term': 1,
      },
      { unique: true, name: 'campaign_link_tags' },
    ],
    [
      { orgId: 1, operationId: 1 },
      { unique: true, name: 'campaign_link_operation' },
    ],
    [{ orgId: 1, campaignId: 1, createdAt: -1 }, {}],
  ],
  campaign_assets: [
    [
      { orgId: 1, campaignId: 1, type: 1, ref: 1 },
      { unique: true, name: 'campaign_asset' },
    ],
    [{ orgId: 1, type: 1, ref: 1 }, {}],
  ],
  campaign_expenses: [
    [
      { orgId: 1, operationId: 1 },
      { unique: true, name: 'campaign_expense_operation' },
    ],
    [{ orgId: 1, campaignId: 1, date: -1 }, {}],
  ],
  analytics_sessions: [
    // The last five are what campaign counts read, so counting a busy campaign's visits never
    // has to read the visits themselves (test/campaign-capacity.mjs).
    [
      {
        orgId: 1,
        'utm.campaign': 1,
        environment: 1,
        startedAt: 1,
        converted: 1,
        'utm.source': 1,
        'utm.medium': 1,
        'utm.content': 1,
        'utm.term': 1,
      },
      { ...present('utm.campaign'), name: 'visit_campaign_counts' },
    ],
  ],
  conversions: (['converting', 'first'] as const).map((touch) => [
    { orgId: 1, [`attribution.${touch}.utm.campaign`]: 1, status: 1, occurredAt: 1 },
    present(`attribution.${touch}.utm.campaign`),
  ]),
  contact_activity: (['converting', 'first'] as const).map((touch) => [
    { orgId: 1, [`${touch}.campaign`]: 1, at: 1 },
    present(`${touch}.campaign`),
  ]),
};

export const addCampaignIndexes: Migration = {
  id: '0010-campaign-indexes',
  description: 'Create campaign indexes, and find visits, conversions and contacts by campaign',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(campaignCollectionIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
  },
};
