import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  campaignLimits,
  type createTrackingLink,
  type LinkTags,
  type TrackingLink,
  type TrackingLinkPage,
  type TrackingLinkPageQuery,
  type updateTrackingLink,
} from '@nithly/contracts';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { matchesText, paginate } from '../../common/pagination.js';
import { normalised } from '../../common/text.js';
import { type Config, CONFIG } from '../../config/config.js';
import { duplicateOn } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { holdsPersonalDetails, normaliseTag, VisitCounts } from '../analytics/index.js';
import {
  campaignIndexes,
  type CampaignLink,
  CampaignsRepository,
  type StoredLinkTags,
} from '../campaign-catalog/campaigns.repository.js';
import { FormCatalog } from '../form-catalog/index.js';
import { formPagePath } from '../hosted-forms/index.js';
import { ConversionCounts } from '../reports/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import { CampaignAvailability } from './campaign-availability.js';
import { CampaignNames, noResults } from './campaign-names.service.js';
import { campaignArchived, type Change, CampaignWork, invalid } from './campaign-work.js';

const tagNames = ['source', 'medium', 'campaign', 'content', 'term'] as const;
const linkMissing = () => new ApiException(404, 'not_found', 'Tracking link not found.');
const linkExists = (link?: CampaignLink) =>
  new ApiException(
    409,
    'campaign_link_exists',
    link
      ? `“${link.name}” already has these tags. Change one, such as the content tag, to tell them apart.`
      : 'A tracking link already has these tags.',
    link && { linkId: link._id, campaignId: link.campaignId },
  );

export const tagsOf = (tags: StoredLinkTags): LinkTags => ({
  source: tags.source,
  medium: tags.medium,
  campaign: tags.campaign,
  content: tags.content ?? null,
  term: tags.term ?? null,
});
/** The five tags as one key: what a link and its results share. */
export const tagKey = (tags: { [Name in (typeof tagNames)[number]]: string | null }) =>
  JSON.stringify(tagNames.map((name) => tags[name]));

/** The address to share: the page's own, with the tags after whatever it had. */
export const taggedUrl = (page: string, tags: LinkTags) => {
  const url = new URL(page);
  for (const name of tagNames) {
    const value = tags[name];
    if (value !== null) {
      url.searchParams.append(`utm_${name}`, value);
    }
  }
  return url.href;
};

/** Why a page can't be shared, or null. `hostnames`: the workspace's verified ones. */
export const pageProblem = (address: string, hostnames: ReadonlySet<string>) => {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return 'Enter a full page address, starting with https://.';
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    return 'Enter a page address that starts with https://.';
  }
  if (!hostnames.has(url.hostname)) {
    return 'Choose a page on one of your verified websites.';
  }
  if ([...url.searchParams.keys()].some((name) => name.toLowerCase().startsWith('utm_'))) {
    return 'Remove the utm_ tags from the address: Nithly adds them.';
  }
  let fragment = url.hash.slice(1);
  try {
    fragment = decodeURIComponent(fragment);
  } catch {
    // Read as it is.
  }
  if ([...url.searchParams.values(), fragment].some(holdsPersonalDetails)) {
    return 'Remove the email address or phone number from the address.';
  }
  return null;
};

/** Tracking links: addresses people share, told apart by five tags that never change. */
@Injectable()
export class CampaignLinks {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly names: CampaignNames,
    private readonly work: CampaignWork,
    private readonly access: AccessService,
    private readonly websites: WebsiteCatalog,
    private readonly forms: FormCatalog,
    private readonly visits: VisitCounts,
    private readonly conversions: ConversionCounts,
    private readonly availability: CampaignAvailability,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  formUrl(publicId: string) {
    return this.config.surfaces.public
      ? new URL(formPagePath(publicId), this.config.surfaces.public).href
      : null;
  }

  async create(change: Change, input: z.infer<typeof createTrackingLink>): Promise<TrackingLink> {
    await this.work.limit(change.userId);
    for (const name of tagNames) {
      const value = input.tags[name];
      // A tag stored differently from the one shared would never be matched to its link.
      if (value && normaliseTag(value) !== value) {
        throw invalid(
          `tags.${name}`,
          'Use letters, digits, dashes and dots, without contact details or long codes.',
        );
      }
    }
    let link: CampaignLink;
    try {
      link = await this.insert(change, input);
    } catch (error) {
      if (duplicateOn(error, campaignIndexes.linkOperation)) {
        return this.create(change, input);
      }
      if (duplicateOn(error, campaignIndexes.linkTags)) {
        throw linkExists();
      }
      if (duplicateOn(error, campaignIndexes.name)) {
        throw invalid('tags.campaign', 'Another campaign just took this name. Try again.');
      }
      throw error;
    }
    return this.one(await this.access.require(change.orgId, change.userId, 'campaigns.read'), link);
  }

