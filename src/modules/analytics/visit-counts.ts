import { Injectable } from '@nestjs/common';
import type { Document } from 'mongodb';
import {
  type CountFilter,
  type ResultTags,
  tagFields,
  tagsAt,
  within,
} from '../../common/result-tags.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { type AnalyticsSession, AnalyticsRepository } from './analytics.repository.js';

export type VisitCount = {
  visits: number;
  /** Visits Nithly can say converted or didn't; see `AnalyticsSession.converted`. */
  measured: number;
  /** Different visits in which at least one response was accepted. */
  converted: number;
};
export const noVisits: VisitCount = { visits: 0, measured: 0, converted: 0 };

/** The one rule for which visits count: production ones. Test visits never do. */
export const visitMatch = ({ names, websiteId, ...time }: CountFilter): Document => ({
  environment: 'production' satisfies AnalyticsSession['environment'],
  ...within('startedAt', time),
  ...(websiteId && { websiteId }),
  ...(names && { 'utm.campaign': { $in: [...names] } }),
});
export const visitTotals = {
  visits: { $sum: 1 },
  measured: { $sum: { $cond: [{ $eq: [{ $type: '$converted' }, 'bool'] }, 1, 0] } },
  converted: { $sum: { $cond: [{ $eq: ['$converted', true] }, 1, 0] } },
};

/**
 * Visits counted by plain fields, whether they converted among them; `summed` adds those up.
 * MongoDB answers the two steps from the campaign index in less than half the time `visitTotals`
 * takes, which shows once a campaign has 100,000 visits.
 */
const countedBy = (keys: Record<string, string>) => ({
  $group: {
    _id: { ...keys, converted: '$converted' },
    visits: { $sum: 1 },
    first: { $min: '$startedAt' },
    last: { $max: '$startedAt' },
  },
});
const summed = {
  visits: { $sum: '$visits' },
  measured: { $sum: { $cond: [{ $eq: [{ $type: '$_id.converted' }, 'bool'] }, '$visits', 0] } },
  converted: { $sum: { $cond: [{ $eq: ['$_id.converted', true] }, '$visits', 0] } },
};

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Counts of consented visits, for modules that report by campaign. */
@Injectable()
export class VisitCounts {
  constructor(private readonly analytics: AnalyticsRepository) {}

  /** Each name's visits, and when the first and last began. */
  async byCampaign(scope: WorkspaceScope, filter: CountFilter & { names: readonly string[] }) {
    const rows = await this.analytics
      .sessions(scope)
      .aggregate<VisitCount & { _id: string; first: Date; last: Date }>([
        { $match: visitMatch(filter) },
        countedBy({ campaign: '$utm.campaign' }),
        {
          $group: {
            _id: '$_id.campaign',
            ...summed,
            first: { $min: '$first' },
            last: { $max: '$last' },
          },
        },
      ])
      .toArray();
    return new Map(rows.map(({ _id, ...row }) => [_id, row]));
  }

  /** Visits by their whole set of tags, the most first. */
  async byTags(scope: WorkspaceScope, filter: CountFilter, limit: number, only: Document = {}) {
    const rows = await this.analytics
      .sessions(scope)
      .aggregate<VisitCount & { _id: ResultTags }>([
        { $match: { ...visitMatch(filter), ...only } },
        countedBy(tagFields('utm')),
        // A missing tag and a null one are the same group.
        { $group: { _id: tagsAt('_id'), ...summed } },
        { $sort: { visits: -1, _id: 1 } },
        { $limit: limit },
      ])
      .toArray();
    return rows.map(({ _id, ...row }) => ({ tags: _id, ...row }));
  }

  /** The total, and how many began in each bucket. */
  async overTime(scope: WorkspaceScope, filter: CountFilter, boundaries: Date[]) {
    const [found] = await this.analytics
      .sessions(scope)
      .aggregate<{
        total: VisitCount[];
        series: { _id: Date | string; count: number }[];
      }>([
        { $match: visitMatch(filter) },
        {
          $facet: {
            total: [{ $group: { _id: null, ...visitTotals } }, { $project: { _id: 0 } }],
            series: [
              {
                $bucket: {
                  groupBy: '$startedAt',
                  boundaries,
                  default: 'outside',
                  output: { count: { $sum: 1 } },
                },
              },
            ],
          },
        },
      ])
      .toArray();
    return {
      total: found?.total[0] ?? noVisits,
      series: new Map(
        (found?.series ?? []).flatMap(({ _id, count }) =>
          _id instanceof Date ? [[_id.getTime(), count] as const] : [],
        ),
      ),
    };
  }

  /** Visits that began on each of these pages of a website, by `websiteId:path`. */
  async byLandingPage(
    scope: WorkspaceScope,
    pages: readonly { websiteId: string; path: string }[],
    filter: CountFilter,
  ) {
    if (pages.length === 0) {
      return new Map<string, number>();
    }
    const rows = await this.analytics
      .sessions(scope)
      .aggregate<{ _id: { websiteId: string; path: string }; count: number }>([
        {
          $match: {
            ...visitMatch(filter),
            websiteId: { $in: [...new Set(pages.map(({ websiteId }) => websiteId))] },
            landingPath: { $in: [...new Set(pages.map(({ path }) => path))] },
          },
        },
        {
          $group: {
            _id: { websiteId: '$websiteId', path: '$landingPath' },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();
    return new Map(rows.map(({ _id, count }) => [`${_id.websiteId}:${_id.path}`, count]));
  }

  /** The most used campaign names, apart from some, that contain a text. */
  async names(
    scope: WorkspaceScope,
    { except, containing, limit }: { except: string[]; containing: string; limit: number },
  ) {
    const rows = await this.analytics
      .sessions(scope)
      .aggregate<{ _id: string }>([
        {
          $match: {
            environment: 'production',
            'utm.campaign': {
              $exists: true,
              $nin: except,
              ...(containing && { $regex: escaped(containing) }),
            },
          },
        },
        { $group: { _id: '$utm.campaign', count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } },
        { $limit: limit },
      ])
      .toArray();
    return rows.map(({ _id }) => _id);
  }
}
