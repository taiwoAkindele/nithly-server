import { Injectable } from '@nestjs/common';
import { rewriteFields } from '../../common/rewrite.js';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { AnalyticsRepository } from './analytics.repository.js';

/** The page addresses a website's visits and events have recorded, for cleaning them again. */
@Injectable()
export class RecordedPaths {
  constructor(private readonly analytics: AnalyticsRepository) {}

  async clean(
    scope: WorkspaceScope,
    websiteId: string,
    clean: (path: string) => string,
    apply: boolean,
  ) {
    return {
      events: await rewriteFields(
        this.analytics.pageViews(scope),
        { websiteId },
        ['path'],
        clean,
        apply,
      ),
      visits: await rewriteFields(
        this.analytics.sessions(scope),
        { websiteId },
        ['landingPath'],
        clean,
        apply,
      ),
    };
  }
}
