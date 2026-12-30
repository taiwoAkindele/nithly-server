/**
 * The campaign catalog module's public interface. Other modules import from here only; everything
 * else in this folder is internal (lint-enforced).
 */
export { CampaignCatalog, campaignMissing, type CampaignRecord } from './campaign-catalog.js';
export { CampaignCatalogModule } from './campaign-catalog.module.js';
