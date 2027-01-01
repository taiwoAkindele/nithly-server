import { Injectable } from '@nestjs/common';
import {
  analyticsChannel,
  defaultReportingTimeZone,
  type AttributionReport,
  type AttributionReportQuery,
  reportRowsLimit,
  reportWebsitesLimit,
  type ConversionReport,
  type ConversionReportQuery,
  type ConversionSource,
} from '@nithly/contracts';
import { ApiException } from '../../common/http.js';
import { queryLimit } from '../../common/query-limit.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { AccessService, missingWorkspace } from '../../platform/access/access.service.js';
import { VisitAvailability } from '../analytics/index.js';
import { CampaignCatalog } from '../campaign-catalog/index.js';
import { FormCatalog } from '../form-catalog/index.js';
import { SubmissionsRepository } from '../submissions/submissions.repository.js';
import { WebsiteCatalog } from '../websites/index.js';
import { reportPeriod } from '../../common/calendar.js';
import { conversionMatch } from './conversion-counts.js';

const sources: readonly ConversionSource[] = ['hosted', 'embed', 'api'];

type Count = { _id: string | null; count: number };
type Facets = {
  series: { _id: Date | string; count: number }[];
  byWebsite: Count[];
  byForm: (Count & { websiteId: string })[];
  bySource: Count[];
};

const formMissing = () => new ApiException(404, 'not_found', 'Form not found.');
const websiteMissing = () => new ApiException(404, 'not_found', 'Website not found.');

/** Rows with an identifier, the largest first as grouped; those past the limit only summed. */
const ranked = <Row extends Count>(rows: Row[]) => {
  const named = rows.flatMap(({ _id, ...row }) => (_id === null ? [] : [{ ...row, id: _id }]));
  return {
    shown: named.slice(0, reportRowsLimit),
    other: named.slice(reportRowsLimit).reduce((sum, { count }) => sum + count, 0),
  };
};

/**
 * Counts of server-confirmed conversions. A conversion is counted when an accepted production
 * response is stored; marking it spam voids it, and deleting the response keeps it counted. Tests
 * and spam never have a counted one, so counting `status: 'counted'` is the whole rule. Days are
 * counted in the workspace's reporting time zone. Nothing personal is read.
 */
@Injectable()
export class Reports {
  constructor(
    private readonly access: AccessService,
    private readonly workspacesRepository: WorkspacesRepository,
    private readonly submissionsRepository: SubmissionsRepository,
    private readonly websites: WebsiteCatalog,
    private readonly forms: FormCatalog,
    private readonly campaigns: CampaignCatalog,
    private readonly availability: VisitAvailability,
  ) {}

  async conversions(
    orgId: string,
    userId: string,
    query: ConversionReportQuery,
    now = new Date(),
  ): Promise<ConversionReport> {
    const scope = await this.access.require(orgId, userId, 'reports.read');
    const workspace = await this.workspacesRepository
      .organizations(scope)
      .findOne({ _id: orgId }, { projection: { reportingTimeZone: 1 } });
    if (!workspace) {
      throw missingWorkspace();
    }
    const timeZone = workspace.reportingTimeZone ?? defaultReportingTimeZone;
    if (query.websiteId && !(await this.websites.find(scope, query.websiteId))) {
      throw websiteMissing();
    }
    if (query.formId && !(await this.forms.find(scope, query.formId))) {
      throw formMissing();
    }
    const names = query.campaignId
      ? await this.campaigns.namesFor(scope, query.campaignId)
      : undefined;

    const { from, to, interval, starts, boundaries, first, last } = reportPeriod(
      query,
      timeZone,
      now,
    );

    const [facets] = await this.submissionsRepository
      .conversions(scope)
      .aggregate<Facets>(
        [
          {
            $match: conversionMatch({
              names,
              websiteId: query.websiteId,
              formId: query.formId,
              first,
              last,
            }),
          },
          {
            $facet: {
              series: [
                {
                  $bucket: {
                    groupBy: '$occurredAt',
                    boundaries,
                    default: 'outside',
                    output: { count: { $sum: 1 } },
                  },
                },
              ],
              byWebsite: [
                { $group: { _id: '$websiteId', count: { $sum: 1 } } },
                { $sort: { count: -1, _id: 1 } },
              ],
              byForm: [
                {
                  $group: {
                    _id: '$formId',
                    websiteId: { $first: '$websiteId' },
                    count: { $sum: 1 },
                  },
                },
                { $sort: { count: -1, _id: 1 } },
              ],
              bySource: [{ $group: { _id: '$source', count: { $sum: 1 } } }],
            },
          },
        ],
        queryLimit,
      )
      .toArray();
    const { series = [], byWebsite = [], byForm = [], bySource = [] } = facets ?? {};

    const counts = new Map(
      series.flatMap(({ _id, count }) => (_id instanceof Date ? [[_id.getTime(), count]] : [])),
    );
    const websites = ranked(byWebsite);
    const forms = ranked(byForm);
    const [listed, labelled, formLabels] = await Promise.all([
      this.websites.summaries(scope, { limit: reportWebsitesLimit }),
      this.websites.summaries(scope, { ids: websites.shown.map(({ id }) => id) }),
      this.forms.labels(
        scope,
        forms.shown.map(({ id }) => id),
      ),
    ]);
    const websiteLabel = new Map(labelled.map((website) => [website._id, website]));
    const formLabel = new Map(formLabels.map((form) => [form._id, form]));
    const sourceCount = new Map(bySource.map(({ _id, count }) => [_id, count]));
    const unknown = bySource
      .filter(({ _id }) => !sources.includes(_id as ConversionSource))
      .reduce((sum, { count }) => sum + count, 0);

    return {
      timeZone,
      from,
      to,
      interval,
      total: bySource.reduce((sum, { count }) => sum + count, 0),
      series: starts.map((start, index) => ({
        start,
        count: counts.get(boundaries[index]?.getTime() ?? Number.NaN) ?? 0,
      })),
      byWebsite: websites.shown.map(({ id, count }) => {
        const website = websiteLabel.get(id);
        return {
          id,
          name: website?.name ?? 'Unknown website',
          archived: website?.status === 'archived',
          count,
        };
      }),
      otherWebsites: websites.other,
      byForm: forms.shown.map(({ id, websiteId, count }) => {
        const form = formLabel.get(id);
        return {
          id,
          name: form?.name ?? 'Unknown form',
          websiteId,
          archived: form?.status === 'archived',
          count,
        };
      }),
      otherForms: forms.other,
      bySource: [
        ...sources.flatMap((source) => {
          const count = sourceCount.get(source) ?? 0;
          return count > 0 ? [{ source, count }] : [];
        }),
        ...(unknown > 0 ? [{ source: 'unknown' as const, count: unknown }] : []),
      ],
      websites: listed.map(({ _id, name, status }) => ({
        id: _id,
        name,
        archived: status === 'archived',
      })),
    };
  }

