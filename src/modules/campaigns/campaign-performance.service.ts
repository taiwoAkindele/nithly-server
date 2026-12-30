import { Injectable } from '@nestjs/common';
import {
  analyticsRetentionDefaults,
  type CampaignAsset,
  type CampaignGoalProgress,
  campaignLimits,
  type CampaignPerformance,
  type CampaignPerformanceQuery,
  type CampaignResults,
} from '@nithly/contracts';
import { addDays, localDate, reportPeriod, startOfDay } from '../../common/calendar.js';
import type { ResultTags } from '../../common/result-tags.js';
import { AccessService, allows } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { VisitCounts } from '../analytics/index.js';
import { CampaignCatalog } from '../campaign-catalog/index.js';
import { type Campaign, CampaignsRepository } from '../campaign-catalog/campaigns.repository.js';
import { ContactEngagement } from '../contacts/index.js';
import { FormCatalog } from '../form-catalog/index.js';
import { CollectionGate } from '../privacy/index.js';
import { ConversionCounts } from '../reports/index.js';
import { CampaignAssets } from './campaign-assets.service.js';
import { tagKey, tagsOf } from './campaign-links.service.js';
import { CampaignNames, noResults } from './campaign-names.service.js';
import { CampaignWork } from './campaign-work.js';

/** Tag combinations read for one breakdown; whatever is past them stays in the "other" rows. */
const combinations = 1_000;
const sum = (one: CampaignResults, other: CampaignResults): CampaignResults => ({
  visits: one.visits + other.visits,
  conversions: one.conversions + other.conversions,
  newContacts: one.newContacts + other.newContacts,
});
/** What a total has beyond the rows shown, so rows and "other" always add up to it. */
const rest = (total: CampaignResults, shown: CampaignResults[]): CampaignResults => {
  const listed = shown.reduce(sum, noResults);
  return {
    visits: Math.max(0, total.visits - listed.visits),
    conversions: Math.max(0, total.conversions - listed.conversions),
    newContacts: Math.max(0, total.newContacts - listed.newContacts),
  };
};
const busiest = (one: CampaignResults, other: CampaignResults) =>
  other.conversions - one.conversions || other.visits - one.visits;

/**
 * A campaign's results. Nothing is counted here: visits come from analytics and conversions
 * from reports, by the same rules as every report, limited to the campaign's names.
 */