  private insert(change: Change, input: z.infer<typeof createTrackingLink>) {
    const { campaignId, destination, operationId } = input;
    return this.work.transaction(change, 'campaigns.manage', async (scope, session) => {
      const links = this.repository.links(scope);
      const prior = await links.findOne({ operationId }, { session });
      if (prior) {
        return prior;
      }
      const campaign = await this.work.lock(scope, campaignId, session);
      if (campaign.archivedAt) {
        throw campaignArchived();
      }
      if ((await links.countDocuments({ campaignId }, { session })) >= campaignLimits.links) {
        throw invalid('name', `A campaign can have ${campaignLimits.links} tracking links.`);
      }
      if (destination.type === 'page') {
        const websites = await this.websites.withHostnames(scope, 1_000);
        const problem = pageProblem(
          destination.url,
          new Set(websites.flatMap(({ hostnames }) => hostnames)),
        );
        if (problem) {
          throw invalid('destination', problem);
        }
      } else if ((await this.forms.published(scope, { ids: [destination.formId] })).length === 0) {
        throw invalid('destination', 'Choose a published form.');
      }
      const { content, term } = input.tags;
      const tags = {
        source: input.tags.source,
        medium: input.tags.medium,
        campaign: input.tags.campaign ?? (await this.names.defaultFor(scope, campaign, session)),
        ...(content && { content }),
        ...(term && { term }),
      };
      const same = await links.findOne(
        {
          'tags.source': tags.source,
          'tags.medium': tags.medium,
          'tags.campaign': tags.campaign,
          'tags.content': content ?? { $exists: false },
          'tags.term': term ?? { $exists: false },
        },
        { session },
      );
      if (same) {
        throw linkExists(same);
      }
      const claimed = await this.names.claim(
        scope,
        campaignId,
        tags.campaign,
        change.userId,
        session,
      );
      if (claimed) {
        await this.work.record(session, change, 'campaign.name_added', campaignId, {
          name: tags.campaign,
        });
      }
      const now = new Date();
      const link: CampaignLink = {
        _id: randomUUID(),
        orgId: scope.orgId,
        campaignId,
        name: input.name,
        sortName: normalised(input.name),
        channel: input.channel,
        paid: input.paid,
        tags,
        destination:
          destination.type === 'page'
            ? { type: 'page', url: new URL(destination.url).href }
            : destination,
        createdBy: change.userId,
        createdAt: now,
        updatedAt: now,
        operationId,
      };
      await links.insertOne(link, { session });
      await this.work.record(session, change, 'campaign.link_created', campaignId, {
        linkId: link._id,
        channel: link.channel,
        paid: link.paid,
      });
      return link;
    });
  }

  async update(change: Change, linkId: string, input: z.infer<typeof updateTrackingLink>) {
    const link = await this.work.transaction(change, 'campaigns.manage', async (scope, session) => {
      const links = this.repository.links(scope);
      const found = await links.findOne({ _id: linkId }, { session });
      if (!found) {
        throw linkMissing();
      }
      const campaign = await this.work.lock(scope, found.campaignId, session);
      if (campaign.archivedAt) {
        throw campaignArchived();
      }
      const now = new Date();
      const archives = input.archived !== undefined && input.archived !== Boolean(found.archivedAt);
      const updated = await links.findOneAndUpdate(
        { _id: linkId },
        {
          $set: {
            updatedAt: now,
            ...(input.name && { name: input.name, sortName: normalised(input.name) }),
            ...(archives && input.archived && { archivedAt: now }),
          },
          ...(archives && !input.archived && { $unset: { archivedAt: true as const } }),
        },
        { session, returnDocument: 'after' },
      );
      await this.work.record(session, change, 'campaign.link_changed', found.campaignId, {
        linkId,
        renamed: input.name !== undefined && input.name !== found.name,
        archived: Boolean(updated?.archivedAt),
      });
      return updated ?? found;
    });
    return this.one(await this.access.require(change.orgId, change.userId, 'campaigns.read'), link);
  }

  private async one(scope: WorkspaceScope, link: CampaignLink) {
    const [view] = await this.views(scope, [link]);
    if (!view) {
      throw linkMissing();
    }
    return view;
  }

