import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { websiteAnalyticsOf, WebsitesRepository } from './websites.repository.js';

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
      .find(filter, { projection: { name: 1, status: 1 } })
      .sort({ status: 1, name: 1, _id: 1 });
    return ('limit' in options ? cursor.limit(options.limit) : cursor).toArray();
  }

  /**
   * A tracking ID's website environment, with the scope of its own workspace: the one way
   * analytics ingest learns which workspace it is serving. The ID is not a credential; ingest
   * still checks the website, its verified host names and the sender's origin.
   */
  async trackingTarget(trackingId: string) {
    const environment = await this.websitesRepository
      .websiteEnvironments(crossTenant('tracking_lookup'))
      .findOne({ _id: trackingId });
    if (!environment) {
      return null;
    }
    const scope = systemScope(environment.orgId, 'analytics');
    const website = await this.websitesRepository
      .websites(scope)
      .findOne({ _id: environment.websiteId }, { projection: { status: 1, analytics: 1 } });
    if (website?.status !== 'active') {
      return null;
    }
    return {
      scope,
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
    return this.websitesRepository.websites(scope).findOneAndUpdate(
      { _id: websiteId },
      {
        $set: {
          'analytics.enabled': settings.enabled,
          'analytics.arrivalContext': settings.arrivalContext,
          updatedAt: new Date(),
        },
        $inc: { intakeSequence: 1 },
      },
      { session, returnDocument: 'before', projection: { analytics: 1, status: 1 } },
    );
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
