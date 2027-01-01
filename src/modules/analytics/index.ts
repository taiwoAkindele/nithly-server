/**
 * The analytics module's public interface. Other modules import from here only; everything else in
 * this folder is internal (lint-enforced).
 */
export { AnalyticsModule } from './analytics.module.js';
export { AnalyticsHealth } from './analytics-health.js';
export { CheckRefused, CollectionCheck } from './collection-check.js';
export {
  AttributionResolver,
  type Attribution,
  type ResolvedAttribution,
  type Touch,
} from './attribution.js';
export { trackerRoutes } from './tracker.js';
export { holdsPersonalDetails, normaliseTag } from './normalise.js';
export {
  hidesSomething,
  normalisePath,
  pathRules,
  type PathRules,
  samePath,
} from './path-rules.js';
export {
  anyCounted,
  availabilityOf,
  type OutcomeEvidence,
  VisitAvailability,
  visitAvailability,
  type VisitRecords,
} from './visit-availability.js';
export { RecordedPaths } from './recorded-paths.js';
export { VisitOutcomes } from './visit-outcomes.js';
export { noVisits, type VisitCount, VisitCounts } from './visit-counts.js';
export { AnalyticsLimits, LimitRefused } from './limits.js';
