import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import type { WorkspaceScope } from '../../platform/access/scopes.js';
import { WebsitesRepository } from './websites.repository.js';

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

  /** The website's verified host names: where its forms may be embedded. */
  async verifiedHostnames(scope: WorkspaceScope, websiteId: string) {
    const domains = await this.websitesRepository
      .websiteDomains(scope)
      .find({ websiteId, status: 'verified' }, { projection: { hostname: 1 } })
      .toArray();
    return domains.map(({ hostname }) => hostname);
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
  async admitDevelopmentIntake(scope: WorkspaceScope, websiteId: string, session: ClientSession) {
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
    if (!(await this.admitDevelopmentIntake(scope, websiteId, session))) {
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