  private async views(scope: WorkspaceScope, links: CampaignLink[]): Promise<TrackingLink[]> {
    const formIds = links.flatMap(({ destination }) =>
      destination.type === 'form' ? [destination.formId] : [],
    );
    const [campaigns, forms] = await Promise.all([
      this.repository
        .campaigns(scope)
        .find(
          { _id: { $in: [...new Set(links.map(({ campaignId }) => campaignId))] } },
          { projection: { name: 1 } },
        )
        .toArray(),
      formIds.length === 0 ? [] : this.forms.findMany(scope, formIds),
    ]);
    return links.map((link) => {
      const { destination } = link;
      const tags = tagsOf(link.tags);
      const form =
        destination.type === 'form' && forms.find(({ _id }) => _id === destination.formId);
      const page =
        destination.type === 'page' ? destination.url : form ? this.formUrl(form.publicId) : null;
      return {
        id: link._id,
        campaign: {
          id: link.campaignId,
          name: campaigns.find(({ _id }) => _id === link.campaignId)?.name ?? '',
        },
        name: link.name,
        channel: link.channel,
        paid: link.paid,
        tags,
        destination: {
          type: destination.type,
          url: page,
          form: form ? { id: form._id, name: form.name } : null,
        },
        url: page && taggedUrl(page, tags),
        createdAt: link.createdAt.toISOString(),
        archivedAt: link.archivedAt?.toISOString() ?? null,
      };
    });
  }

  async page(
    orgId: string,
    userId: string,
    query: TrackingLinkPageQuery,
  ): Promise<TrackingLinkPage> {
    const scope = await this.access.require(orgId, userId, 'campaigns.read');
    const found = await paginate<CampaignLink>(
      (pipeline, options) =>
        this.repository
          .links(scope)
          .aggregate<{ items: CampaignLink[]; count: { total: number }[] }>(pipeline, options)
          .toArray(),
      [
        {
          $match: {
            ...(query.campaignId && { campaignId: query.campaignId }),
            ...(query.channel && { channel: query.channel }),
            ...(query.state !== 'all' && { archivedAt: { $exists: query.state === 'archived' } }),
          },
        },
        ...matchesText(query.q, ['name', 'tags.source', 'tags.campaign', 'tags.content']),
      ],
      query,
      query.sort === 'name' ? 'sortName' : query.sort,
      { operationId: 0 },
    );
    const now = new Date();
    const availability = await this.availability.read(scope, now);
    const [views, results] = await Promise.all([
      this.views(scope, found.items),
      this.results(scope, found.items, availability.ratesFrom),
    ]);
    return {
      ...found,
      items: views.map((view) => {
        const { measured, converted, ...counts } = results(view.tags);
        return {
          ...view,
          results: counts,
          conversion: { measured, converted },
          availability: availability.of(
            { first: new Date(view.createdAt), last: now },
            {
              noVisits: view.destination.type === 'form' && counts.visits === 0,
              conversions: counts.conversions,
            },
          ),
        };
      }),
    };
  }

  /** Those of these campaigns that have links, all of them to forms' own pages. */
  async formsOnly(scope: WorkspaceScope, campaignIds: string[]) {
    const rows = await this.repository
      .links(scope)
      .aggregate<{ _id: string; types: string[] }>([
        { $match: { campaignId: { $in: campaignIds } } },
        { $group: { _id: '$campaignId', types: { $addToSet: '$destination.type' } } },
      ])
      .toArray();
    return new Set(rows.flatMap(({ _id, types }) => (types.includes('page') ? [] : [_id])));
  }

  /** What each link brought: visits and responses that arrived with exactly its tags. */
  private async results(scope: WorkspaceScope, links: CampaignLink[], ratesFrom: Date | null) {
    if (links.length === 0) {
      return () => ({ ...noResults, measured: 0, converted: 0 });
    }
    const names = [...new Set(links.map(({ tags }) => tags.campaign))];
    const only = (path: string) => ({
      $or: links.map(({ tags }) =>
        Object.fromEntries(
          Object.entries(tagsOf(tags)).map(([name, value]) => [`${path}.${name}`, value]),
        ),
      ),
    });
    const [visits, conversions] = await Promise.all([
      this.visits.byTags(scope, { names, ratesFrom }, links.length, only('utm')),
      this.conversions.byTags(scope, { names }, links.length, only('attribution.converting.utm')),
    ]);
    const visited = new Map(visits.map((row) => [tagKey(row.tags), row]));
    const converted = new Map(conversions.map((row) => [tagKey(row.tags), row]));
    return (tags: LinkTags) => {
      const key = tagKey(tags);
      return {
        visits: visited.get(key)?.visits ?? 0,
        conversions: converted.get(key)?.conversions ?? 0,
        newContacts: converted.get(key)?.newContacts ?? 0,
        measured: visited.get(key)?.measured ?? 0,
        converted: visited.get(key)?.converted ?? 0,
      };
    };
  }
}
