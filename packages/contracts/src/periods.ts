import { z } from 'zod';

/** The longest period one list, report or export covers. */
export const responseRangeDaysLimit = 366;

const calendarDay = (date: string) => {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day) / 86_400_000;
};

/**
 * A period of whole days in the reporting time zone, both ends included, at most a year: either
 * `from` and `to`, or the last `days` days including today. With neither, the last 30 days.
 */
export const periodFields = {
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  days: z.coerce.number().int().min(1).max(responseRangeDaysLimit).optional(),
};
/** What every report asks: a period, of one website or all of them. */
export const reportFields = { ...periodFields, websiteId: z.uuid().optional() };

/** The rules every period follows, whichever report asks. */
export const periodRules = (
  {
    from,
    to,
    days,
  }: { from?: string | undefined; to?: string | undefined; days?: number | undefined },
  context: z.RefinementCtx,
) => {
  const problem = (message: string, field: string) =>
    context.addIssue({ code: 'custom', message, path: [field] });
  if (days !== undefined && (from !== undefined || to !== undefined)) {
    problem('Choose either a number of days or dates.', 'days');
  }
  if ((from === undefined) !== (to === undefined)) {
    problem('Choose both a start and an end date.', 'from');
  }
  if (from && to && from > to) {
    problem('The end date is before the start date.', 'to');
  }
  if (from && to && calendarDay(to) - calendarDay(from) >= responseRangeDaysLimit) {
    problem('Choose a period of at most a year.', 'to');
  }
};

/**
 * How much of a period a number covers. `complete`: all of it. `partial`: from `from` on, or with
 * gaps in it, or both; `from` is null when it has gaps and covers the beginning.
 * `unavailable`: nothing was recorded that could tell, so any count beside it means nothing.
 * `processing`: still being brought up to date. A missing number is never zero.
 */
export const availability = z.strictObject({
  state: z.enum(['complete', 'partial', 'unavailable', 'processing']),
  /**
   * The first day it can be relied on, in the reporting time zone. Null when it covers the
   * beginning of the period, was never recorded, or isn't known yet.
   */
  from: z.iso.date().nullable(),
});
export type Availability = z.infer<typeof availability>;
/**
 * When visits weren't counted in the period, for a part of the first and last day at least: Nithly's
 * analytics was off, away or an earlier release, the website's was off, or nobody knows. The days
 * say nothing about how many visits there were. Gaps of under an hour are left out.
 */
export const visitGaps = z.array(z.strictObject({ from: z.iso.date(), to: z.iso.date() })).max(50);
export type VisitGaps = z.infer<typeof visitGaps>;
/** Visits, and the conversion rate worked out from them. */
export const visitAvailability = { visits: availability, rate: availability };

/** Which visit a response is credited to: the visitor's earliest, or the one it was sent in. */
export const attributionModel = z.enum(['first', 'converting']);
export type AttributionModel = z.infer<typeof attributionModel>;
