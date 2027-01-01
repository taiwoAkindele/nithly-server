import { Injectable } from '@nestjs/common';
import {
  type Availability,
  type VisitGaps,
  analyticsRetentionDefaults,
  defaultReportingTimeZone,
} from '@nithly/contracts';
import { localDate, startOfDay } from '../../common/calendar.js';
import { clipped, common, joined, type Span } from '../../common/time-spans.js';
import { queryLimit } from '../../common/query-limit.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { CollectionGate } from '../privacy/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import { AnalyticsRepository } from './analytics.repository.js';
import { CountingRecord } from './counting-record.js';
import { visitMatch } from './visit-counts.js';

/** Gaps shorter than this aren't worth telling anyone about. */
const shortestGapMs = 60 * 60_000;
/** Before anyone noted when visits were counted, silence this long may mean that they weren't. */
const doubtfulMs = 24 * 60 * 60_000;
const gapsListed = 50;

const production = { environment: 'production' as const };

/** What the responses context knows about visits whose conversions can't be relied on. */
export type OutcomeEvidence = {
  /** The latest response that was tied to a visit by a server that didn't link the two. */
  lastUnlinked(scope: WorkspaceScope): Promise<Date | null>;
  /** Some reviewed responses still have to be carried over to their visits. */
  unsettled(scope: WorkspaceScope): Promise<boolean>;
};

type Period = { first: Date; last: Date };
export type VisitRecords = {
  /** The start of the first day visits can be relied on from; null when none was ever recorded. */
  visitsFrom: Date | null;
  /** Visits from this moment on can say whether they converted; null when none can. */
  ratesFrom: Date | null;
  settling: boolean;
  timeZone: string;
  /** When visits weren't counted, oldest first. */
  gaps: Span[];
  /** When some were and some were turned away: over a website's daily limit, or too many at once. */
  missed: Span[];
  /** When some may have been, and nobody can tell. It is said, and changes no number. */
  doubted: Span[];
  now: Date;
};

/**
 * From when a workspace's visits, and whether they converted, can be relied on. It is worked out
 * from what is recorded each time, not kept, so it is right by itself after a deployment, a
 * rollback or a change of retention. Nothing missing is ever filled in.
 */
@Injectable()
export class VisitAvailability {
  private evidence: OutcomeEvidence | undefined;

  constructor(
    private readonly analytics: AnalyticsRepository,
    private readonly gate: CollectionGate,
    private readonly workspaces: WorkspacesRepository,
    private readonly websites: WebsiteCatalog,
    private readonly counting: CountingRecord,
  ) {}

  registerEvidence(evidence: OutcomeEvidence) {
    this.evidence = evidence;
  }

  async read(
    scope: WorkspaceScope,
    { websiteId, now = new Date() }: { websiteId?: string | undefined; now?: Date } = {},
  ): Promise<VisitRecords> {
    const sessions = this.analytics.sessions(scope);
    const own = { ...production, ...(websiteId && { websiteId }) };
    const only = { projection: { startedAt: 1 }, ...queryLimit };
    const [
      workspace,
      settings,
      earliest,
      uncounted,
      unlinked,
      settling,
      gaps,
      { missed, doubted },
    ] = await Promise.all([
      this.workspaces
        .organizations(scope)
        .findOne({ _id: scope.orgId }, { projection: { reportingTimeZone: 1 } }),
      this.gate.settings(scope),
      sessions.findOne(own, { ...only, sort: { startedAt: 1 } }),
      // Visits stored by a server from before they kept a number of accepted responses.
      sessions.findOne(
        { ...production, acceptedResponses: null as never },
        { ...only, sort: { startedAt: -1 } },
      ),
      this.evidence?.lastUnlinked(scope) ?? null,
      this.evidence?.unsettled(scope) ?? false,
      this.gaps(scope, websiteId, now),
      this.lost(scope, websiteId),
    ]);
    const timeZone = workspace?.reportingTimeZone ?? defaultReportingTimeZone;
    if (!earliest) {
      return { visitsFrom: null, ratesFrom: null, settling, timeZone, gaps, missed, doubted, now };
    }
    const dayOf = (at: Date) => startOfDay(localDate(at, timeZone), timeZone);
    const { sessionDays } = settings?.analyticsRetention ?? analyticsRetentionDefaults;
    const kept = new Date(now.getTime() - sessionDays * 86_400_000);
    // The day visits began is whole: there was nothing to miss before the first. The day the
    // retention period cuts through isn't, so counting starts with the next.
    const visitsFrom =
      kept > earliest.startedAt
        ? dayOf(new Date(kept.getTime() + 86_400_000))
        : dayOf(earliest.startedAt);
    const unsure = Math.max(uncounted?.startedAt.getTime() ?? 0, unlinked?.getTime() ?? 0);
    return {
      visitsFrom,
      ratesFrom: new Date(Math.max(visitsFrom.getTime(), unsure > 0 ? unsure + 1 : 0)),
      settling,
      timeZone,
      gaps,
      missed,
      doubted,
      now,
    };
  }

