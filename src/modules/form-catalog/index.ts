/**
 * The form catalog module's public interface. Other modules import from here only; everything else in
 * this folder is internal (lint-enforced).
 */
export { FormCatalog } from './form-catalog.js';
export { FormCatalogModule } from './form-catalog.module.js';
export type { Form, FormStatus, FormVersion } from './forms.repository.js';
export { withoutRetiredPrivacy } from './retired-privacy.js';
