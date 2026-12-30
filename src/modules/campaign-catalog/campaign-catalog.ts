import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { ApiException } from '../../common/http.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { CampaignsRepository } from './campaigns.repository.js';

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
