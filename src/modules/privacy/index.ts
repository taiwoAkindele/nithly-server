/**
 * The privacy module's public interface. Other modules import from here only; everything else in
 * this folder is internal (lint-enforced).
 */
export { CollectionGate } from './collection-gate.js';
export { PrivacyModule } from './privacy.module.js';
export type { PrivacySettings } from './privacy.repository.js';
export { ApprovalRefused, Privacy, type SupportAction } from './privacy.service.js';
