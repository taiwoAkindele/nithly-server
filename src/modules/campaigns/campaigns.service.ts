import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type {
  CampaignDetail,
  CampaignExportRequest,
  CampaignOptions,
  CampaignPage,
  CampaignPageQuery,
  CampaignRow,
  createCampaign,
  updateCampaign,
} from '@nithly/contracts';
import type { ClientSession, Document } from 'mongodb';
import type { z } from 'zod';
import { ApiException } from '../../common/http.js';
import { matchesText, paginate } from '../../common/pagination.js';
import { normalised } from '../../common/text.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { duplicateOn } from '../../database/database.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import { People } from '../../platform/access/people.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { Events } from '../../platform/jobs/events.js';
import { GiveUp } from '../../platform/jobs/job-queue.js';
import { JobRunner } from '../../platform/jobs/job-runner.js';
import {
  type Campaign,
  campaignIndexes,
  CampaignsRepository,
} from '../campaign-catalog/campaigns.repository.js';
import { FormCatalog } from '../form-catalog/index.js';
import { memberRemoved } from '../organizations/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import { CampaignAvailability } from './campaign-availability.js';
import { CampaignLinks } from './campaign-links.service.js';
import { CampaignNames, noResults } from './campaign-names.service.js';
import { stateFilter, stateOf } from './campaign-state.js';
import { type Change, CampaignWork, invalid } from './campaign-work.js';

export const campaignUnassignJob = 'campaigns.unassign';
const choices = 1_000;

export const campaignStale = () =>
  new ApiException(
    409,
    'stale_campaign',
    'Someone else changed this campaign since you opened it. Check their changes and try again.',
  );
const datesReversed = () => invalid('endsOn', 'The end date is before the start date.');

/** What a list finds: a pipeline over one workspace's campaigns. */
export const campaignFilter = (
  query: CampaignExportRequest,
  userId: string,
  today: string,
): Document[] => [
  {
    $match: {
      $and: [
        stateFilter(query.state, today),
        ...(query.owner
          ? [
              {
                ownerId:
                  query.owner === 'none'
                    ? { $exists: false }
                    : query.owner === 'me'
                      ? userId
                      : query.owner,
              },
            ]
          : []),
        // Its dates touch the period; one without any dates never does.
        ...(query.from || query.to
          ? [
              { $or: [{ startsOn: { $exists: true } }, { endsOn: { $exists: true } }] },
              ...(query.to ? [{ startsOn: { $not: { $gt: query.to } } }] : []),
              ...(query.from ? [{ endsOn: { $not: { $lt: query.from } } }] : []),
            ]
          : []),
      ],
    },
  },
  ...matchesText(normalised(query.q), ['sortName']),
];
export const campaignSortKey = (sort: CampaignExportRequest['sort']) =>
  sort === 'name' ? 'sortName' : sort;

