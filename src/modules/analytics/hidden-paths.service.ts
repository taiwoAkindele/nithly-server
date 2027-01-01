import { Injectable } from '@nestjs/common';
import {
  type ChangeHiddenPaths,
  type HiddenPathsChange,
  hiddenPathsLimit,
} from '@nithly/contracts';
import { ApiException } from '../../common/http.js';
import { queryLimit } from '../../common/query-limit.js';
import { Database } from '../../database/database.js';
import { AccessService } from '../../platform/access/access.service.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { CampaignCatalog } from '../campaign-catalog/index.js';
import { WebsiteCatalog } from '../websites/index.js';
import { AnalyticsRepository } from './analytics.repository.js';
import { normalisePath, pathRules, samePath } from './path-rules.js';

/** As many as the website's page lists, so a check is about what its owners can see there. */
const recentEvents = 20;
const campaignPagesShown = 100;

const refused = (message: string) =>
  new ApiException(422, 'validation_failed', message, { path: message });
/** What owners write for "everything under this", which a rule means anyway. */
const withoutWildcard = (path: string) => path.replace(/\/\*+$/u, '');

/**
 * The website owners' own rules for page addresses: what comes after these beginnings isn't
 * recorded, from now on. Checking one changes nothing. Changes are audited without the address.
 */
@Injectable()
export class HiddenPaths {
  constructor(
    private readonly access: AccessService,
    private readonly websites: WebsiteCatalog,
    private readonly campaigns: CampaignCatalog,
    private readonly analytics: AnalyticsRepository,
    private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async change(
    orgId: string,
    userId: string,
    websiteId: string,
    { action, path: entered }: ChangeHiddenPaths,
    requestId: string,
  ): Promise<HiddenPathsChange> {
    const path = normalisePath(withoutWildcard(entered));
    if (!path || path === '/') {
      throw refused('Enter the beginning of a page’s address, such as /staff.');
    }
    return this.db.transaction(async (session) => {
      const scope = await this.access.require(orgId, userId, 'websites.update', {
        session,
        lock: action !== 'check',
      });
      const website = await this.websites.find(scope, websiteId, session);
      if (!website) {
        throw new ApiException(404, 'not_found', 'Website not found.');
      }
      if (website.status === 'archived') {
        throw new ApiException(
          409,
          'website_archived',
          'This website is archived. Restore it to make changes.',
        );
      }
      const before = website.hiddenPaths ?? [];
      const others = before.filter((rule) => !samePath(rule, path));
      const has = others.length < before.length;
      const after = action === 'remove' ? others : has ? before : [...before, path].sort();
      if (after.length > hiddenPathsLimit) {
        throw refused(`A website can have ${hiddenPathsLimit} of these. Remove one first.`);
      }
      if (action !== 'check' && after.length !== before.length) {
        await this.websites.setHiddenPaths(scope, websiteId, after, session);
        await this.audit.record(session, {
          scope: 'workspace',
          orgId,
          actorUserId: userId,
          action: 'website.hidden_paths_changed',
          resource: { type: 'website', id: websiteId },
          requestId,
          details: { change: action === 'add' ? 'added' : 'removed', count: after.length },
        });
      }
      return {
        path,
        hiddenPaths: action === 'check' ? before : after,
        ...(action === 'remove'
          ? { recentPages: [], campaignPages: [] }
          : await this.hiddenBy(scope, websiteId, path)),
      };
    });
  }

  private async hiddenBy(scope: WorkspaceScope, websiteId: string, path: string) {
    const rule = pathRules([path]);
    const hides = (page: string) => normalisePath(page, rule) !== page;
    const [recent, campaignPages] = await Promise.all([
      this.analytics
        .pageViews(scope)
        .find(
          { environmentId: { $in: await this.websites.trackingIds(scope, websiteId) } },
          { projection: { path: 1 }, sort: { at: -1 }, limit: recentEvents, ...queryLimit },
        )
        .toArray(),
      this.campaigns.pages(scope, websiteId),
    ]);
    return {
      recentPages: [...new Set(recent.map((event) => event.path))].filter(hides),
      campaignPages: campaignPages.filter(hides).slice(0, campaignPagesShown),
    };
  }
}
