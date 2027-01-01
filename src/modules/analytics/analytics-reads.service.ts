import { Inject, Injectable } from '@nestjs/common';
import {
  defaultReportingTimeZone,
  reportRowsLimit,
  reportWebsitesLimit,
  type AnalyticsChannel,
  type TrafficReport,
  type AnalyticsProblem,
  type WebsiteAnalyticsSettings,
  type TrafficReportQuery,
  type WebsiteAnalytics,
} from '@nithly/contracts';
import { reportPeriod } from '../../common/calendar.js';
import { queryLimit } from '../../common/query-limit.js';
import { ApiException } from '../../common/http.js';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { Database } from '../../database/database.js';
import { AccessService, missingWorkspace } from '../../platform/access/access.service.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { CampaignCatalog } from '../campaign-catalog/index.js';
import { WebsiteCatalog, websiteAnalyticsOf } from '../websites/index.js';
import { AnalyticsRepository, type Device } from './analytics.repository.js';
import { AnalyticsLimits } from './limits.js';
import { trackerPath } from './tracker.js';
import { VisitAvailability, visitAvailability } from './visit-availability.js';
import { type VisitCount, visitMatch, visitTotals } from './visit-counts.js';

const dayMs = 86_400_000;
/** A website counts as installed after an accepted production event in this window. */
const installedWindowMs = 7 * dayMs;
const recentEvents = 20;
/** How many days, today included, the panel looks back for visits that weren't taken in. */
const missedDaysShown = 30;

type Count<Key> = { _id: Key | null; count: number };
type SessionFacets = {
  series: { _id: Date | string; count: number; pageViews: number }[];
  totals: (VisitCount & { pageViews: number })[];
  visitors: { count: number }[];
  landingPages: Count<string>[];
  channels: Count<AnalyticsChannel>[];
  sources: Count<string>[];
  campaigns: Count<string>[];
  devices: Count<Device>[];
};
type PageFacets = { series: { _id: Date | string; count: number }[]; total: { count: number }[] };

const websiteMissing = () => new ApiException(404, 'not_found', 'Website not found.');
const top = (field: unknown) => [
  { $group: { _id: field, count: { $sum: 1 } } },
  { $sort: { count: -1, _id: 1 } },
  { $limit: reportRowsLimit },
];
const named = <Key extends string, Value>(key: Key, rows: Count<Value>[]) =>
  rows.flatMap(({ _id, count }) =>
    _id === null ? [] : [{ [key]: _id, count } as { [K in Key]: Value } & { count: number }],
  );

/**
 * What the dashboard reads about analytics: traffic reports (production visits that consented)
 * and each website's Analytics panel (its tracking IDs, install status, today's use and the
 * last events, without identifiers).
 */
