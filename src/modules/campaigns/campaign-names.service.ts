import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  campaignLimits,
  type CampaignNamesPreview,
  type CampaignResults,
  type UnclaimedNames,
} from '@nithly/contracts';
import type { ClientSession } from 'mongodb';
import { localDate } from '../../common/calendar.js';
import { ApiException } from '../../common/http.js';
import { duplicateOn } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { normaliseTag, VisitCounts } from '../analytics/index.js';
import { CampaignCatalog } from '../campaign-catalog/index.js';
import {
  type Campaign,
  campaignIndexes,
  CampaignsRepository,
} from '../campaign-catalog/campaigns.repository.js';
import { ConversionCounts } from '../reports/index.js';
import { type Change, CampaignWork, invalid } from './campaign-work.js';

export const noResults: CampaignResults = { visits: 0, conversions: 0, newContacts: 0 };
export type NameResults = CampaignResults & {
  measured: number;
  converted: number;
  first: Date;
  last: Date;
};
const nameTaken = (campaign?: { id: string; name: string }) =>
  new ApiException(
    409,
    'campaign_name_taken',
    campaign
      ? `“${campaign.name}” already uses this campaign name.`
      : 'Another campaign already uses this campaign name.',
    {
      name: 'Another campaign already uses this name.',
      ...(campaign && { campaignId: campaign.id }),
    },
  );

/**
 * Which recorded names belong to which campaign. Claiming one only says whose it is: visits and
 * responses are never rewritten, so past results appear at once and leave with the name.
 */
