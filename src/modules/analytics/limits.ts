import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { systemScope } from '../../platform/access/scopes.js';

export class LimitRefused extends Error {}

/**
 * The commercial part of analytics limits: a workspace's own daily allowance for production
 * events, set by support (later, by its subscription). Security and protection limits stay in
 * code and configuration and are never per workspace.
 */
@Injectable()
export class AnalyticsLimits {
  constructor(
    private readonly workspaces: WorkspacesRepository,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Sets a workspace's override, or with null removes it. Changes nothing unless `apply`. */
  async setDailyEvents(input: { orgId: string; events: number | null; apply: boolean }) {
    const scope = systemScope(input.orgId, 'support_tool');
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({ _id: input.orgId }, { projection: { analyticsDailyEvents: 1 } });
    if (!workspace) {
      throw new LimitRefused('No workspace has this ID.');
    }
    const fallback = this.config.analytics.dailyEvents.production;
    const before = workspace.analyticsDailyEvents ?? null;
    if (input.apply) {
      await this.workspaces
        .organizations(scope)
        .updateOne(
          { _id: input.orgId },
          input.events === null
            ? { $unset: { analyticsDailyEvents: true } }
            : { $set: { analyticsDailyEvents: input.events } },
        );
    }
    return {
      workspace: input.orgId,
      applied: input.apply,
      before: before ?? `default (${fallback})`,
      after: input.events ?? `default (${fallback})`,
    };
  }
}
