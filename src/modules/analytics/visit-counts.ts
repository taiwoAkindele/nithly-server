import { Injectable } from '@nestjs/common';
import type { Document } from 'mongodb';
import {
  type CountFilter,
  type ResultTags,
  tagFields,
  tagsAt,
  within,
} from '../../common/result-tags.js';
import { queryLimit } from '../../common/query-limit.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { type AnalyticsSession, AnalyticsRepository } from './analytics.repository.js';
import { samePath } from './path-rules.js';

export type VisitCount = {
  visits: number;
  /** Visits that can be relied on to say whether they converted; see `VisitAvailability`. */
  measured: number;
  /** Those of them in which at least one response was accepted and still counts. */
  converted: number;
};
/** `ratesFrom`: from when visits can say whether they converted, as `VisitAvailability` reads it. */
export type VisitFilter = CountFilter & { ratesFrom: Date | null };
export const noVisits: VisitCount = { visits: 0, measured: 0, converted: 0 };

/** The one rule for which visits count: production ones. Test visits never do. */
export const visitMatch = ({ names, websiteId, first, last }: CountFilter): Document => ({
  environment: 'production' satisfies AnalyticsSession['environment'],
  ...within('startedAt', { first, last }),
  ...(websiteId && { websiteId }),
  ...(names && { 'utm.campaign': { $in: [...names] } }),
});
/** Whether a visit can say it converted: only from that moment on. */
const reliable = (from: Date | null) =>
  from ? { $gte: ['$startedAt', from] } : { $literal: false };
export const visitTotals = (ratesFrom: Date | null) => ({
  visits: { $sum: 1 },
  measured: { $sum: { $cond: [reliable(ratesFrom), 1, 0] } },
  converted: {
    $sum: { $cond: [{ $and: [reliable(ratesFrom), { $eq: ['$converted', true] }] }, 1, 0] },
  },
});

/**
 * Visits counted by plain fields, whether they converted among them; `summed` adds those up.
 * MongoDB answers the two steps from the campaign index in less than half the time `visitTotals`
 * takes, which shows once a campaign has 100,000 visits.
 */
const countedBy = (keys: Record<string, string>, ratesFrom: Date | null) => ({
  $group: {
    _id: { ...keys, converted: '$converted', reliable: reliable(ratesFrom) },
    visits: { $sum: 1 },
    first: { $min: '$startedAt' },
    last: { $max: '$startedAt' },
  },
});
const summed = {
  visits: { $sum: '$visits' },
  measured: { $sum: { $cond: ['$_id.reliable', '$visits', 0] } },
  converted: {
    $sum: { $cond: [{ $and: ['$_id.reliable', { $eq: ['$_id.converted', true] }] }, '$visits', 0] },
  },
};

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Counts of consented visits, for modules that report by campaign. */
@Injectable()
export class VisitCounts {
  constructor(private readonly analytics: AnalyticsRepository) {}

  /** Each name's visits, and when the first and last began. */
  async byCampaign(scope: WorkspaceScope, filter: VisitFilter & { names: readonly string[] }) {
    const rows = await this.analytics
      .sessions(scope)
      .aggregate<VisitCount & { _id: string; first: Date; last: Date }>(
        [
          { $match: visitMatch(filter) },
          countedBy({ campaign: '$utm.campaign' }, filter.ratesFrom),
          {
            $group: {
              _id: '$_id.campaign',
              ...summed,
              first: { $min: '$first' },
              last: { $max: '$last' },
            },
          },
        ],
        queryLimit,
      )
      .toArray();
    return new Map(rows.map(({ _id, ...row }) => [_id, row]));
  }

  /** Whether any visit under these names began by then: one read of the index, however many. */
  async any(scope: WorkspaceScope, names: readonly string[], by: Date) {
    const found = await this.analytics
      .sessions(scope)
      .findOne(
        { ...visitMatch({ names }), startedAt: { $lte: by } },
        { projection: { _id: 1 }, ...queryLimit },
      );
    return found !== null;
  }

  /** Visits by their whole set of tags, the most first. */
  async byTags(scope: WorkspaceScope, filter: VisitFilter, limit: number, only: Document = {}) {
    const rows = await this.analytics
      .sessions(scope)
      .aggregate<VisitCount & { _id: ResultTags }>(
        [
          { $match: { ...visitMatch(filter), ...only } },
          countedBy(tagFields('utm'), filter.ratesFrom),
          // A missing tag and a null one are the same group.
          { $group: { _id: tagsAt('_id'), ...summed } },
          { $sort: { visits: -1, _id: 1 } },
          { $limit: limit },
        ],
        queryLimit,
      )
      .toArray();
    return rows.map(({ _id, ...row }) => ({ tags: _id, ...row }));
  }

  /** The total, and how many began in each bucket. */
  async overTime(scope: WorkspaceScope, filter: VisitFilter, boundaries: Date[]) {
    const [found] = await this.analytics
      .sessions(scope)
      .aggregate<{
        total: VisitCount[];
        series: { _id: Date | string; count: number }[];
      }>(
        [
          { $match: visitMatch(filter) },
          {
            $facet: {
              total: [
                { $group: { _id: null, ...visitTotals(filter.ratesFrom) } },
                { $project: { _id: 0 } },
              ],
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
        ],
        queryLimit,
      )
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

  /**
   * Visits that began on each of these pages of a website, by `websiteId:path`. Capital letters
   * make no difference here: addresses were once kept without them, and a campaign's page is the
   * same one however somebody typed it.
   */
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
      .aggregate<{ _id: { websiteId: string; path: string }; count: number }>(
        [
          {
            $match: {
              ...visitMatch(filter),
              websiteId: { $in: [...new Set(pages.map(({ websiteId }) => websiteId))] },
              landingPath: {
                $in: [...new Set(pages.map(({ path }) => path))].map(
                  (path) => new RegExp(`^${escaped(path)}$`, 'i'),
                ),
              },
            },
          },
          {
            $group: {
              _id: { websiteId: '$websiteId', path: '$landingPath' },
              count: { $sum: 1 },
            },
          },
        ],
        queryLimit,
      )
      .toArray();
    return new Map(
      pages.map(({ websiteId, path }) => [
        `${websiteId}:${path}`,
        rows
          .filter(({ _id }) => _id.websiteId === websiteId && samePath(_id.path, path))
          .reduce((sum, { count }) => sum + count, 0),
      ]),
    );
  }

  /** The most used campaign names, apart from some, that contain a text. */
  async names(
    scope: WorkspaceScope,
    { except, containing, limit }: { except: string[]; containing: string; limit: number },
  ) {
    const rows = await this.analytics
      .sessions(scope)
      .aggregate<{ _id: string }>(
        [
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
        ],
        queryLimit,
      )
      .toArray();
    return rows.map(({ _id }) => _id);
  }
}