  /**
   * When visits were turned away, from any website asked about: each such time is a loss that
   * happened, so none is too short to tell, and one website's makes the whole workspace's numbers
   * incomplete. Apart from those, the times when some may have been.
   */
  private async lost(scope: WorkspaceScope, websiteId: string | undefined) {
    const environmentIds = await this.websites.trackingIds(scope, websiteId);
    const days = await this.analytics
      .usage(scope)
      .find(
        {
          environmentId: { $in: environmentIds },
          $or: [{ missedFrom: { $exists: true } }, { doubtedFrom: { $exists: true } }],
        },
        {
          projection: { missedFrom: 1, missedTo: 1, doubtedFrom: 1, doubtedTo: 1 },
          ...queryLimit,
        },
      )
      .toArray();
    const spans = (ends: (day: (typeof days)[number]) => [Date | undefined, Date | undefined]) =>
      joined(
        days.flatMap((day) => {
          const [from, to] = ends(day);
          return from && to
            ? [{ from, to: new Date(Math.max(to.getTime(), from.getTime() + 1)) }]
            : [];
        }),
      );
    return {
      missed: spans(({ missedFrom, missedTo }) => [missedFrom, missedTo]),
      doubted: spans(({ doubtedFrom, doubtedTo }) => [doubtedFrom, doubtedTo]),
    };
  }

  /**
   * When nobody was counting: no server did, or the website, or every website of the workspace,
   * couldn't be counted. That only some of them weren't shows once one is chosen.
   */
  private async gaps(scope: WorkspaceScope, websiteId: string | undefined, now: Date) {
    const own = { ...production, ...(websiteId && { websiteId }) };
    const sessions = this.analytics.sessions(scope);
    const only = { projection: { startedAt: 1, lastSeenAt: 1 }, ...queryLimit };
    const [periods, websites, former, shared] = await Promise.all([
      this.counting.periods(now),
      this.websites.uncountedTimes(scope, websiteId, now),
      sessions.findOne(
        { ...own, handle: { $exists: false } },
        { ...only, sort: { startedAt: -1 as const } },
      ),
      sessions.findOne(
        { ...own, handle: { $exists: true } },
        { ...only, sort: { startedAt: 1 as const } },
      ),
    ]);
    const service = periods.map((period, index) => ({
      from: period.to,
      to: periods[index + 1]?.from ?? now,
    }));
    const noted = periods[0]?.from ?? now;
    const notedFrom = shared && shared.startedAt < noted ? shared.startedAt : noted;
    const doubtful =
      former && notedFrom.getTime() - former.lastSeenAt.getTime() > doubtfulMs
        ? [{ from: former.lastSeenAt, to: notedFrom }]
        : [];
    // A website that isn't verified yet has nothing to miss.
    const begun = websites.flatMap(([first]) => (first ? [first.to.getTime()] : []));
    const since = { from: new Date(Math.min(now.getTime(), ...begun)), to: now };
    return joined([...service, ...doubtful, ...clipped(common(websites), since)]).filter(
      ({ from, to }) => to.getTime() - from.getTime() >= shortestGapMs,
    );
  }

  /** What a report says about its period beyond how much of it is covered. */
  async notes(
    scope: WorkspaceScope,
    records: VisitRecords,
    filter: { names?: readonly string[] | undefined; websiteId?: string | undefined } & Period,
  ): Promise<{ gaps: VisitGaps; possibleGaps: VisitGaps; sharedVisitsFrom: string | null }> {
    const gaps = gapDays(records, filter);
    return {
      gaps,
      possibleGaps: doubtfulDays(records, filter, gaps),
      sharedVisitsFrom: await this.sharedVisitsFrom(scope, filter, records.timeZone),
    };
  }

  /** The gaps alone, for a report of responses: one sent then may have no source because of it. */
  async gapsIn(
    scope: WorkspaceScope,
    { websiteId, now, ...period }: { websiteId?: string | undefined; now: Date } & Period,
  ): Promise<VisitGaps> {
    return gapDays(await this.read(scope, { websiteId, now }), period);
  }

