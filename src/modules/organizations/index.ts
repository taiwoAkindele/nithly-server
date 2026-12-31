/**
 * The organizations module's public interface. Other modules and scripts import from here only;
 * everything else in this folder is internal (lint-enforced).
 */
export { memberRemoved } from './organizations.service.js';
export { OrganizationsModule } from './organizations.module.js';
export { TeamRecovery } from './team-recovery.js';
export {
  isSyntheticEmail,
  SyntheticWorkspace,
  syntheticWorkspaceName,
  type SyntheticPlan,
} from './synthetic-workspace.js';
