/**
 * The analytics module's public interface. Other modules import from here only; everything else in
 * this folder is internal (lint-enforced).
 */
export { AnalyticsModule } from './analytics.module.js';
export {
  AttributionResolver,
  type Attribution,
  type ResolvedAttribution,
  type Touch,
} from './attribution.js';
export { trackerRoutes } from './tracker.js';
export { holdsPersonalDetails, normalisePath, normaliseTag, observedArrival } from './normalise.js';
export {
  availabilityOf,
  type OutcomeEvidence,
  VisitAvailability,
  visitAvailability,
  type VisitRecords,
} from './visit-availability.js';
export { VisitOutcomes } from './visit-outcomes.js';
export { noVisits, type VisitCount, VisitCounts } from './visit-counts.js';
export { AnalyticsLimits, LimitRefused } from './limits.js';
