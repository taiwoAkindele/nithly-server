import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { between, joined, type Span } from '../../common/time-spans.js';
import { visitPausesKept, websiteAnalyticsOf, WebsitesRepository } from './websites.repository.js';

const sessionOption = (session?: ClientSession) => (session ? { session } : {});

/**
 * What other modules may know and do about websites. Each operation is scoped to one workspace,
 * and the websites module stays the only code that queries its collections.
 */
@Injectable()
export class WebsiteCatalog {
  constructor(private readonly websitesRepository: WebsitesRepository) {}

  find(scope: WorkspaceScope, websiteId: string, session?: ClientSession) {
    return this.websitesRepository
      .websites(scope)
      .findOne({ _id: websiteId }, sessionOption(session));
  }

  /** Website names by ID, for labels. */
  async names(scope: WorkspaceScope, websiteIds: Iterable<string>) {
    const websites = await this.websitesRepository
      .websites(scope)
      .find({ _id: { $in: [...new Set(websiteIds)] } }, { projection: { name: 1 } })
      .toArray();
    return new Map(websites.map(({ _id, name }) => [_id, name]));
  }

  /**
   * Names and status for labels: the websites given, or with none given the workspace's first
   * `limit` websites, active first and then by name.
   */
  summaries(scope: WorkspaceScope, options: { ids: Iterable<string> } | { limit: number }) {
    const filter = 'ids' in options ? { _id: { $in: [...new Set(options.ids)] } } : {};
    const cursor = this.websitesRepository
      .websites(scope)
      .find(filter, { projection: { name: 1, status: 1, hiddenPaths: 1 } })
      .sort({ status: 1, name: 1, _id: 1 });
    return ('limit' in options ? cursor.limit(options.limit) : cursor).toArray();
  }

  /**
   * A tracking ID's website environment, with the scope of its own workspace: the one way
   * analytics ingest learns which workspace it is serving. The ID is not a credential; ingest
   * still checks the website, its verified host names and the sender's origin. An archived website
   * collects nothing, and its visitors can still withdraw and have their past visits deleted.
   */
  async trackingTarget(trackingId: string) {
    const environment = await this.websitesRepository
      .websiteEnvironments(crossTenant('tracking_lookup'))
      .findOne({ _id: trackingId });
    if (!environment) {
      return null;
    }
    const scope = systemScope(environment.orgId, 'analytics');
    const website = await this.websitesRepository.websites(scope).findOne(
      { _id: environment.websiteId },
      {
        projection: {
          ...{ status: 1, analytics: 1, visitAnalytics: 1 },
          ...{ hiddenPaths: 1, analyticsDailyEvents: 1 },
        },
      },
    );
    if (!website) {
      return null;
    }
    return {
      scope,
      hiddenPaths: website.hiddenPaths ?? [],
      dailyEvents: website.analyticsDailyEvents,
      archived: website.status === 'archived',
      settings: websiteAnalyticsOf(website),
      orgId: environment.orgId,
      websiteId: environment.websiteId,
      environmentId: environment._id,
      environment: environment.environment,
      hostnames: await this.verifiedHostnames(scope, environment.websiteId),
    };
  }

  /**
   * Changes a website's analytics choices, as one write that also takes part in intake's
   * serialization. Returns the website as it was, or null if it isn't in the workspace.
   */
  setAnalytics(
    scope: WorkspaceScope,
    websiteId: string,
    settings: { enabled: boolean; arrivalContext: boolean },
    session: ClientSession,
  ) {
    const now = new Date();
    const { enabled } = settings;
    const wasOff = { $eq: ['$visitAnalytics.enabled', false] };
    const pause = { from: { $ifNull: ['$visitAnalytics.since', '$updatedAt'] }, to: now };
    return this.websitesRepository.websites(scope).findOneAndUpdate(
      { _id: websiteId },
      [
        {
          $set: {
            // Both read the website as it was before this step.
            visitPauses: {
              $slice: [
                {
                  $concatArrays: [
                    { $ifNull: ['$visitPauses', []] },
                    enabled ? { $cond: [wasOff, [pause], []] } : [],
                  ],
                },
                -visitPausesKept,
              ],
            },
            visitAnalytics: enabled
              ? { $literal: { enabled } }
              : { enabled, since: { $cond: [wasOff, pause.from, now] } },
            'analytics.enabled': false,
            'analytics.arrivalContext': settings.arrivalContext,
            updatedAt: now,
            intakeSequence: { $add: [{ $ifNull: ['$intakeSequence', 0] }, 1] },
          },
        },
      ],
      {
        session,
        returnDocument: 'before',
        projection: { analytics: 1, visitAnalytics: 1, status: 1 },
      },
    );
  }

