import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type addCampaignAsset,
  type AssetCampaigns,
  type Availability,
  type CampaignAsset,
  type CampaignAssetType,
  campaignLimits,
  type CampaignPerformanceQuery,
} from '@nithly/contracts';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { duplicateOn } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import {
  hidesSomething,
  normalisePath,
  pathRules,
  samePath,
  VisitCounts,
} from '../analytics/index.js';
import { CampaignCatalog } from '../campaign-catalog/index.js';
import {
  campaignIndexes,
  CampaignsRepository,
  pageRef,
  readPage,
} from '../campaign-catalog/campaigns.repository.js';
import { FormCatalog } from '../form-catalog/index.js';
import { ConversionCounts, type ConversionFilter } from '../reports/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import { CampaignAvailability } from './campaign-availability.js';
import { stateOf } from './campaign-state.js';
import { type Change, CampaignWork, invalid } from './campaign-work.js';

type Input = z.infer<typeof addCampaignAsset>;
type Shown = Pick<CampaignAsset, 'label' | 'website' | 'formId' | 'archived'> & {
  /** Less than everything is counted for it, whatever the period. */
  counted?: 'earlier' | 'never';
};
/** The address of a cleaned page stands for every page under it: its visits aren't one page's. */
const ownPage = (ref: string) => !hidesSomething(readPage(ref).path);

/**
 * One type of thing a campaign can use. Everything about a type is behind this: how it is named
 * within the campaign, whether it exists, how it is shown and what is counted for it. Email or
 * landing pages would each be one more of these, without a change to campaigns themselves.
 */
export type AssetKind = {
  unit: CampaignAsset['unit'];
  /** What names it within its type, or a refusal if it isn't the workspace's to add. */
  reference(scope: WorkspaceScope, input: Input): Promise<string>;
  /** Those that still exist, by reference. */
  show(scope: WorkspaceScope, refs: string[]): Promise<Map<string, Shown>>;
  count(
    scope: WorkspaceScope,
    refs: string[],
    filter: ConversionFilter,
  ): Promise<Map<string, number>>;
};

/** What is known of an asset's number, given that a rule hides its page's address. */
const lessened = (known: Availability, counted: Shown['counted']): Availability => {
  if (counted === 'never') {
    return { state: 'unavailable', from: null };
  }
  return counted === 'earlier' && known.state === 'complete'
    ? { state: 'partial', from: null }
    : known;
};

@Injectable()
export class CampaignAssets {
  private readonly kinds: Record<CampaignAssetType, AssetKind> = {
    form: {
      unit: 'conversions',
      reference: async (scope, input) => {
        if (input.type !== 'form' || !(await this.forms.find(scope, input.formId))) {
          throw invalid('formId', 'Choose a form from this workspace.');
        }
        return input.formId;
      },
      show: async (scope, refs) => {
        const forms = await this.forms.labels(scope, refs);
        const websites = await this.websites.names(
          scope,
          forms.map(({ websiteId }) => websiteId),
        );
        return new Map(
          forms.map(({ _id, name, status, websiteId }) => [
            _id,
            {
              label: name,
              website: { id: websiteId, name: websites.get(websiteId) ?? '' },
              formId: _id,
              archived: status === 'archived',
            },
          ]),
        );
      },
      count: async (scope, refs, filter) =>
        new Map(
          [...(await this.conversions.byForm(scope, refs, filter))].map(([id, row]) => [
            id,
            row.conversions,
          ]),
        ),
    },
    page: {
      unit: 'visits',
      reference: async (scope, input) => {
        const website =
          input.type === 'page' ? await this.websites.find(scope, input.websiteId) : null;
        if (input.type !== 'page' || !website) {
          throw invalid('websiteId', 'Choose a website from this workspace.');
        }
        const path = normalisePath(input.path, pathRules(website.hiddenPaths));
        // Kept as it is recorded, or its visits would never be found.
        if (!path || hidesSomething(path)) {
          throw invalid(
            'path',
            'Enter a page’s path, such as /offers/december. Addresses with codes, numbers or personal details, and those this website hides, aren’t recorded in full.',
          );
        }
        return pageRef(input.websiteId, path);
      },
      show: async (scope, refs) => {
        const websites = await this.websites.summaries(scope, {
          ids: refs.map((ref) => readPage(ref).websiteId),
        });
        return new Map(
          refs.flatMap((ref) => {
            const { websiteId, path } = readPage(ref);
            const website = websites.find(({ _id }) => _id === websiteId);
            const hidden = website && normalisePath(path, pathRules(website.hiddenPaths)) !== path;
            return website
              ? [
                  [
                    ref,
                    {
                      label: path,
                      website: { id: websiteId, name: website.name },
                      formId: null,
                      archived: website.status === 'archived',
                      ...(!ownPage(ref)
                        ? { counted: 'never' as const }
                        : hidden && { counted: 'earlier' as const }),
                    },
                  ] as const,
                ]
              : [];
          }),
        );
      },
      count: (scope, refs, { names, first, last }) =>
        this.visits.byLandingPage(scope, refs.filter(ownPage).map(readPage), {
          names,
          first,
          last,
        }),
    },
  };

