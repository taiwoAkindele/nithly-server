import { Injectable } from '@nestjs/common';
import type { CampaignChannel, CampaignGoal, CampaignObjective, Currency } from '@nithly/contracts';
import { Database } from '../../database/database.js';
import { type Scope, tenant } from '../../database/tenant-collection.js';

/** A promotion. Its state is worked out from these times when read, and is never stored. */
export type Campaign = {
  _id: string;
  orgId: string;
  name: string;
  /** The name for sorting and search: lower case, without accents. */
  sortName: string;
  description: string;
  objective?: CampaignObjective;
  audience: string;
  ownerId?: string;
  /** Whole days in the workspace's reporting time zone, both included. */
  startsOn?: string;
  endsOn?: string;
  /** When someone started it; missing for a draft. */
  startedAt?: Date;
  /** When someone ended it before its dates did. Starting it again removes it. */
  endedAt?: Date;
  archivedAt?: Date;
  goals: CampaignGoal[];
  /** Fixed with the first amount, so amounts never change what they mean. */
  currency?: Currency;
  /** In the currency's smallest unit. */
  budget?: number;
  createdBy: string;
  createdAt: Date;
  updatedBy: string;
  updatedAt: Date;
  /** +1 on every change to its details. Edits send it back, so a stale page is refused. */
  revision: number;
  /** +1 by every change to what belongs to it, as a lock; never shown. */
  lockSequence: number;
  operationId: string;
};
/** A `utm_campaign` value and the campaign it belongs to. One name belongs to one campaign. */
export type CampaignNameClaim = {
  _id: string;
  orgId: string;
  campaignId: string;
  /** Cleaned the way visits and responses are, so it equals what they store. */
  name: string;
  claimedBy: string;
  claimedAt: Date;
};
export type StoredLinkTags = {
  source: string;
  medium: string;
  campaign: string;
  content?: string;
  term?: string;
};
/** A link someone shares. Its tags identify it and never change. */
export type CampaignLink = {
  _id: string;
  orgId: string;
  campaignId: string;
  name: string;
  sortName: string;
  channel: CampaignChannel;
  paid: boolean;
  tags: StoredLinkTags;
  destination: { type: 'page'; url: string } | { type: 'form'; formId: string };
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  archivedAt?: Date;
  operationId: string;
};
/** Something a campaign uses. `ref` names it within its type; see `AssetKind`. */
export type CampaignAsset = {
  _id: string;
  orgId: string;
  campaignId: string;
  type: string;
  ref: string;
  addedBy: string;
  addedAt: Date;
};
/** What names a page within its type: its website, and its address as visits keep it. */
export const pageRef = (websiteId: string, path: string) => `${websiteId}:${path}`;
export const readPage = (ref: string) => {
  const at = ref.indexOf(':');
  return { websiteId: ref.slice(0, at), path: ref.slice(at + 1) };
};
export type CampaignExpense = {
  _id: string;
  orgId: string;
  campaignId: string;
  amount: number;
  /** The day it was spent, in the workspace's reporting time zone. */
  date: string;
  description: string;
  channel?: CampaignChannel;
  addedBy: string;
  addedAt: Date;
  operationId: string;
};

/** Index names that callers map duplicate-key errors from. */
export const campaignIndexes = {
  operation: 'campaign_operation',
  name: 'campaign_name',
  linkTags: 'campaign_link_tags',
  linkOperation: 'campaign_link_operation',
  asset: 'campaign_asset',
  expenseOperation: 'campaign_expense_operation',
} as const;

/** Owns `campaigns`, `campaign_names`, `campaign_links`, `campaign_assets`, `campaign_expenses`: their documents. Indexes are created by migrations. Workspace data is reached through a scope only. */
@Injectable()
export class CampaignsRepository {
  constructor(private readonly database: Database) {}

  campaigns(scope: Scope) {
    return tenant(this.database.collection<Campaign>('campaigns'), scope);
  }
  names(scope: Scope) {
    return tenant(this.database.collection<CampaignNameClaim>('campaign_names'), scope);
  }
  links(scope: Scope) {
    return tenant(this.database.collection<CampaignLink>('campaign_links'), scope);
  }
  assets(scope: Scope) {
    return tenant(this.database.collection<CampaignAsset>('campaign_assets'), scope);
  }
  expenses(scope: Scope) {
    return tenant(this.database.collection<CampaignExpense>('campaign_expenses'), scope);
  }
}
