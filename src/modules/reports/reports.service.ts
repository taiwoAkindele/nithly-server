import { Injectable } from '@nestjs/common';
import {
  defaultReportingTimeZone,
  reportDailyDaysLimit,
  reportRowsLimit,
  reportWebsitesLimit,
  type ConversionReport,
  type ConversionReportQuery,
  type ConversionSource,
} from '@nithly/contracts';
import { ApiException } from '../../common/http.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { AccessService, missingWorkspace } from '../../platform/access/access.service.js';
import { FormCatalog } from '../form-catalog/index.js';
import { SubmissionsRepository } from '../submissions/submissions.repository.js';
import { WebsiteCatalog } from '../websites/index.js';
import { addDays, daysBetween, localDate, nextMonth, startOfDay } from './calendar.js';

const defaultPeriodDays = 30;
const sources: readonly ConversionSource[] = ['hosted', 'embed', 'api'];

type Count = { _id: string | null; count: number };
type Facets = {
  series: { _id: Date | string; count: number }[];
  byWebsite: Count[];
  byForm: (Count & { websiteId: string })[];
  bySource: Count[];
};

const websiteMissing = () => new ApiException(404, 'not_found', 'Website not found.');

/** The first day of each bucket from `from` to `to`: every day, or each month's part. */
const bucketStarts = (from: string, to: string, interval: ConversionReport['interval']) => {
  const starts: string[] = [];
  for (let start = from; start <= to;) {
    starts.push(start);
    start = interval === 'day' ? addDays(start, 1) : nextMonth(start);
  }
  return starts;
};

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

    const to = query.to ?? localDate(now, timeZone);
    const from = query.from ?? addDays(to, 1 - (query.days ?? defaultPeriodDays));
    const interval = daysBetween(from, to) < reportDailyDaysLimit ? 'day' : 'month';
    const starts = bucketStarts(from, to, interval);
    const boundaries = [...starts, addDays(to, 1)].map((date) => startOfDay(date, timeZone));
    const first = boundaries[0] ?? now;
    const last = boundaries.at(-1) ?? now;

    const [facets] = await this.submissionsRepository
      .conversions(scope)
      .aggregate<Facets>([
        {
          $match: {
            status: 'counted',
            occurredAt: { $gte: first, $lt: last },
            ...(query.websiteId && { websiteId: query.websiteId }),
          },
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
      ])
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
}