  constructor(
    private readonly repository: CampaignsRepository,
    private readonly catalog: CampaignCatalog,
    private readonly work: CampaignWork,
    private readonly access: AccessService,
    private readonly forms: FormCatalog,
    private readonly websites: WebsiteCatalog,
    private readonly visits: VisitCounts,
    private readonly conversions: ConversionCounts,
    private readonly availability: CampaignAvailability,
  ) {}

  async add(change: Change, campaignId: string, input: Input): Promise<{ id: string }> {
    await this.work.limit(change.userId);
    return this.work
      .change(change, 'campaigns.manage', campaignId, async (scope, _campaign, session) => {
        const ref = await this.kinds[input.type].reference(scope, input);
        const assets = this.repository.assets(scope);
        // A page is the same one in capital letters: its visits are counted either way.
        const existing = (
          await assets
            .find(
              { campaignId, type: input.type },
              { session, projection: { ref: 1 }, limit: campaignLimits.assets },
            )
            .toArray()
        ).find((asset) => samePath(asset.ref, ref));
        if (existing) {
          return { id: existing._id };
        }
        if ((await assets.countDocuments({ campaignId }, { session })) >= campaignLimits.assets) {
          throw invalid('type', `A campaign can have ${campaignLimits.assets} assets.`);
        }
        const _id = randomUUID();
        await assets.insertOne(
          {
            _id,
            orgId: scope.orgId,
            campaignId,
            type: input.type,
            ref,
            addedBy: change.userId,
            addedAt: new Date(),
          },
          { session },
        );
        await this.work.record(session, change, 'campaign.asset_added', campaignId, {
          assetId: _id,
          type: input.type,
        });
        return { id: _id };
      })
      .catch((error: unknown) => {
        if (duplicateOn(error, campaignIndexes.asset)) {
          return this.add(change, campaignId, input);
        }
        throw error;
      });
  }

  async remove(change: Change, campaignId: string, assetId: string) {
    await this.work.change(
      change,
      'campaigns.manage',
      campaignId,
      async (scope, _campaign, session) => {
        const removed = await this.repository
          .assets(scope)
          .findOneAndDelete({ _id: assetId, campaignId }, { session });
        if (!removed) {
          throw new ApiException(404, 'not_found', 'Asset not found.');
        }
        await this.work.record(session, change, 'campaign.asset_removed', campaignId, {
          assetId,
          type: removed.type,
        });
      },
    );
  }

  /** A campaign's assets, each with everything it received and the part from the campaign. */
  async list(
    scope: WorkspaceScope,
    campaignId: string,
    { model, first, last }: { first: Date; last: Date } & Pick<CampaignPerformanceQuery, 'model'>,
  ): Promise<CampaignAsset[]> {
    const assets = await this.repository
      .assets(scope)
      .find({ campaignId }, { sort: { addedAt: 1, _id: 1 }, limit: campaignLimits.assets })
      .toArray();
    const [names, availability] = await Promise.all([
      this.catalog.names(scope, campaignId),
      this.availability.read(scope),
    ]);
    const views = await Promise.all(
      (Object.keys(this.kinds) as CampaignAssetType[]).map(async (type) => {
        const mine = assets.filter((asset) => asset.type === type);
        if (mine.length === 0) {
          return [];
        }
        const kind = this.kinds[type];
        const refs = mine.map(({ ref }) => ref);
        const [shown, all, fromCampaign] = await Promise.all([
          kind.show(scope, refs),
          kind.count(scope, refs, { first, last }),
          kind.count(scope, refs, { names, model, first, last }),
        ]);
        return mine.flatMap((asset) => {
          const { counted, ...view } = shown.get(asset.ref) ?? {};
          const credited = fromCampaign.get(asset.ref) ?? 0;
          const { visits, conversions } = availability.of(
            { first, last },
            { conversions: credited },
          );
          return 'label' in view
            ? [
                {
                  id: asset._id,
                  type,
                  ...view,
                  unit: kind.unit,
                  all: all.get(asset.ref) ?? 0,
                  fromCampaign: credited,
                  availability: lessened(kind.unit === 'visits' ? visits : conversions, counted),
                  addedAt: asset.addedAt.toISOString(),
                },
              ]
            : [];
        });
      }),
    );
    return views.flat();
  }

  /** The campaigns that use something, for its own page. */
  async campaignsOf(
    orgId: string,
    userId: string,
    { type, ref }: { type: CampaignAssetType; ref: string },
  ): Promise<AssetCampaigns> {
    const scope = await this.access.require(orgId, userId, 'campaigns.read');
    const assets = await this.repository
      .assets(scope)
      .find({ type, ref }, { sort: { addedAt: -1 }, limit: campaignLimits.rows })
      .toArray();
    const [campaigns, { today }] = await Promise.all([
      this.repository
        .campaigns(scope)
        .find({ _id: { $in: assets.map(({ campaignId }) => campaignId) } })
        .toArray(),
      this.work.workspace(scope),
    ]);
    return {
      items: assets.flatMap(({ _id, campaignId }) => {
        const campaign = campaigns.find((item) => item._id === campaignId);
        return campaign
          ? [
              {
                assetId: _id,
                campaign: { id: campaignId, name: campaign.name },
                state: stateOf(campaign, today),
              },
            ]
          : [];
      }),
    };
  }
}