@Injectable()
export class CampaignResultsReader {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly catalog: CampaignCatalog,
    private readonly names: CampaignNames,
    private readonly assets: CampaignAssets,
    private readonly work: CampaignWork,
    private readonly access: AccessService,
    private readonly visits: VisitCounts,
    private readonly conversions: ConversionCounts,
    private readonly contacts: ContactEngagement,
    private readonly forms: FormCatalog,
    private readonly gate: CollectionGate,
  ) {}

  /** The days asked for; for everything, from the first result to today. */
  private async period(
    scope: WorkspaceScope,
    campaign: Campaign,
    names: string[],
    query: CampaignPerformanceQuery,
    now: Date,
  ) {
    const { timeZone, today } = await this.work.workspace(scope, now);
    if (!query.all) {
      return { timeZone, ...reportPeriod(query, timeZone, now) };
    }
    const seen = [...(await this.names.results(scope, names)).values()];
    // Results under the first-touch model are never earlier than the first visit or response.
    const first = Math.min(campaign.createdAt.getTime(), ...seen.map((row) => row.first.getTime()));
    const from = localDate(new Date(first), timeZone);
    return { timeZone, ...reportPeriod({ from, to: today }, timeZone, now) };
  }

  async performance(
    orgId: string,
    userId: string,
    campaignId: string,
    query: CampaignPerformanceQuery,
    now = new Date(),
  ): Promise<CampaignPerformance> {
    const scope = await this.access.require(orgId, userId, 'campaigns.read');
    const campaign = await this.work.find(scope, campaignId);
    const names = await this.catalog.names(scope, campaignId);
    const { model } = query;
    const period = await this.period(scope, campaign, names, query, now);
    const { first, last, starts, boundaries } = period;
    const visitFilter = { names, first, last };
    const filter = { ...visitFilter, model };
    const [visited, converted, visitTags, conversionTags, existingContacts, contactsReady] =
      await Promise.all([
        this.visits.overTime(scope, visitFilter, boundaries),
        this.conversions.overTime(scope, filter, boundaries),
        this.visits.byTags(scope, visitFilter, combinations),
        this.conversions.byTags(scope, filter, combinations),
        this.contacts.existing(scope, filter),
        this.contacts.ready(orgId),
      ]);
    const total: CampaignResults = {
      visits: visited.total.visits,
      conversions: converted.total.conversions,
      newContacts: converted.total.newContacts,
    };
    const tagged = [
      ...visitTags.map(({ tags, visits }) => ({ ...noResults, tags, visits })),
      ...conversionTags.map(({ tags, conversions, newContacts }) => ({
        ...noResults,
        tags,
        conversions,
        newContacts,
      })),
    ];
    const channels = this.channels(tagged);
    const links = await this.links(scope, campaignId, tagged);
    const formRows = converted.forms.slice(0, campaignLimits.rows);
    const [labels, goals, costs] = await Promise.all([
      this.forms.labels(
        scope,
        formRows.map(({ id }) => id),
      ),
      this.goals(scope, campaign, names, period.timeZone, now),
      this.costs(scope, campaign, query.all ? null : period, total),
    ]);
    const formNames = new Map(labels.map(({ _id, name }) => [_id, name]));
    const at = (index: number) => boundaries[index]?.getTime() ?? Number.NaN;
    return {
      timeZone: period.timeZone,
      from: period.from,
      to: period.to,
      interval: period.interval,
      all: query.all !== undefined,
      model,
      contactsReady,
      results: {
        ...total,
        existingContacts,
        contactsUnknown: converted.total.contactsUnknown,
      },
      conversion: {
        measured: visited.total.measured,
        converted: visited.total.converted,
      },
      series: starts.map((start, index) => ({
        start,
        visits: visited.series.get(at(index)) ?? 0,
        conversions: converted.series.get(at(index)) ?? 0,
      })),
      channels,
      otherChannels: rest(total, channels),
      links,
      otherLinks: rest(total, links),
      forms: formRows.map((row) => ({ ...row, name: formNames.get(row.id) ?? 'A deleted form' })),
      otherForms: converted.forms.slice(campaignLimits.rows).reduce(
        (all, row) => ({
          conversions: all.conversions + row.conversions,
          newContacts: all.newContacts + row.newContacts,
        }),
        { conversions: 0, newContacts: 0 },
      ),
      goals,
      costs,
    };
  }

  private channels(rows: (CampaignResults & { tags: ResultTags })[]) {
    const found = new Map<
      string,
      CampaignResults & { source: string | null; medium: string | null }
    >();
    for (const { tags, ...counts } of rows) {
      const { source, medium } = tags;
      const key = JSON.stringify([source, medium]);
      found.set(key, { source, medium, ...sum(found.get(key) ?? noResults, counts) });
    }
    return [...found.values()].sort(busiest).slice(0, campaignLimits.rows);
  }

  private async links(
    scope: WorkspaceScope,
    campaignId: string,
    rows: (CampaignResults & { tags: ResultTags })[],
  ) {
    const links = await this.repository
      .links(scope)
      .find({ campaignId }, { sort: { createdAt: -1, _id: 1 }, limit: campaignLimits.links })
      .toArray();
    const counts = new Map<string, CampaignResults>();
    for (const { tags, ...row } of rows) {
      counts.set(tagKey(tags), sum(counts.get(tagKey(tags)) ?? noResults, row));
    }
    return links
      .map(({ _id, name, channel, paid, tags, destination }) => ({
        id: _id,
        name,
        channel,
        paid,
        leadsTo: destination.type,
        ...(counts.get(tagKey(tagsOf(tags))) ?? noResults),
      }))
      .sort(busiest)
      .slice(0, campaignLimits.rows);
  }

  /**
   * How far each goal is. A goal covers the campaign's own dates, whole days in the workspace's
   * time zone, and counts by the visit each response was sent in. It is worked out from what is
   * recorded now, so changing the dates or adding a name changes it at once. What happens after
   * the last day still shows in the campaign's results, but no longer moves a goal; ending or
   * archiving a campaign by hand doesn't shorten it.
   */
  private async goals(
    scope: WorkspaceScope,
    campaign: Campaign,
    names: string[],
    timeZone: string,
    now: Date,
  ): Promise<CampaignGoalProgress[]> {
    if (campaign.goals.length === 0) {
      return [];
    }
    const { startsOn, endsOn } = campaign;
    const filter = {
      names,
      first: startsOn ? startOfDay(startsOn, timeZone) : undefined,
      last: endsOn ? startOfDay(addDays(endsOn, 1), timeZone) : undefined,
    };
    const formIds = campaign.goals.flatMap((goal) => goal.formIds);
    const [visits, conversions, byForm, settings] = await Promise.all([
      this.visits.byCampaign(scope, filter),
      this.conversions.byCampaign(scope, filter),
      this.conversions.byForm(scope, formIds, filter),
      this.gate.settings(scope),
    ]);
    const add = (values: number[]) => values.reduce((all, value) => all + value, 0);
    const rows = [...conversions.values()];
    const { sessionDays } = settings?.analyticsRetention ?? analyticsRetentionDefaults;
    const kept = now.getTime() - sessionDays * 86_400_000;
    const begins = filter.first ?? campaign.createdAt;
    return campaign.goals.map((goal) => ({
      ...goal,
      value:
        goal.metric === 'visits'
          ? add([...visits.values()].map((row) => row.visits))
          : goal.metric === 'new_contacts'
            ? add(rows.map(({ newContacts }) => newContacts))
            : goal.formIds.length > 0
              ? add([...new Set(goal.formIds)].map((id) => byForm.get(id)?.conversions ?? 0))
              : add(rows.map((row) => row.conversions)),
      from: startsOn ?? null,
      to: endsOn ?? null,
      incomplete: goal.metric === 'visits' && begins.getTime() < kept,
    }));
  }

  private async costs(
    scope: WorkspaceScope,
    campaign: Campaign,
    period: { from: string; to: string } | null,
    { conversions, newContacts }: CampaignResults,
  ): Promise<CampaignPerformance['costs']> {
    const { currency } = campaign;
    if (!currency || !allows(scope.membership, 'campaigns.budget.read')) {
      return null;
    }
    const spent =
      (await this.work.spent(scope, [campaign._id], period?.from, period?.to)).get(campaign._id) ??
      0;
    const per = (count: number) => (spent > 0 && count > 0 ? Math.round(spent / count) : null);
    return {
      currency,
      spent,
      perConversion: per(conversions),
      perNewContact: per(newContacts),
    };
  }

  async assetResults(
    orgId: string,
    userId: string,
    campaignId: string,
    query: CampaignPerformanceQuery,
  ): Promise<CampaignAsset[]> {
    const scope = await this.access.require(orgId, userId, 'campaigns.read');
    const campaign = await this.work.find(scope, campaignId);
    const names = await this.catalog.names(scope, campaignId);
    const { first, last } = await this.period(scope, campaign, names, query, new Date());
    return this.assets.list(scope, campaignId, { model: query.model, first, last });
  }
}
