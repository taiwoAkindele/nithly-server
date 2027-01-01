import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { ApiException } from '../../common/http.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { CampaignsRepository, pageRef, readPage } from './campaigns.repository.js';

export const campaignMissing = () => new ApiException(404, 'not_found', 'Campaign not found.');

/** A campaign as other pages name it. */
export type CampaignRecord = { id: string; name: string };

/**
 * Which campaign a recorded name belongs to, for modules that count or list by campaign. It
 * reads only what campaigns store, so nothing here depends on those modules.
 */
@Injectable()
export class CampaignCatalog {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly access: AccessService,
  ) {}

  /** The names that belong to a campaign, for a member who may see it. */
  async namesFor(scope: WorkspaceScope, campaignId: string) {
    const { orgId, membership } = scope;
    await this.access.require(orgId, membership.userId, 'campaigns.read');
    const campaign = await this.repository
      .campaigns(scope)
      .findOne({ _id: campaignId }, { projection: { _id: 1 } });
    if (!campaign) {
      throw campaignMissing();
    }
    return this.names(scope, campaignId);
  }

  /** The addresses of a website's pages that campaigns use, for a member who may see campaigns. */
  async pages(scope: WorkspaceScope, websiteId: string) {
    if (!allows(scope.membership, 'campaigns.read')) {
      return [];
    }
    const assets = await this.pageAssets(scope, websiteId).toArray();
    return [...new Set(assets.map(({ ref }) => readPage(ref).path))];
  }

  private pageAssets(
    scope: WorkspaceScope,
    websiteId: string,
    filter = {},
    session?: ClientSession,
  ) {
    return this.repository.assets(scope).find(
      // Everything that begins with the website: `;` comes right after `:`.
      { ...filter, type: 'page', ref: { $gte: pageRef(websiteId, ''), $lt: `${websiteId};` } },
      { sort: { addedAt: 1, _id: 1 }, ...(session && { session }) },
    );
  }

  /**
   * Gives the pages campaigns use their cleaned addresses, or only counts those it would change.
   * Two pages of one campaign that become the same one are merged into the first that was added,
   * in one step per campaign: a campaign never counts a page twice, or loses it.
   */
  async cleanPages(
    scope: WorkspaceScope,
    websiteId: string,
    clean: (path: string) => string,
    change: (work: (session: ClientSession) => Promise<number>) => Promise<number> | undefined,
  ) {
    const cleaned = (ref: string) => pageRef(websiteId, clean(readPage(ref).path));
    const all = await this.pageAssets(scope, websiteId).toArray();
    const unclean = all.filter(({ ref }) => cleaned(ref) !== ref);
    const counts = { read: all.length, changed: unclean.length, merged: 0 };
    for (const campaignId of new Set(unclean.map((asset) => asset.campaignId))) {
      const merged = await change(async (session) => {
        const kept = new Map<string, string>();
        const assets = this.repository.assets(scope);
        const own = await this.pageAssets(scope, websiteId, { campaignId }, session).toArray();
        const extra = own.filter(({ _id, ref }) => {
          const first = kept.get(cleaned(ref));
          kept.set(cleaned(ref), first ?? _id);
          return first !== undefined;
        });
        // First, so that no two are ever the same.
        await assets.deleteMany({ _id: { $in: extra.map(({ _id }) => _id) } }, { session });
        for (const { _id, ref } of own.filter((asset) => !extra.includes(asset))) {
          if (cleaned(ref) !== ref) {
            await assets.updateOne({ _id }, { $set: { ref: cleaned(ref) } }, { session });
          }
        }
        return extra.length;
      });
      counts.merged += merged ?? 0;
    }
    return counts;
  }

  async names(scope: WorkspaceScope, campaignId: string, session?: ClientSession) {
    const claims = await this.repository
      .names(scope)
      .find({ campaignId }, { projection: { name: 1 }, ...(session && { session }) })
      .toArray();
    return claims.map(({ name }) => name);
  }

  /**
   * The campaigns these names belong to. Someone who can't see campaigns gets none, exactly as
   * for a name that belongs to no campaign, so an answer never says that one exists.
   */
  async records(scope: WorkspaceScope, names: Iterable<string | null | undefined>) {
    const wanted = [...new Set(names)].filter((name) => typeof name === 'string');
    const found = new Map<string, CampaignRecord>();
    if (wanted.length === 0 || !allows(scope.membership, 'campaigns.read')) {
      return found;
    }
    const claims = await this.repository
      .names(scope)
      .find({ name: { $in: wanted } }, { projection: { name: 1, campaignId: 1 } })
      .toArray();
    const campaigns = await this.repository
      .campaigns(scope)
      .find(
        { _id: { $in: [...new Set(claims.map(({ campaignId }) => campaignId))] } },
        { projection: { name: 1 } },
      )
      .toArray();
    const byId = new Map(campaigns.map(({ _id, name }) => [_id, { id: _id, name }]));
    for (const { name, campaignId } of claims) {
      const campaign = byId.get(campaignId);
      if (campaign) {
        found.set(name, campaign);
      }
    }
    return found;
  }
}