@Injectable()
export class AnalyticsReads {
  constructor(
    private readonly access: AccessService,
    private readonly workspaces: WorkspacesRepository,
    private readonly websites: WebsiteCatalog,
    private readonly campaigns: CampaignCatalog,
    private readonly analytics: AnalyticsRepository,
    private readonly availability: VisitAvailability,
    private readonly limits: AnalyticsLimits,
    private readonly db: Database,
    private readonly audit: AuditService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  private async timeZone(scope: WorkspaceScope, orgId: string) {
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({ _id: orgId }, { projection: { reportingTimeZone: 1 } });
    if (!workspace) {
      throw missingWorkspace();
    }
    return workspace.reportingTimeZone ?? defaultReportingTimeZone;
  }

  async traffic(
    orgId: string,
    userId: string,
    query: TrafficReportQuery,
    now = new Date(),
  ): Promise<TrafficReport> {
    const scope = await this.access.require(orgId, userId, 'reports.read');
    const timeZone = await this.timeZone(scope, orgId);
    if (query.websiteId && !(await this.websites.find(scope, query.websiteId))) {
      throw websiteMissing();
    }
    const names = query.campaignId
      ? await this.campaigns.namesFor(scope, query.campaignId)
      : undefined;
    const period = reportPeriod(query, timeZone, now);
    const { websiteId } = query;
    const visitRecords = await this.availability.read(scope, { websiteId, now });
    const bucket = (field: string, output = {}) => ({
      $bucket: {
        groupBy: field,
        boundaries: period.boundaries,
        default: 'outside',
        output: { count: { $sum: 1 }, ...output },
      },
    });
    const pageViews = { pageViews: { $sum: '$pageViews' } };
    const [[sessions], [pages], listed, notes] = await Promise.all([
      this.analytics
        .sessions(scope)
        .aggregate<SessionFacets>(
          [
            { $match: visitMatch({ names, websiteId, first: period.first, last: period.last }) },
            {
              $facet: {
                series: [bucket('$startedAt', pageViews)],
                totals: [
                  { $group: { _id: null, ...visitTotals(visitRecords.ratesFrom), ...pageViews } },
                ],
                visitors: [{ $group: { _id: '$visitorId' } }, { $count: 'count' }],
                landingPages: top('$landingPath'),
                channels: top('$channel'),
                sources: top({ $ifNull: ['$utm.source', '$referrerHost', null] }),
                campaigns: top('$utm.campaign'),
                devices: top('$device'),
              },
            },
          ],
          queryLimit,
        )
        .toArray(),
      // A page view doesn't say how its visit arrived, so a campaign's are read from its visits.
      names
        ? []
        : this.analytics
            .pageViews(scope)
            .aggregate<PageFacets>(
              [
                {
                  $match: {
                    environment: 'production',
                    at: { $gte: period.first, $lt: period.last },
                    ...(websiteId && { websiteId }),
                    kind: 'page',
                  },
                },
                { $facet: { series: [bucket('$at')], total: [{ $count: 'count' }] } },
              ],
              queryLimit,
            )
            .toArray(),
      this.websites.summaries(scope, { limit: reportWebsitesLimit }),
      this.availability.notes(scope, visitRecords, { names, websiteId, ...period }),
    ]);
    const counts = (rows: { _id: Date | string; count: number }[] = []) =>
      new Map(
        rows.flatMap(({ _id, count }) => (_id instanceof Date ? [[_id.getTime(), count]] : [])),
      );
    const sessionSeries = counts(sessions?.series);
    const pageSeries = counts(
      names
        ? sessions?.series.map((row) => ({ _id: row._id, count: row.pageViews }))
        : pages?.series,
    );
    const totals = sessions?.totals[0];
    const campaigns = named('campaign', sessions?.campaigns ?? []);
    const records = await this.campaigns.records(
      scope,
      campaigns.map(({ campaign }) => campaign),
    );
    const at = (index: number) => period.boundaries[index]?.getTime() ?? Number.NaN;
    return {
      timeZone,
      from: period.from,
      to: period.to,
      interval: period.interval,
      visitors: sessions?.visitors[0]?.count ?? 0,
      sessions: [...sessionSeries.values()].reduce((sum, count) => sum + count, 0),
      pageViews: (names ? totals?.pageViews : pages?.total[0]?.count) ?? 0,
      conversion: { measured: totals?.measured ?? 0, converted: totals?.converted ?? 0 },
      availability: visitAvailability(visitRecords, period),
      ...notes,
      series: period.starts.map((start, index) => ({
        start,
        sessions: sessionSeries.get(at(index)) ?? 0,
        pageViews: pageSeries.get(at(index)) ?? 0,
      })),
      landingPages: named('path', sessions?.landingPages ?? []),
      channels: named('channel', sessions?.channels ?? []),
      sources: named('source', sessions?.sources ?? []),
      campaigns: campaigns.map((row) => ({ ...row, record: records.get(row.campaign) ?? null })),
      devices: named('device', sessions?.devices ?? []),
      websites: listed.map(({ _id, name, status }) => ({
        id: _id,
        name,
        archived: status === 'archived',
      })),
    };
  }

  async websitePanel(
    orgId: string,
    userId: string,
    websiteId: string,
    now = new Date(),
  ): Promise<WebsiteAnalytics> {
    const scope = await this.access.require(orgId, userId, 'websites.read');
    const website = await this.websites.find(scope, websiteId);
    if (!website) {
      throw websiteMissing();
    }
    const [environments, hostnames] = await Promise.all([
      this.websites.environments(scope, websiteId),
      this.websites.verifiedHostnames(scope, websiteId),
    ]);
    const { analytics } = this.config;
    const settings = websiteAnalyticsOf(website);
    const problems: AnalyticsProblem[] = [
      ...(analytics.problem ? [analytics.problem] : []),
      ...(settings.enabled ? [] : (['website_analytics_off'] as const)),
      ...(website.status === 'archived' ? (['website_archived'] as const) : []),
      ...(website.status === 'active' && hostnames.length === 0
        ? (['no_verified_domain'] as const)
        : []),
    ];
    const today = now.toISOString().slice(0, 10);
    const dayBefore = (ms: number) => new Date(now.getTime() - ms).toISOString().slice(0, 10);
    const since = dayBefore(installedWindowMs);
    const resetsAt = new Date(Date.parse(today) + dayMs).toISOString();
    const panels = await Promise.all(
      environments.map(async ({ _id: environmentId, environment }) => {
        const [usage, latest, recent, limit, lacking] = await Promise.all([
          this.analytics.usage(scope).findOne({ _id: `${environmentId}:${today}` }),
          this.analytics
            .usage(scope)
            .find({ environmentId, day: { $gte: since }, lastAcceptedAt: { $exists: true } })
            .sort({ lastAcceptedAt: -1 })
            .limit(1)
            .toArray(),
          this.analytics
            .pageViews(scope)
            .find(
              { environmentId },
              {
                projection: { at: 1, kind: 1, path: 1, sessionId: 1 },
                sort: { at: -1 },
                limit: recentEvents,
              },
            )
            .toArray(),
          this.limits.dailyEvents(scope, website.analyticsDailyEvents),
          this.analytics
            .usage(scope)
            .find(
              {
                environmentId,
                day: { $gte: dayBefore((missedDaysShown - 1) * dayMs) },
                $or: [{ missedFrom: { $exists: true } }, { doubtedFrom: { $exists: true } }],
              },
              { projection: { day: 1, missedFrom: 1 }, sort: { day: 1 } },
            )
            .toArray(),
        ]);
        const channels = new Map(
          (
            await this.analytics
              .sessions(scope)
              .find(
                {
                  environmentId,
                  sessionId: { $in: [...new Set(recent.map(({ sessionId }) => sessionId))] },
                },
                { projection: { sessionId: 1, channel: 1 } },
              )
              .toArray()
          ).map(({ sessionId, channel }) => [sessionId, channel]),
        );
        const lastEventAt = latest[0]?.lastAcceptedAt ?? null;
        return {
          environment,
          trackingId: environmentId,
          installed:
            lastEventAt !== null && now.getTime() - lastEventAt.getTime() <= installedWindowMs,
          lastEventAt: lastEventAt?.toISOString() ?? null,
          usage: {
            day: today,
            accepted: Math.max(0, usage?.accepted ?? 0),
            limit,
            resetsAt,
            rejected: {
              origin: usage?.rejected?.origin ?? 0,
              rate: usage?.rejected?.rate ?? 0,
              quota: usage?.rejected?.quota ?? 0,
              invalid: usage?.rejected?.invalid ?? 0,
              bot: usage?.rejected?.bot ?? 0,
              disabled: usage?.rejected?.disabled ?? 0,
            },
          },
          missedDays: lacking.flatMap(({ day, missedFrom }) => (missedFrom ? [day] : [])),
          doubtedDays: lacking.flatMap(({ day, missedFrom }) => (missedFrom ? [] : [day])),
          recent: recent.map(({ at, kind, path, sessionId }) => ({
            at: at.toISOString(),
            kind,
            path,
            channel: channels.get(sessionId) ?? ('unknown' as const),
          })),
        };
      }),
    );
    const publicOrigin = this.config.surfaces.public?.origin;
    return {
      enabled: analytics.enabled && settings.enabled,
      // Retired: how a response arrived is recorded only as part of a consented visit.
      arrivalContext: false,
      settings,
      hiddenPaths: website.hiddenPaths ?? [],
      problems,
      scriptUrl:
        this.config.analytics.enabled && publicOrigin ? `${publicOrigin}${trackerPath}` : null,
      environments: panels,
    };
  }

  /** An owner switches the website's analytics, or its arrival context, on or off. Audited. */
  async saveWebsiteSettings(
    orgId: string,
    userId: string,
    websiteId: string,
    input: WebsiteAnalyticsSettings,
    request: string,
  ): Promise<WebsiteAnalytics> {
    await this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'websites.update', {
        session,
        lock: true,
      });
      const before = await this.websites.setAnalytics(scope, websiteId, input, session);
      if (!before) {
        throw websiteMissing();
      }
      if (before.status === 'archived') {
        throw new ApiException(
          409,
          'website_archived',
          'This website is archived. Restore it to make changes.',
        );
      }
      const previous = websiteAnalyticsOf(before);
      if (previous.enabled !== input.enabled || previous.arrivalContext !== input.arrivalContext) {
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'website.analytics_changed',
          resource: { type: 'website', id: websiteId },
          requestId: request,
          details: { enabled: input.enabled, arrivalContext: input.arrivalContext },
        });
      }
    });
    return this.websitePanel(orgId, userId, websiteId);
  }
}
