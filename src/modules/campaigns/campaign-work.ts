import { Injectable } from '@nestjs/common';
import {
  type CampaignMoney,
  type Currency,
  currencyDigits,
  defaultReportingTimeZone,
  type Permission,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { localDate } from '../../common/calendar.js';
import { ApiException } from '../../common/http.js';
import { rateLimit } from '../../common/rate-limit.js';
import { RateLimitsRepository } from '../../common/rate-limits.repository.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import type { AuditAction, AuditDetails } from '../../platform/audit/audit.repository.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { campaignMissing } from '../campaign-catalog/index.js';
import { type Campaign, CampaignsRepository } from '../campaign-catalog/campaigns.repository.js';

/** Things a person adds by hand: far more than anyone does, far less than a script would. */
const added = { limit: 120, everyMs: 5 * 60_000 };

export const invalid = (field: string, message: string) =>
  new ApiException(422, 'validation_failed', message, { [field]: message });
export const campaignArchived = () =>
  new ApiException(409, 'campaign_archived', 'This campaign is archived. Restore it to change it.');

/** Who is changing what, for the audit trail. */
export type Change = { orgId: string; userId: string; requestId: string };

/** What every change to a campaign shares: permission, the campaign's lock, money and audit. */
@Injectable()
export class CampaignWork {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly limits: RateLimitsRepository,
    private readonly db: Database,
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  /** The workspace's own day, time zone and currency. */
  async workspace(scope: WorkspaceScope, now = new Date(), session?: ClientSession) {
    const workspace = await this.workspacesRepository
      .organizations(scope)
      .findOne(
        { _id: scope.orgId },
        { projection: { reportingTimeZone: 1, currency: 1 }, ...(session && { session }) },
      );
    const timeZone = workspace?.reportingTimeZone ?? defaultReportingTimeZone;
    return { timeZone, today: localDate(now, timeZone), currency: workspace?.currency };
  }

  limit(userId: string) {
    return rateLimit(this.limits, 'campaigns:add', userId, added.limit, added.everyMs);
  }

  /** The campaign, for reading. */
  async find(scope: WorkspaceScope, campaignId: string) {
    const campaign = await this.repository.campaigns(scope).findOne({ _id: campaignId });
    if (!campaign) {
      throw campaignMissing();
    }
    return campaign;
  }

  transaction<T>(
    { orgId, userId }: Change,
    permission: Permission,
    work: (scope: WorkspaceScope, session: ClientSession) => Promise<T>,
  ) {
    return this.db.transaction(async (session) =>
      work(await this.access.require(orgId, userId, permission, { session, lock: true }), session),
    );
  }

  /**
   * A change to a campaign or what belongs to it. The campaign is written first, so changes to
   * it run one after the other; one that is archived is refused, unless that is what changes.
   */
  change<T>(
    change: Change,
    permission: Permission,
    campaignId: string,
    work: (scope: WorkspaceScope, campaign: Campaign, session: ClientSession) => Promise<T>,
    { archived = false } = {},
  ) {
    return this.transaction(change, permission, async (scope, session) => {
      const campaign = await this.lock(scope, campaignId, session);
      if (campaign.archivedAt && !archived) {
        throw campaignArchived();
      }
      return work(scope, campaign, session);
    });
  }

  async lock(scope: WorkspaceScope, campaignId: string, session: ClientSession) {
    const campaign = await this.repository
      .campaigns(scope)
      .findOneAndUpdate(
        { _id: campaignId },
        { $inc: { lockSequence: 1 } },
        { session, returnDocument: 'after' },
      );
    if (!campaign) {
      throw campaignMissing();
    }
    return campaign;
  }

  /** Identifiers, field names and tags only: never what someone wrote about a campaign. */
  record(
    session: ClientSession,
    { orgId, userId, requestId }: Change,
    action: AuditAction,
    campaignId: string,
    details?: AuditDetails,
  ) {
    return this.audit.record(session, {
      scope: 'workspace',
      orgId,
      actorUserId: userId,
      action,
      resource: { type: 'campaign', id: campaignId },
      requestId,
      ...(details && { details }),
    });
  }

  /**
   * The currency an amount is in: the campaign's, once it has one; else the workspace's; else
   * the one just chosen. Nithly never assumes one. A choice made here becomes the workspace's
   * too, when the person may change its settings.
   */
  async currencyFor(
    change: Change,
    scope: WorkspaceScope,
    campaign: Pick<Campaign, 'currency'>,
    chosen: string | undefined,
    session: ClientSession,
  ): Promise<Currency> {
    const settled =
      campaign.currency ?? (await this.workspace(scope, new Date(), session)).currency;
    if (settled) {
      if (chosen && chosen !== settled.code) {
        throw invalid('currency', `Amounts here are in ${settled.code}.`);
      }
      return settled;
    }
    if (!chosen) {
      throw invalid('currency', 'Choose the currency first.');
    }
    const currency = { code: chosen, digits: currencyDigits(chosen) };
    if (allows(scope.membership, 'workspace.update')) {
      const { modifiedCount } = await this.workspacesRepository
        .organizations(scope)
        .updateOne(
          { _id: scope.orgId, currency: { $exists: false } },
          { $set: { currency } },
          { session },
        );
      if (modifiedCount === 1) {
        await this.audit.record(session, {
          scope: 'workspace',
          orgId: scope.orgId,
          actorUserId: change.userId,
          action: 'workspace.currency_changed',
          resource: { type: 'workspace', id: scope.orgId },
          details: { previousCurrency: null, currency: chosen },
          requestId: change.requestId,
        });
      }
    }
    return currency;
  }

  /** Each campaign's budget and what was spent, or null for everyone who may not see it. */
  async money(scope: WorkspaceScope, campaigns: Campaign[]) {
    if (campaigns.length === 0 || !allows(scope.membership, 'campaigns.budget.read')) {
      return () => null;
    }
    const spent = await this.spent(
      scope,
      campaigns.map(({ _id }) => _id),
    );
    return (campaign: Campaign): CampaignMoney => {
      const total = spent.get(campaign._id) ?? 0;
      return {
        currency: campaign.currency ?? null,
        budget: campaign.budget ?? null,
        spent: total,
        remaining: campaign.budget === undefined ? null : campaign.budget - total,
      };
    };
  }

  /** What was spent on each campaign, ever or on the days given. */
  async spent(scope: WorkspaceScope, campaignIds: string[], from?: string, to?: string) {
    const rows = await this.repository
      .expenses(scope)
      .aggregate<{ _id: string; total: number }>([
        {
          $match: {
            campaignId: { $in: campaignIds },
            ...(from && to && { date: { $gte: from, $lte: to } }),
          },
        },
        { $group: { _id: '$campaignId', total: { $sum: '$amount' } } },
      ])
      .toArray();
    return new Map(rows.map(({ _id, total }) => [_id, total]));
  }
}
