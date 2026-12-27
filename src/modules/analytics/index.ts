/**
 * The analytics module's public interface. Other modules import from here only; everything else in
 * this folder is internal (lint-enforced).
 */
export { AnalyticsModule } from './analytics.module.js';
export { AttributionResolver, type Attribution, type Touch } from './attribution.js';
export { trackerRoutes } from './tracker.js';
export { observedArrival } from './normalise.js';
export { AnalyticsLimits, LimitRefused } from './limits.js';
