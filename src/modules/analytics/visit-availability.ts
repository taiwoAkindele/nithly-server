import { Injectable } from '@nestjs/common';
import {
  type Availability,
  analyticsRetentionDefaults,
  defaultReportingTimeZone,
} from '@nithly/contracts';
import { localDate, startOfDay } from '../../common/calendar.js';
import { queryLimit } from '../../common/query-limit.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { CollectionGate } from '../privacy/index.js';
import { AnalyticsRepository } from './analytics.repository.js';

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
    const [workspace, settings, earliest, uncounted, unlinked, settling] = await Promise.all([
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
    ]);
    const timeZone = workspace?.reportingTimeZone ?? defaultReportingTimeZone;
    if (!earliest) {
      return { visitsFrom: null, ratesFrom: null, settling, timeZone };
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
    };
  }
}

/** How much of a period a count that starts at `from` covers. */
export const availabilityOf = (
  from: Date | null,
  { first, last }: Period,
  timeZone: string,
  settling = false,
): Availability => {
  if (!from || last <= from) {
    return { state: 'unavailable', from: from && localDate(from, timeZone) };
  }
  if (settling) {
    return { state: 'processing', from: localDate(from, timeZone) };
  }
  return first >= from
    ? { state: 'complete', from: null }
    : { state: 'partial', from: localDate(from, timeZone) };
};

/** The two together, as every report gives them. */
export const visitAvailability = (records: VisitRecords, period: Period) => ({
  visits: availabilityOf(records.visitsFrom, period, records.timeZone),
  rate: availabilityOf(records.ratesFrom, period, records.timeZone, records.settling),
});
