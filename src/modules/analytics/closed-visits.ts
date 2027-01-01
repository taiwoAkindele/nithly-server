import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { AnalyticsRepository } from './analytics.repository.js';

/** What arrives later than this is refused for its age: see `longestHeldMs` in ingest.service.ts. */
const closedForMs = 48 * 60 * 60_000;
/** Someone may be waiting for the answer to their form. */
const lookTimeoutMs = 1_000;

type Environment = { orgId: string; websiteId: string; environmentId: string };

/**
 * Visits, visitors and deletion credentials that nothing may be added to any more, by their
 * digests: withdrawn, or deleted. It is written before anything else is done about them, and read
 * after anything is stored, so of two that happen at the same moment one always sees the other.
 */
@Injectable()
export class ClosedVisits {
  constructor(private readonly analytics: AnalyticsRepository) {}

  async close(
    scope: WorkspaceScope,
    { orgId, websiteId, environmentId }: Environment,
    digests: readonly string[],
    now = new Date(),
  ) {
    const expiresAt = new Date(now.getTime() + closedForMs);
    for (const digest of digests) {
      await this.analytics
        .closedVisits(scope)
        .updateOne(
          { _id: `${environmentId}:${digest}` },
          { $setOnInsert: { orgId, websiteId, environmentId, at: now }, $max: { expiresAt } },
          { upsert: true },
        );
    }
  }

  /** Which of these are closed. */
  async among(
    scope: WorkspaceScope,
    environmentId: string,
    digests: readonly string[],
    session?: ClientSession,
  ) {
    const found = await this.analytics
      .closedVisits(scope)
      .find(
        { _id: { $in: digests.map((digest) => `${environmentId}:${digest}`) } },
        { projection: { _id: 1 }, maxTimeMS: lookTimeoutMs, ...(session && { session }) },
      )
      .toArray();
    return new Set(found.map(({ _id }) => _id.slice(environmentId.length + 1)));
  }
}