  /**
   * Counted conversions by where they came from, under one model: first touch (the visitor's
   * earliest known visit) or the converting visit. Conversions from before attribution existed
   * are counted apart as not recorded; those with nothing to go on, as no source.
   */
  async attribution(
    orgId: string,
    userId: string,
    query: AttributionReportQuery,
    now = new Date(),
  ): Promise<AttributionReport> {
    const scope = await this.access.require(orgId, userId, 'reports.read');
    const workspace = await this.workspacesRepository
      .organizations(scope)
      .findOne({ _id: orgId }, { projection: { reportingTimeZone: 1 } });
    if (!workspace) {
      throw missingWorkspace();
    }
    const timeZone = workspace.reportingTimeZone ?? defaultReportingTimeZone;
    if (query.websiteId && !(await this.websites.find(scope, query.websiteId))) {
      throw websiteMissing();
    }
    if (query.formId && !(await this.forms.find(scope, query.formId))) {
      throw formMissing();
    }
    const names = query.campaignId
      ? await this.campaigns.namesFor(scope, query.campaignId)
      : undefined;
    const { from, to, first, last } = reportPeriod(query, timeZone, now);
    const touch = `$attribution.${query.model}`;
    const top = (field: unknown) => [
      { $match: { [`attribution.${query.model}`]: { $type: 'object' } } },
      { $group: { _id: field, count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: reportRowsLimit },
    ];
    type Row = { _id: string | null; count: number };
    const [facets] = await this.submissionsRepository
      .conversions(scope)
      .aggregate<{
        total: { count: number }[];
        notRecorded: { count: number }[];
        noSource: { count: number }[];
        tracked: { count: number }[];
        channels: Row[];
        sources: Row[];
        campaigns: Row[];
        landingPages: Row[];
      }>(
        [
          {
            $match: conversionMatch({
              names,
              websiteId: query.websiteId,
              formId: query.formId,
              model: query.model,
              first,
              last,
            }),
          },
          {
            $facet: {
              total: [{ $count: 'count' }],
              notRecorded: [{ $match: { attribution: { $exists: false } } }, { $count: 'count' }],
              noSource: [
                {
                  $match: {
                    attribution: { $exists: true },
                    [`attribution.${query.model}`]: null,
                  },
                },
                { $count: 'count' },
              ],
              tracked: [
                { $match: { 'attribution.converting.basis': 'session' } },
                { $count: 'count' },
              ],
              channels: top(`${touch}.channel`),
              sources: top({ $ifNull: [`${touch}.utm.source`, `${touch}.referrerHost`, null] }),
              campaigns: top(`${touch}.utm.campaign`),
              landingPages: top(`${touch}.landingPath`),
            },
          },
        ],
        queryLimit,
      )
      .toArray();
    const count = (rows: { count: number }[] | undefined) => rows?.[0]?.count ?? 0;
    const named = <Key extends string>(key: Key, rows: Row[] | undefined) =>
      (rows ?? []).flatMap(({ _id, count: value }) =>
        _id === null
          ? []
          : [{ [key]: _id, count: value } as { [K in Key]: string } & { count: number }],
      );
    const [listed, gaps] = await Promise.all([
      this.websites.summaries(scope, { limit: reportWebsitesLimit }),
      this.availability.gapsIn(scope, { websiteId: query.websiteId, first, last, now }),
    ]);
    const campaigns = named('campaign', facets?.campaigns);
    const records = await this.campaigns.records(
      scope,
      campaigns.map(({ campaign }) => campaign),
    );
    return {
      timeZone,
      from,
      to,
      model: query.model,
      total: count(facets?.total),
      unattributed: { noSource: count(facets?.noSource), notRecorded: count(facets?.notRecorded) },
      channels: named('channel', facets?.channels).flatMap((row) => {
        const channel = analyticsChannel.safeParse(row.channel);
        return channel.success ? [{ channel: channel.data, count: row.count }] : [];
      }),
      sources: named('source', facets?.sources),
      campaigns: campaigns.map((row) => ({ ...row, record: records.get(row.campaign) ?? null })),
      landingPages: named('path', facets?.landingPages),
      trackedConversions: count(facets?.tracked),
      gaps,
      websites: listed.map(({ _id, name, status }) => ({
        id: _id,
        name,
        archived: status === 'archived',
      })),
    };
  }
}