  /** The beginnings of addresses after which a website's owners want nothing recorded. */
  async hiddenPaths(scope: WorkspaceScope, websiteId: string, session?: ClientSession) {
    const website = await this.websitesRepository
      .websites(scope)
      .findOne({ _id: websiteId }, { projection: { hiddenPaths: 1 }, ...sessionOption(session) });
    return website?.hiddenPaths ?? [];
  }

  async setHiddenPaths(
    scope: WorkspaceScope,
    websiteId: string,
    hiddenPaths: string[],
    session: ClientSession,
  ) {
    await this.websitesRepository
      .websites(scope)
      .updateOne({ _id: websiteId }, { $set: { hiddenPaths, updatedAt: new Date() } }, { session });
  }

  /** Gives a website a daily number of analytics events of its own, or with null takes it away. */
  async setDailyEvents(scope: WorkspaceScope, websiteId: string, events: number | null) {
    await this.websitesRepository
      .websites(scope)
      .updateOne(
        { _id: websiteId },
        events === null
          ? { $unset: { analyticsDailyEvents: true } }
          : { $set: { analyticsDailyEvents: events } },
      );
  }

  /** The tracking IDs that collect: of one website, or of the whole workspace. */
  async trackingIds(scope: WorkspaceScope, websiteId?: string) {
    const environments = await this.websitesRepository
      .websiteEnvironments(scope)
      .find(
        { environment: 'production', ...(websiteId && { websiteId }) },
        { projection: { _id: 1 } },
      )
      .toArray();
    return environments.map(({ _id }) => _id);
  }

  /**
   * For each website, or the one given: when its visits couldn't be counted, whatever the
   * deployment did. It had no verified domain, was archived, or its owners had switched it off.
   */
  async uncountedTimes(scope: WorkspaceScope, websiteId: string | undefined, now: Date) {
    const [websites, domains] = await Promise.all([
      this.websitesRepository
        .websites(scope)
        .find(
          { ...(websiteId && { _id: websiteId }) },
          {
            projection: {
              ...{ analytics: 1, visitAnalytics: 1, visitPauses: 1 },
              ...{ archivedAt: 1, updatedAt: 1 },
            },
          },
        )
        .toArray(),
      this.websitesRepository
        .websiteDomains(scope)
        .find(
          {
            ...(websiteId && { websiteId }),
            $or: [{ status: 'verified' }, { verifiedAt: { $exists: true } }],
          },
          { projection: { websiteId: 1, createdAt: 1, verifiedAt: 1, releasedAt: 1 } },
        )
        .toArray(),
    ]);
    const always: Span = { from: new Date(0), to: now };
    return websites.map(({ _id, archivedAt, updatedAt, visitPauses = [], ...choices }) => {
      const own = domains.filter((domain) => domain.websiteId === _id);
      const { visitAnalytics } = choices;
      const verified = own.map(({ createdAt, verifiedAt, releasedAt }) => ({
        from: verifiedAt ?? createdAt,
        to: releasedAt ?? now,
      }));
      return joined([
        ...between(verified, always),
        ...visitPauses,
        ...(archivedAt ? [{ from: archivedAt, to: now }] : []),
        ...(websiteAnalyticsOf(choices).enabled
          ? []
          : [{ from: visitAnalytics?.since ?? updatedAt, to: now }]),
      ]);
    });
  }