  /**
   * The day visits began to cover all tabs, if the period has any from before, which were counted
   * otherwise. Worked out anew.
   */
  async sharedVisitsFrom(
    scope: WorkspaceScope,
    filter: { names?: readonly string[] | undefined; websiteId?: string | undefined } & Period,
    timeZone: string,
  ) {
    const sessions = this.analytics.sessions(scope);
    const only = { projection: { startedAt: 1 }, sort: { startedAt: 1 as const }, ...queryLimit };
    const former = await sessions.findOne(
      { ...visitMatch(filter), handle: { $exists: false } },
      only,
    );
    if (!former) {
      return null;
    }
    const [shared, periods] = await Promise.all([
      sessions.findOne({ ...production, handle: { $exists: true } }, only),
      this.counting.periods(),
    ]);
    const from = shared?.startedAt ?? periods[0]?.from;
    return from ? localDate(from, timeZone) : null;
  }
}

/** The part of a period that has been, and in which visits could have been recorded at all. */
const counted = ({ first, last }: Period, from: Date, now: Date): Span => ({
  from: first > from ? first : from,
  to: last < now ? last : now,
});
/** The days of a period on which some or all visits weren't counted. */
const gapDays = (records: VisitRecords, period: Period) =>
  daysOf([...records.gaps, ...records.missed], records, period);
/** The days on which some may not have been, without those that are known to have a gap. */
const doubtfulDays = (records: VisitRecords, period: Period, gaps: VisitGaps) =>
  daysOf(records.doubted, records, period).filter(
    ({ from, to }) => !gaps.some((gap) => gap.from <= from && gap.to >= to),
  );
const daysOf = (
  spans: readonly Span[],
  { visitsFrom, now, timeZone }: VisitRecords,
  period: Period,
): VisitGaps => {
  const listed: VisitGaps = [];
  if (visitsFrom) {
    for (const { from, to } of clipped(spans, counted(period, visitsFrom, now))) {
      const days = {
        from: localDate(from, timeZone),
        to: localDate(new Date(to.getTime() - 1), timeZone),
      };
      const before = listed.at(-1);
      if (before && days.from <= before.to) {
        before.to = days.to;
      } else {
        listed.push(days);
      }
    }
  }
  return listed.slice(-gapsListed);
};
/**
 * Whether visits were counted in a period, so that its number says something. None while some were
 * turned away says nothing.
 */
export const anyCounted = (
  { visitsFrom, gaps, missed, now }: VisitRecords,
  period: Period,
  visits: number,
) => {
  if (!visitsFrom) {
    return false;
  }
  const asked = counted(period, visitsFrom, now);
  if (visits === 0 && clipped(missed, asked).length > 0) {
    return false;
  }
  const [gap] = clipped(gaps, asked);
  // Nothing of it has been yet, so nothing is missing.
  return period.first >= now || (asked.to > asked.from && !covers(gap, asked));
};
const covers = (gap: Span | undefined, { from, to }: Span) =>
  gap !== undefined && gap.from <= from && gap.to >= to;

/** How much of a period a count that starts at `from` covers. */
export const availabilityOf = (
  from: Date | null,
  { first, last }: Period,
  timeZone: string,
  {
    settling = false,
    gaps = [],
    missed = [],
    now = last,
  }: {
    settling?: boolean;
    gaps?: readonly Span[];
    missed?: readonly Span[];
    now?: Date;
  } = {},
): Availability => {
  if (!from || last <= from) {
    return { state: 'unavailable', from: from && localDate(from, timeZone) };
  }
  if (settling) {
    return { state: 'processing', from: localDate(from, timeZone) };
  }
  const asked = counted({ first, last }, from, now);
  const [gap] = clipped(gaps, asked);
  if (covers(gap, asked)) {
    return { state: 'unavailable', from: null };
  }
  return first >= from && !gap && clipped(missed, asked).length === 0
    ? { state: 'complete', from: null }
    : { state: 'partial', from: first >= from ? null : localDate(from, timeZone) };
};

/**
 * The two together, as every report gives them. A rate is only of the visits that were counted, and
 * the others may have been different, so what is missing from one is missing from the other.
 */
export const visitAvailability = (records: VisitRecords, period: Period) => {
  const { visitsFrom, ratesFrom, timeZone, settling, gaps, missed, now } = records;
  const lacking = { gaps, missed, now };
  const rate = availabilityOf(ratesFrom, period, timeZone, lacking);
  return {
    visits: availabilityOf(visitsFrom, period, timeZone, lacking),
    rate:
      settling && rate.state !== 'unavailable'
        ? availabilityOf(ratesFrom, period, timeZone, { settling })
        : rate,
  };
};
