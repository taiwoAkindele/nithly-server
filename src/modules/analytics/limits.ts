import { Inject, Injectable } from '@nestjs/common';
import { type Config, CONFIG } from '../../config/config.js';
import { WorkspacesRepository } from '../../core/workspaces.repository.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { WebsiteCatalog } from '../websites/index.js';

export class LimitRefused extends Error {}

/**
 * The commercial part of analytics limits: how many events a day each website may send. A number
 * is always for one website, never shared: a website's own comes first, then its workspace's,
 * which each of its websites gets in full, then the configured one. Support sets the first two
 * (later, a subscription). Security and protection limits stay in code and configuration.
 */
@Injectable()
export class AnalyticsLimits {
  constructor(
    private readonly workspaces: WorkspacesRepository,
    private readonly websites: WebsiteCatalog,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** The events a website may send per UTC day, given its own number if it has one. */
  async dailyEvents(scope: WorkspaceScope, own: number | undefined) {
    if (own !== undefined) {
      return own;
    }
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({ _id: scope.orgId }, { projection: { analyticsDailyEvents: 1 } });
    return workspace?.analyticsDailyEvents ?? this.config.analytics.dailyEvents;
  }

  /**
   * Sets the number of one website, or the one for each website of a workspace, or with null
   * removes it. Changes nothing unless `apply`.
   */
  async setDailyEvents(input: {
    orgId: string;
    websiteId?: string | undefined;
    events: number | null;
    apply: boolean;
  }) {
    const scope = systemScope(input.orgId, 'support_tool');
    const workspace = await this.workspaces
      .organizations(scope)
      .findOne({ _id: input.orgId }, { projection: { analyticsDailyEvents: 1 } });
    if (!workspace) {
      throw new LimitRefused('No workspace has this ID.');
    }
    const configured = `default (${this.config.analytics.dailyEvents})`;
    const { websiteId } = input;
    if (websiteId !== undefined) {
      const website = await this.websites.find(scope, websiteId);
      if (!website) {
        throw new LimitRefused('This workspace has no website with this ID.');
      }
      if (input.apply) {
        await this.websites.setDailyEvents(scope, websiteId, input.events);
      }
      const { analyticsDailyEvents: shared } = workspace;
      const fallback = shared === undefined ? configured : `workspace (${shared})`;
      return {
        workspace: input.orgId,
        website: websiteId,
        applied: input.apply,
        before: website.analyticsDailyEvents ?? fallback,
        after: input.events ?? fallback,
      };
    }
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
      before: workspace.analyticsDailyEvents ?? configured,
      after: input.events ?? configured,
    };
  }
}