  /** A website's production and development environments: their tracking IDs. */
  environments(scope: WorkspaceScope, websiteId: string) {
    return this.websitesRepository
      .websiteEnvironments(scope)
      .find({ websiteId }, { projection: { environment: 1 } })
      .sort({ environment: -1 })
      .toArray();
  }

  /** The website's verified host names: where its forms may be embedded. */
  async verifiedHostnames(scope: WorkspaceScope, websiteId: string) {
    const domains = await this.websitesRepository
      .websiteDomains(scope)
      .find({ websiteId, status: 'verified' }, { projection: { hostname: 1 } })
      .toArray();
    return domains.map(({ hostname }) => hostname);
  }

  /**
   * Every host name the website has shown to be its own, also those it gave up since: where
   * visitors whose visits it measured may still be.
   */
  async everVerifiedHostnames(scope: WorkspaceScope, websiteId: string) {
    const domains = await this.websitesRepository
      .websiteDomains(scope)
      .find(
        { websiteId, $or: [{ status: 'verified' }, { verifiedAt: { $exists: true } }] },
        { projection: { hostname: 1 } },
      )
      .toArray();
    return domains.map(({ hostname }) => hostname);
  }

  /** Every active website's name and verified host names: where a shared link may lead. */
  async withHostnames(scope: WorkspaceScope, limit: number, session?: ClientSession) {
    const option = session ? { session } : {};
    // One after the other: a transaction can't do two things at once.
    const websites = await this.websitesRepository
      .websites(scope)
      .find(
        { status: 'active' },
        { ...option, projection: { name: 1 }, sort: { name: 1, _id: 1 }, limit },
      )
      .toArray();
    const domains = await this.websitesRepository
      .websiteDomains(scope)
      .find({ status: 'verified' }, { ...option, projection: { hostname: 1, websiteId: 1 } })
      .toArray();
    return websites.map(({ _id, name }) => ({
      id: _id,
      name,
      hostnames: domains
        .filter(({ websiteId }) => websiteId === _id)
        .map(({ hostname }) => hostname)
        .sort(),
    }));
  }

  /**
   * Writes the website inside the caller's transaction, so every change that counts its forms
   * serializes with the others. Returns the website as written, or null.
   */
  lockForForms(scope: WorkspaceScope, websiteId: string, session: ClientSession) {
    return this.websitesRepository
      .websites(scope)
      .findOneAndUpdate(
        { _id: websiteId },
        { $inc: { formRevision: 1 } },
        { session, returnDocument: 'after' },
      );
  }

  lockForApiKeyCreation(scope: WorkspaceScope, websiteId: string, session: ClientSession) {
    return this.websitesRepository
      .websites(scope)
      .findOneAndUpdate(
        { _id: websiteId, status: 'active' },
        { $inc: { apiKeyRevision: 1 } },
        { session, returnDocument: 'after', projection: { _id: 1 } },
      );
  }

  /** Writes the active website so a concurrent archive conflicts with intake. */
  private async admitActive(scope: WorkspaceScope, websiteId: string, session: ClientSession) {
    return Boolean(
      await this.websitesRepository
        .websites(scope)
        .findOneAndUpdate(
          { _id: websiteId, status: 'active' },
          { $inc: { intakeSequence: 1 } },
          { session, returnDocument: 'after' },
        ),
    );
  }

  /** Production intake also writes the verified domain so a concurrent release conflicts. */
  async admitIntake(scope: WorkspaceScope, websiteId: string, session: ClientSession) {
    if (!(await this.admitActive(scope, websiteId, session))) {
      return false;
    }
    const verified = await this.websitesRepository
      .websiteDomains(scope)
      .findOneAndUpdate(
        { websiteId, status: 'verified' },
        { $inc: { intakeSequence: 1 } },
        { session, returnDocument: 'after' },
      );
    return verified !== null;
  }
}
