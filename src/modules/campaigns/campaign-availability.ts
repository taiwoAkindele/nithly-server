import { Injectable } from '@nestjs/common';
import type { Availability, ResultsAvailability } from '@nithly/contracts';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import {
  anyCounted,
  availabilityOf,
  VisitAvailability,
  visitAvailability,
} from '../analytics/index.js';
import { ContactEngagement } from '../contacts/index.js';
import { ConversionCounts } from '../reports/index.js';

/** Some were credited, so it can't be that nothing is known. */
const partly: Availability = { state: 'partial', from: null };
const never: Availability = { state: 'unavailable', from: null };

type Period = { first: Date; last: Date };

/** How far back each of a campaign's results can be relied on, by one rule wherever they show. */
@Injectable()
export class CampaignAvailability {
  constructor(
    private readonly visits: VisitAvailability,
    private readonly conversions: ConversionCounts,
    private readonly contacts: ContactEngagement,
  ) {}

  async read(scope: WorkspaceScope, now = new Date()) {
    const [records, attributedFrom, contactsReady] = await Promise.all([
      this.visits.read(scope, { now }),
      this.conversions.attributedFrom(scope, now),
      this.contacts.ready(scope.orgId),
    ]);
    /**
     * `noVisits`: nothing it links to records visits (a form's own page doesn't), and none were
     * seen, so there is no number of visits rather than none.
     *
     * `conversions`: how many were credited. A response is credited only through a visit that was
     * recorded, so none, where no visit could be, says nothing about what the campaign brought.
     */
    const of = (
      period: Period,
      { noVisits = false, conversions: credited }: { noVisits?: boolean; conversions: number },
    ): ResultsAvailability => {
      const visits = noVisits ? { visits: never, rate: never } : visitAvailability(records, period);
      const known = availabilityOf(attributedFrom ?? new Date(0), period, records.timeZone, {
        gaps: records.visitsFrom ? records.gaps : [],
        missed: records.visitsFrom ? records.missed : [],
        now: records.now,
      });
      const conversions =
        credited === 0 && visits.visits.state === 'unavailable'
          ? visits.visits
          : credited > 0 && known.state === 'unavailable'
            ? partly
            : known;
      return {
        ...visits,
        conversions,
        newContacts:
          contactsReady || conversions.state === 'unavailable'
            ? conversions
            : { state: 'processing', from: null },
      };
    };
    return {
      ratesFrom: records.ratesFrom,
      contactsReady,
      of,
      counted: (period: Period, visits: number) => anyCounted(records, period, visits),
      notes: (filter: { names: readonly string[] } & Period) =>
        this.visits.notes(scope, records, filter),
      sharedVisitsFrom: (filter: { names: readonly string[] } & Period) =>
        this.visits.sharedVisitsFrom(scope, filter, records.timeZone),
    };
  }
}
