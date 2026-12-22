import type { Config } from '../../config/config.js';

type PolicyFields = { seatLimit?: number; websiteLimit?: number };

/**
 * A workspace's effective limits: its own override where one is stored, otherwise the
 * configured default. Limits are policy, so nothing else hard-codes them.
 */
export const workspacePolicy = (config: Config, workspace: PolicyFields) => ({
  seatLimit: workspace.seatLimit ?? config.DEFAULT_ORGANIZATION_SEATS,
  websiteLimit: workspace.websiteLimit ?? config.DEFAULT_WORKSPACE_WEBSITES,
});
