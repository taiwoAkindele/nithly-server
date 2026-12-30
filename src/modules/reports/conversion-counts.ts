import { Injectable } from '@nestjs/common';
import type { AttributionModel } from '@nithly/contracts';
import type { Document } from 'mongodb';
import { type CountFilter, type ResultTags, tagsAt, within } from '../../common/result-tags.js';
import { queryLimit } from '../../common/query-limit.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { SubmissionsRepository } from '../submissions/submissions.repository.js';

export type ConversionCount = { conversions: number; newContacts: number };
export const noConversions: ConversionCount = { conversions: 0, newContacts: 0 };
export type ConversionFilter = CountFilter & {
  model?: AttributionModel;
  formId?: string | undefined;
};

/**
 * The one rule for which conversions count: those still counted. Test responses never had one,
 * and marking a response spam voids its own. With campaign names, only those credited to them.
 */
export const conversionMatch = ({
  names,
  websiteId,
  formId,
  model = 'converting',
  ...time
}: ConversionFilter): Document => ({
  status: 'counted',
  ...within('occurredAt', time),
  ...(websiteId && { websiteId }),
  ...(formId && { formId }),
  ...(names && { [`attribution.${model}.utm.campaign`]: { $in: [...names] } }),
});
const totals = {
  conversions: { $sum: 1 },
  newContacts: { $sum: { $cond: [{ $eq: ['$contact', 'new'] }, 1, 0] } },
};

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Counts of conversions, for reports and for modules that report by campaign. */
@Injectable()
export class ConversionCounts {
  constructor(private readonly submissionsRepository: SubmissionsRepository) {}

  /**
   * From when conversions say where they came from, or null when every one does. Before it, a
   * campaign's conversions weren't recorded as its own.
   */
  async attributedFrom(scope: WorkspaceScope, now: Date) {
    const oldest = (filter: Document) =>
      this.submissionsRepository
        .conversions(scope)
        .findOne(
          { status: 'counted', ...filter },
          { projection: { occurredAt: 1, attribution: 1 }, sort: { occurredAt: 1 }, ...queryLimit },
        );
    const first = await oldest({});
    if (!first || first.attribution) {
      return null;
    }
    return (await oldest({ attribution: { $exists: true } }))?.occurredAt ?? now;
  }

  /** Whether any conversion under these names happened by then: one read of the index. */
  async any(scope: WorkspaceScope, names: readonly string[], by: Date) {
    const found = await this.submissionsRepository
      .conversions(scope)
      .findOne(
        { ...conversionMatch({ names }), occurredAt: { $lte: by } },
        { projection: { _id: 1 }, ...queryLimit },
      );
    return found !== null;
  }

  /** Each name's conversions, and when the first and last happened. */
  async byCampaign(scope: WorkspaceScope, filter: ConversionFilter & { names: readonly string[] }) {
    const rows = await this.submissionsRepository
      .conversions(scope)
      .aggregate<ConversionCount & { _id: string; first: Date; last: Date }>(
        [
          { $match: conversionMatch(filter) },
          {
            $group: {
              _id: `$attribution.${filter.model ?? 'converting'}.utm.campaign`,
              ...totals,
              first: { $min: '$occurredAt' },
              last: { $max: '$occurredAt' },
            },
          },
        ],
        queryLimit,
      )
      .toArray();
    return new Map(rows.map(({ _id, ...row }) => [_id, row]));
  }

  /** Conversions by their whole set of tags, the most first. */
  async byTags(
    scope: WorkspaceScope,
    filter: ConversionFilter,
    limit: number,
    only: Document = {},
  ) {
    const rows = await this.submissionsRepository
      .conversions(scope)
      .aggregate<ConversionCount & { _id: ResultTags }>(
        [
          { $match: { ...conversionMatch(filter), ...only } },
          {
            $group: { _id: tagsAt(`attribution.${filter.model ?? 'converting'}.utm`), ...totals },
          },
          { $sort: { conversions: -1, _id: 1 } },
          { $limit: limit },
        ],
        queryLimit,
      )
      .toArray();
    return rows.map(({ _id, ...row }) => ({ tags: _id, ...row }));
  }

  /** The total, how many happened in each bucket, and each form's part. */
  async overTime(scope: WorkspaceScope, filter: ConversionFilter, boundaries: Date[]) {
    const [found] = await this.submissionsRepository
      .conversions(scope)
      .aggregate<{
        total: (ConversionCount & { contactsUnknown: number })[];
        series: { _id: Date | string; count: number }[];
        forms: (ConversionCount & { _id: string })[];
      }>(
        [
          { $match: conversionMatch(filter) },
          {
            $facet: {
              total: [
                {
                  $group: {
                    _id: null,
                    ...totals,
                    contactsUnknown: {
                      $sum: { $cond: [{ $eq: ['$contact', 'unknown'] }, 1, 0] },
                    },
                  },
                },
              ],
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
              forms: [
                { $group: { _id: '$formId', ...totals } },
                { $sort: { conversions: -1, _id: 1 } },
              ],
            },
          },
        ],
        queryLimit,
      )
      .toArray();
    const total = found?.total[0];
    return {
      total: {
        conversions: total?.conversions ?? 0,
        newContacts: total?.newContacts ?? 0,
        contactsUnknown: total?.contactsUnknown ?? 0,
      },
      series: new Map(
        (found?.series ?? []).flatMap(({ _id, count }) =>
          _id instanceof Date ? [[_id.getTime(), count] as const] : [],
        ),
      ),
      forms: (found?.forms ?? []).map(({ _id, ...row }) => ({ id: _id, ...row })),
    };
  }

  /** Conversions of each of these forms. */
  async byForm(scope: WorkspaceScope, formIds: readonly string[], filter: ConversionFilter) {
    if (formIds.length === 0) {
      return new Map<string, ConversionCount>();
    }
    const rows = await this.submissionsRepository
      .conversions(scope)
      .aggregate<ConversionCount & { _id: string }>(
        [
          { $match: { ...conversionMatch(filter), formId: { $in: [...new Set(formIds)] } } },
          { $group: { _id: '$formId', ...totals } },
        ],
        queryLimit,
      )
      .toArray();
    return new Map(rows.map(({ _id, ...row }) => [_id, row]));
  }

  /** The most used campaign names, apart from some, that contain a text. */
  async names(
    scope: WorkspaceScope,
    { except, containing, limit }: { except: string[]; containing: string; limit: number },
  ) {
    const rows = await this.submissionsRepository
      .conversions(scope)
      .aggregate<{ _id: string }>(
        [
          {
            $match: {
              status: 'counted',
              'attribution.converting.utm.campaign': {
                $exists: true,
                $nin: except,
                ...(containing && { $regex: escaped(containing) }),
              },
            },
          },
          { $group: { _id: '$attribution.converting.utm.campaign', count: { $sum: 1 } } },
          { $sort: { count: -1, _id: 1 } },
          { $limit: limit },
        ],
        queryLimit,
      )
      .toArray();
    return rows.map(({ _id }) => _id);
  }
}
