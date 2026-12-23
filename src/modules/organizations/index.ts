/**
 * The organizations module's public interface. Other modules and scripts import from here only;
 * everything else in this folder is internal (lint-enforced).
 */
export { OrganizationsModule } from './organizations.module.js';
export {
  isSyntheticEmail,
  SyntheticWorkspace,
  syntheticWorkspaceName,
  type SyntheticPlan,
} from './synthetic-workspace.js';