@Injectable()
export class CampaignNames {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly catalog: CampaignCatalog,
    private readonly work: CampaignWork,
    private readonly access: AccessService,
    private readonly visits: VisitCounts,
    private readonly conversions: ConversionCounts,
  ) {}

  /** Claims a name for a campaign, inside the caller's transaction. Its own is left alone. */
  async claim(
    scope: WorkspaceScope,
    campaignId: string,
    name: string,
    userId: string,
    session: ClientSession,
  ) {
    const names = this.repository.names(scope);
    const existing = await names.findOne({ name }, { session });
    if (existing) {
      if (existing.campaignId === campaignId) {
        return false;
      }
      throw nameTaken((await this.catalog.records(scope, [name])).get(name));
    }
    if ((await names.countDocuments({ campaignId }, { session })) >= campaignLimits.names) {
      throw invalid('name', `A campaign can have ${campaignLimits.names} campaign names.`);
    }
    await names.insertOne(
      {
        _id: randomUUID(),
        orgId: scope.orgId,
        campaignId,
        name,
        claimedBy: userId,
        claimedAt: new Date(),
      },
      { session },
    );
    return true;
  }

  async add(change: Change, campaignId: string, given: string) {
    await this.work.limit(change.userId);
    const name = normaliseTag(given);
    if (!name) {
      throw invalid('name', 'Nithly doesn’t record names like this. Use words and dashes.');
    }
    await this.work
      .change(change, 'campaigns.manage', campaignId, async (scope, _campaign, session) => {
        if (await this.claim(scope, campaignId, name, change.userId, session)) {
          await this.work.record(session, change, 'campaign.name_added', campaignId, { name });
        }
      })
      .catch((error: unknown) => {
        throw duplicateOn(error, campaignIndexes.name) ? nameTaken() : error;
      });
  }

  async remove(change: Change, campaignId: string, nameId: string) {
    await this.work.change(
      change,
      'campaigns.manage',
      campaignId,
      async (scope, _campaign, session) => {
        const claim = await this.repository
          .names(scope)
          .findOne({ _id: nameId, campaignId }, { session });
        if (!claim) {
          throw new ApiException(404, 'not_found', 'Campaign name not found.');
        }
        const linked = await this.repository
          .links(scope)
          .findOne({ campaignId, 'tags.campaign': claim.name }, { session });
        if (linked) {
          throw new ApiException(
            409,
            'conflict',
            'A tracking link uses this name, so it stays with the campaign.',
          );
        }
        await this.repository.names(scope).deleteOne({ _id: nameId }, { session });
        await this.work.record(session, change, 'campaign.name_removed', campaignId, {
          name: claim.name,
        });
      },
    );
  }

  /** The name a campaign's links carry: its oldest, or one made from what it is called. */
  async defaultFor(scope: WorkspaceScope, campaign: Campaign, session: ClientSession) {
    const [oldest] = await this.repository
      .names(scope)
      .find({ campaignId: campaign._id }, { session, sort: { claimedAt: 1, _id: 1 }, limit: 1 })
      .toArray();
    if (oldest) {
      return oldest.name;
    }
    const slug =
      campaign.sortName
        .replace(/[^a-z0-9]+/gu, '-')
        .slice(0, 50)
        .replace(/^-+|-+$/gu, '') || 'campaign';
    const candidates = Array.from({ length: 30 }, (_, index) =>
      index === 0 ? slug : `${slug}-${index + 1}`,
    ).filter((name) => normaliseTag(name) === name);
    const [taken, results] = await Promise.all([
      this.repository
        .names(scope)
        .find({ name: { $in: candidates } }, { projection: { name: 1 } })
        .toArray(),
      this.results(scope, candidates),
    ]);
    const used = new Set(taken.map(({ name }) => name));
    // One with results already isn't chosen for someone: they would join without being asked.
    const free = candidates.find((name) => !used.has(name) && !results.has(name));
    return free ?? `campaign-${randomUUID().slice(0, 4)}`;
  }

  /** Everything recorded under each name, by the visit each response was sent in. */
  async results(
    scope: WorkspaceScope,
    names: readonly string[],
    ratesFrom: Date | null = null,
  ): Promise<Map<string, NameResults>> {
    if (names.length === 0) {
      return new Map();
    }
    const [visits, conversions] = await Promise.all([
      this.visits.byCampaign(scope, { names, ratesFrom }),
      this.conversions.byCampaign(scope, { names }),
    ]);
    return new Map(
      names.flatMap((name) => {
        const visited = visits.get(name);
        const converted = conversions.get(name);
        const times = [visited, converted].flatMap((row) => (row ? [row.first, row.last] : []));
        return times.length === 0
          ? []
          : [
              [
                name,
                {
                  visits: visited?.visits ?? 0,
                  conversions: converted?.conversions ?? 0,
                  newContacts: converted?.newContacts ?? 0,
                  measured: visited?.measured ?? 0,
                  converted: visited?.converted ?? 0,
                  first: new Date(Math.min(...times.map(Number))),
                  last: new Date(Math.max(...times.map(Number))),
                },
              ] as const,
            ];
      }),
    );
  }

  private async seen(scope: WorkspaceScope, names: string[]) {
    const [results, { timeZone }] = await Promise.all([
      this.results(scope, names),
      this.work.workspace(scope),
    ]);
    return (name: string) => {
      const found = results.get(name);
      return {
        name,
        results: found
          ? {
              visits: found.visits,
              conversions: found.conversions,
              newContacts: found.newContacts,
            }
          : noResults,
        firstSeen: found ? localDate(found.first, timeZone) : null,
        lastSeen: found ? localDate(found.last, timeZone) : null,
      };
    };
  }

  /** Names Nithly has recorded that belong to no campaign, the busiest first. */
  async unclaimed(orgId: string, userId: string, q: string): Promise<UnclaimedNames> {
    const scope = await this.access.require(orgId, userId, 'campaigns.manage');
    const claimed = await this.repository
      .names(scope)
      .find({}, { projection: { name: 1 } })
      .toArray();
    const wanted = {
      except: claimed.map(({ name }) => name),
      containing: q.toLowerCase(),
      limit: campaignLimits.rows + 1,
    };
    const [visited, converted] = await Promise.all([
      this.visits.names(scope, wanted),
      this.conversions.names(scope, wanted),
    ]);
    const names = [...new Set([...visited, ...converted])];
    const seen = await this.seen(scope, names);
    const items = names
      .map(seen)
      .sort(
        (one, other) =>
          other.results.conversions - one.results.conversions ||
          other.results.visits - one.results.visits ||
          one.name.localeCompare(other.name),
      );
    return {
      items: items.slice(0, campaignLimits.rows),
      more: names.length > campaignLimits.rows,
    };
  }

  /** What claiming names would bring, before anyone does. */
  async preview(orgId: string, userId: string, given: string[]): Promise<CampaignNamesPreview> {
    const scope = await this.access.require(orgId, userId, 'campaigns.manage');
    const cleaned = given.map((text) => normaliseTag(text) ?? '');
    const names = [...new Set(cleaned.filter(Boolean))];
    const [seen, owners] = await Promise.all([
      this.seen(scope, names),
      this.catalog.records(scope, names),
    ]);
    return {
      items: given.map((text, index) => {
        const name = cleaned[index] ?? '';
        const claimedBy = owners.get(name) ?? null;
        return {
          given: text,
          ...seen(name),
          problem: !name ? 'unusable' : claimedBy ? 'claimed' : null,
          claimedBy,
        };
      }),
    };
  }
}