/** Campaigns themselves: their details, their states, and the lists that show them. */
@Injectable()
export class Campaigns implements OnModuleInit {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly names: CampaignNames,
    private readonly links: CampaignLinks,
    private readonly work: CampaignWork,
    private readonly availability: CampaignAvailability,
    private readonly access: AccessService,
    private readonly people: People,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly forms: FormCatalog,
    private readonly websites: WebsiteCatalog,
    private readonly events: Events,
    private readonly runner: JobRunner,
  ) {}

  onModuleInit() {
    this.events.subscribe(memberRemoved, { job: campaignUnassignJob });
    this.runner.register(campaignUnassignJob, async ({ orgId, payload }) => {
      const userId = payload['userId'];
      if (!orgId || typeof userId !== 'string') {
        throw new GiveUp('invalid_payload');
      }
      await this.repository
        .campaigns(systemScope(orgId, 'job'))
        .updateMany({ ownerId: userId }, { $unset: { ownerId: true }, $inc: { lockSequence: 1 } });
    });
  }

  private async requireOwner(scope: WorkspaceScope, ownerId: string, session: ClientSession) {
    const membership = await this.workspacesRepository
      .memberships(scope)
      .findOne({ userId: ownerId }, { session });
    if (!membership || !allows(membership, 'campaigns.read')) {
      throw invalid('ownerId', 'Choose someone who can see campaigns.');
    }
  }

  private async requireForms(scope: WorkspaceScope, goals: Campaign['goals']) {
    const ids = [...new Set(goals.flatMap(({ formIds }) => formIds))];
    if (ids.length > 0 && (await this.forms.labels(scope, ids)).length !== ids.length) {
      throw invalid('goals', 'Choose forms from this workspace.');
    }
  }

  async create(change: Change, input: z.infer<typeof createCampaign>): Promise<{ id: string }> {
    await this.work.limit(change.userId);
    const { ownerId, startsOn, endsOn, objective, budget, operationId, ...details } = input;
    try {
      return await this.work.transaction(change, 'campaigns.manage', async (scope, session) => {
        if (budget) {
          await this.access.require(change.orgId, change.userId, 'campaigns.budget.manage', {
            session,
          });
        }
        const campaigns = this.repository.campaigns(scope);
        const prior = await campaigns.findOne({ operationId }, { session });
        if (prior) {
          return { id: prior._id };
        }
        if (ownerId) {
          await this.requireOwner(scope, ownerId, session);
        }
        await this.requireForms(scope, details.goals);
        const amount = budget?.amount ?? null;
        const currency =
          amount === null
            ? undefined
            : await this.work.currencyFor(change, scope, {}, budget?.currency, session);
        const now = new Date();
        const _id = randomUUID();
        await campaigns.insertOne(
          {
            _id,
            orgId: scope.orgId,
            ...details,
            sortName: normalised(details.name),
            ...(objective && { objective }),
            ...(ownerId && { ownerId }),
            ...(startsOn && { startsOn }),
            ...(endsOn && { endsOn }),
            ...(amount !== null && { budget: amount }),
            ...(currency && { currency }),
            createdBy: change.userId,
            createdAt: now,
            updatedBy: change.userId,
            updatedAt: now,
            revision: 0,
            lockSequence: 0,
            operationId,
          },
          { session },
        );
        await this.work.record(session, change, 'campaign.created', _id);
        if (amount !== null) {
          await this.work.record(session, change, 'campaign.budget_changed', _id, { set: true });
        }
        return { id: _id };
      });
    } catch (error) {
      if (duplicateOn(error, campaignIndexes.operation)) {
        return this.create(change, input);
      }
      throw error;
    }
  }

  async update(change: Change, campaignId: string, input: z.infer<typeof updateCampaign>) {
    const { revision, ...given } = input;
    await this.work.change(
      change,
      'campaigns.manage',
      campaignId,
      async (scope, campaign, session) => {
        if (campaign.revision !== revision) {
          throw campaignStale();
        }
        const entries = Object.entries(given).filter(([, value]) => value !== undefined);
        if (entries.length === 0) {
          return;
        }
        const next = {
          startsOn: given.startsOn === undefined ? campaign.startsOn : given.startsOn,
          endsOn: given.endsOn === undefined ? campaign.endsOn : given.endsOn,
        };
        if (next.startsOn && next.endsOn && next.endsOn < next.startsOn) {
          throw datesReversed();
        }
        if (given.ownerId && given.ownerId !== campaign.ownerId) {
          await this.requireOwner(scope, given.ownerId, session);
        }
        if (given.goals) {
          await this.requireForms(scope, given.goals);
        }
        const removed = entries.filter(([, value]) => value === null).map(([key]) => key);
        await this.repository.campaigns(scope).updateOne(
          { _id: campaignId },
          {
            $set: {
              ...Object.fromEntries(entries.filter(([, value]) => value !== null)),
              ...(given.name && { sortName: normalised(given.name) }),
              updatedAt: new Date(),
              updatedBy: change.userId,
            },
            ...(removed.length > 0 && {
              $unset: Object.fromEntries(removed.map((key) => [key, true as const])),
            }),
            $inc: { revision: 1 },
          },
          { session },
        );
        await this.work.record(session, change, 'campaign.updated', campaignId, {
          fields: entries.map(([key]) => key).join(', '),
        });
      },
    );
  }

  private set(
    scope: WorkspaceScope,
    change: Change,
    campaignId: string,
    update: { $set?: Partial<Campaign>; $unset?: Partial<Record<keyof Campaign, true>> },
    session: ClientSession,
  ) {
    return this.repository.campaigns(scope).updateOne(
      { _id: campaignId },
      {
        ...update,
        $set: { ...update.$set, updatedAt: new Date(), updatedBy: change.userId },
        $inc: { revision: 1 },
      },
      { session },
    );
  }

  /** Starts a draft, or a campaign someone ended. One already running is left as it is. */
  async start(change: Change, campaignId: string) {
    await this.work.change(
      change,
      'campaigns.manage',
      campaignId,
      async (scope, campaign, session) => {
        const now = new Date();
        const { today } = await this.work.workspace(scope, now, session);
        const state = stateOf(campaign, today);
        if (state === 'active' || state === 'scheduled') {
          return;
        }
        if (campaign.endsOn && campaign.endsOn < today) {
          throw invalid('endsOn', 'Its end date has passed. Choose a later one, then start it.');
        }
        await this.set(
          scope,
          change,
          campaignId,
          { $set: { startedAt: campaign.startedAt ?? now }, $unset: { endedAt: true } },
          session,
        );
        await this.work.record(session, change, 'campaign.started', campaignId);
      },
    );
  }

  /** Ends a campaign before its dates do. One already ended is left as it is. */
  async end(change: Change, campaignId: string) {
    await this.work.change(
      change,
      'campaigns.manage',
      campaignId,
      async (scope, campaign, session) => {
        const now = new Date();
        const { today } = await this.work.workspace(scope, now, session);
        const state = stateOf(campaign, today);
        if (state === 'draft') {
          throw new ApiException(409, 'conflict', 'This campaign hasn’t started.');
        }
        if (state === 'ended') {
          return;
        }
        await this.set(scope, change, campaignId, { $set: { endedAt: now } }, session);
        await this.work.record(session, change, 'campaign.ended', campaignId);
      },
    );
  }

  /** Puts a campaign away, or back where its dates say it is. Its results never change. */
  async setArchived(change: Change, campaignId: string, archived: boolean) {
    await this.work.change(
      change,
      'campaigns.manage',
      campaignId,
      async (scope, campaign, session) => {
        if (Boolean(campaign.archivedAt) === archived) {
          return;
        }
        await this.set(
          scope,
          change,
          campaignId,
          archived ? { $set: { archivedAt: new Date() } } : { $unset: { archivedAt: true } },
          session,
        );
        await this.work.record(
          session,
          change,
          archived ? 'campaign.archived' : 'campaign.restored',
          campaignId,
        );
      },
      { archived: true },
    );
  }

  async detail(orgId: string, userId: string, campaignId: string): Promise<CampaignDetail> {
    const scope = await this.access.require(orgId, userId, 'campaigns.read');
    const campaign = await this.work.find(scope, campaignId);
    const [person, { today }, money, names, linked] = await Promise.all([
      this.people.find([campaign.ownerId, campaign.createdBy, campaign.updatedBy]),
      this.work.workspace(scope),
      this.work.money(scope, [campaign]),
      this.repository
        .names(scope)
        .find({ campaignId }, { sort: { claimedAt: 1, _id: 1 } })
        .toArray(),
      this.repository.links(scope).distinct('tags.campaign', { campaignId }),
    ]);
    const used = new Set<unknown>(linked);
    return {
      ...this.row(campaign, today, person(campaign.ownerId), money(campaign)),
      revision: campaign.revision,
      description: campaign.description,
      audience: campaign.audience,
      goals: campaign.goals,
      startedAt: campaign.startedAt?.toISOString() ?? null,
      endedAt: campaign.endedAt?.toISOString() ?? null,
      archivedAt: campaign.archivedAt?.toISOString() ?? null,
      createdBy: person(campaign.createdBy),
      updatedBy: person(campaign.updatedBy),
      names: names.map(({ _id, name, claimedAt }) => ({
        id: _id,
        name,
        claimedAt: claimedAt.toISOString(),
        linked: used.has(name),
      })),
    };
  }

  private row(
    campaign: Campaign,
    today: string,
    owner: CampaignRow['owner'],
    money: CampaignRow['money'],
  ): Omit<CampaignRow, 'results' | 'conversion' | 'availability'> {
    return {
      id: campaign._id,
      name: campaign.name,
      state: stateOf(campaign, today),
      objective: campaign.objective ?? null,
      owner,
      startsOn: campaign.startsOn ?? null,
      endsOn: campaign.endsOn ?? null,
      createdAt: campaign.createdAt.toISOString(),
      updatedAt: campaign.updatedAt.toISOString(),
      money,
    };
  }

  /** Campaigns as lists show them, with everything ever credited to each one's names. */
  async rows(scope: WorkspaceScope, campaigns: Campaign[]): Promise<CampaignRow[]> {
    if (campaigns.length === 0) {
      return [];
    }
    const now = new Date();
    const campaignIds = campaigns.map(({ _id }) => _id);
    const [claims, availability, formsOnly] = await Promise.all([
      this.repository
        .names(scope)
        .find({ campaignId: { $in: campaignIds } })
        .toArray(),
      this.availability.read(scope, now),
      this.links.formsOnly(scope, campaignIds),
    ]);
    const [person, { today }, money, results] = await Promise.all([
      this.people.find(campaigns.map(({ ownerId }) => ownerId)),
      this.work.workspace(scope),
      this.work.money(scope, campaigns),
      this.names.results(
        scope,
        claims.map(({ name }) => name),
        availability.ratesFrom,
      ),
    ]);
    return campaigns.map((campaign) => {
      const mine = claims
        .filter(({ campaignId }) => campaignId === campaign._id)
        .flatMap(({ name }) => results.get(name) ?? []);
      const { measured, converted, ...counts } = mine.reduce(
        (all, row) => ({
          visits: all.visits + row.visits,
          conversions: all.conversions + row.conversions,
          newContacts: all.newContacts + row.newContacts,
          measured: all.measured + row.measured,
          converted: all.converted + row.converted,
        }),
        { ...noResults, measured: 0, converted: 0 },
      );
      const first = new Date(
        Math.min(campaign.createdAt.getTime(), ...mine.map((row) => row.first.getTime())),
      );
      return {
        ...this.row(campaign, today, person(campaign.ownerId), money(campaign)),
        results: counts,
        conversion: { measured, converted },
        availability: availability.of(
          { first, last: now },
          {
            noVisits: counts.visits === 0 && formsOnly.has(campaign._id),
            conversions: counts.conversions,
          },
        ),
      };
    });
  }

  async page(orgId: string, userId: string, query: CampaignPageQuery): Promise<CampaignPage> {
    const scope = await this.access.require(orgId, userId, 'campaigns.read');
    const { today } = await this.work.workspace(scope);
    const found = await paginate<Campaign>(
      (pipeline, options) =>
        this.repository
          .campaigns(scope)
          .aggregate<{ items: Campaign[]; count: { total: number }[] }>(pipeline, options)
          .toArray(),
      campaignFilter(query, userId, today),
      query,
      campaignSortKey(query.sort),
      { description: 0, audience: 0 },
    );
    return { ...found, items: await this.rows(scope, found.items) };
  }

  async options(orgId: string, userId: string): Promise<CampaignOptions> {
    const scope = await this.access.require(orgId, userId, 'campaigns.read');
    const [people, forms, websites, { currency }] = await Promise.all([
      this.people.who(scope, 'campaigns.read'),
      this.forms.published(scope, { limit: choices }),
      this.websites.withHostnames(scope, choices),
      this.work.workspace(scope),
    ]);
    return {
      people,
      forms: forms.map(({ _id, name, publicId }) => ({
        id: _id,
        name,
        url: this.links.formUrl(publicId),
      })),
      websites,
      currency: currency ?? null,
    };
  }
}
