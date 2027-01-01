import { Injectable } from '@nestjs/common';
import { rewriteFields } from '../../common/rewrite.js';
import { Database } from '../../database/database.js';
import { systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { normalisePath, pathRules, RecordedPaths } from '../analytics/index.js';
import { CampaignCatalog } from '../campaign-catalog/index.js';
import { SubmissionsRepository } from '../submissions/submissions.repository.js';
import { WebsiteCatalog } from '../websites/index.js';

export class CleanupRefused extends Error {}

const attributionPaths = ['attribution.first.landingPath', 'attribution.converting.landingPath'];

/**
 * Cleans the page addresses a website has recorded already, by today's rules and its own: what is
 * hidden from new visits goes from earlier ones too. It changes addresses and nothing else, so no
 * visit, response or conversion is added, lost or counted otherwise. Only a campaign's page changes
 * its meaning: once cleaned, its address is that of every page under it, so the campaign still
 * lists it and no longer counts visits for it. Two that become the same are listed once.
 *
 * What is clean stays as it is, so it can be stopped and run again at any time, and beside
 * visitors: servers clean what arrives by the rules they read with each message. The last pass
 * only counts, by the rules as they are then.
 */
@Injectable()
export class AddressCleanup {
  constructor(
    private readonly websites: WebsiteCatalog,
    private readonly recorded: RecordedPaths,
    private readonly responses: SubmissionsRepository,
    private readonly campaigns: CampaignCatalog,
    private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async run(input: {
    orgId: string;
    websiteId: string;
    operator: string;
    reference: string;
    apply: boolean;
  }) {
    const { orgId, websiteId, apply } = input;
    const scope = systemScope(orgId, 'support_tool');
    const website = await this.websites.find(scope, websiteId);
    if (!website) {
      throw new CleanupRefused('This workspace has no website with this ID.');
    }
    if (apply) {
      await this.record(input, 'started');
    }
    const found = await this.pass(scope, websiteId, apply);
    const changed = Object.fromEntries(
      Object.entries(found).map(([name, counts]) => [name, counts.changed]),
    );
    const remaining = apply
      ? Object.values(await this.pass(scope, websiteId, false)).reduce(
          (sum, counts) => sum + counts.changed,
          0,
        )
      : null;
    if (apply) {
      await this.record(input, 'finished', changed);
    }
    return {
      workspace: orgId,
      website: websiteId,
      applied: apply,
      /** The owners' own rules: to be entered again if a backup without them is restored. */
      rules: await this.websites.hiddenPaths(scope, websiteId),
      found,
      remaining,
    };
  }

  private async pass(scope: WorkspaceScope, websiteId: string, apply: boolean) {
    const rules = pathRules(await this.websites.hiddenPaths(scope, websiteId));
    const clean = (path: string) => normalisePath(path, rules) ?? '/';
    // Campaigns' pages first: a cleaned one counts nothing, so none ever counts the visits of others.
    const campaignPages = await this.campaigns.cleanPages(scope, websiteId, clean, (change) =>
      apply ? this.db.transaction(change) : undefined,
    );
    const visits = await this.recorded.clean(scope, websiteId, clean, apply);
    return {
      ...visits,
      responses: await rewriteFields(
        this.responses.submissions(scope),
        { websiteId },
        attributionPaths,
        clean,
        apply,
      ),
      conversions: await rewriteFields(
        this.responses.conversions(scope),
        { websiteId },
        attributionPaths,
        clean,
        apply,
      ),
      campaignPages,
    };
  }

  /** Which addresses were cleaned is never said, only how many. */
  private async record(
    { orgId, websiteId, operator, reference }: Parameters<AddressCleanup['run']>[0],
    stage: 'started' | 'finished',
    changed: Record<string, number> = {},
  ) {
    await this.db.transaction((session) =>
      this.audit.record(session, {
        scope: 'workspace',
        orgId,
        actorUserId: 'support',
        action: 'website.recorded_paths_cleaned',
        resource: { type: 'website', id: websiteId },
        requestId: reference,
        details: { operator, stage, ...changed },
      }),
    );
  }
}
