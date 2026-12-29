/**
 * The suppressions module's public interface. Other modules import from here only; everything else
 * in this folder is internal (lint-enforced).
 */
export { SuppressionsModule } from './suppressions.module.js';
export { suppressionId, Suppressions } from './suppressions.service.js';
