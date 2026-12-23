import { Inject, Injectable } from '@nestjs/common';
import { normalizeHostname } from '@nithly/contracts';
import { type Config, CONFIG } from '../../config/config.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { DomainLookup } from './domain-lookup.js';
import { WebsitesRepository } from './websites.repository.js';
import { recordName, recordValue } from './websites.service.js';

export type RecoveryRequest = {
  hostname: string;
  /** The website of the workspace asking for the domain. */
  claimantWebsiteId: string;
  /** The support ticket this recovery answers. Recorded in both workspaces' audit events. */
  reference: string;
  /** The support operator's identifier (never a customer's personal data). */
  operator: string;
  apply: boolean;
};

export class RecoveryRefused extends Error {}

/**
 * Support-assisted recovery of a domain verified by another workspace. There is no automatic
 * takeover: an operator runs this for a reviewed request. It requires fresh proof (the claimant's
 * current, unexpired code published in DNS now), moves only the domain claim, and never moves
 * any of the other workspace's data.
 */
@Injectable()
export class DomainRecovery {
  constructor(
    private readonly websitesRepository: WebsitesRepository,
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
    private readonly lookup: DomainLookup,
    private readonly audit: AuditService,
  ) {}

  async recover(request: RecoveryRequest) {
    const normalized = normalizeHostname(request.hostname, {
      allowReserved: this.config.surfaces.localInstance,
    });
    if (!normalized.ok) {
      throw new RecoveryRefused('The host name is not valid.');
    }
    const { hostname } = normalized;
    // The operator names a website, not a workspace: found across workspaces, then scoped.
    const claimantDomain = await this.websitesRepository
      .websiteDomains(crossTenant('support_tool'))
      .findOne({ websiteId: request.claimantWebsiteId, hostname, status: 'unverified' });
    if (!claimantDomain) {
      throw new RecoveryRefused(
        'The claimant website has no unverified domain with this host name.',
      );
    }
    const claimantScope = systemScope(claimantDomain.orgId, 'support_tool');
    const claimant = await this.websitesRepository.websites(claimantScope).findOne({
      _id: claimantDomain.websiteId,
      orgId: claimantDomain.orgId,
      status: 'active',
    });
    if (!claimant) {
      throw new RecoveryRefused('The claimant website is archived or missing.');
    }
    const challenge = await this.websitesRepository.domainVerifications(claimantScope).findOne({
      domainId: claimantDomain._id,
      state: 'active',
      expiresAt: { $gt: new Date() },
    });
    if (!challenge) {
      throw new RecoveryRefused('The claimant has no current code. Ask them to get a new code.');
    }
    const holder = await this.websitesRepository
      .websiteDomains(crossTenant('verified_domain_uniqueness'))
      .findOne({ hostname, status: 'verified' });
    if (!holder) {
      throw new RecoveryRefused('No workspace holds this domain. The claimant can verify it now.');
    }
    if (holder.orgId === claimantDomain.orgId) {
      throw new RecoveryRefused('The claimant’s own workspace already holds this domain.');
    }
    const answer = await this.lookup.txt(recordName(hostname));
    if (answer.kind !== 'records' || !answer.values.includes(recordValue(challenge.token))) {
      throw new RecoveryRefused('The claimant’s current record is not in DNS. No change was made.');
    }

    const summary = {
      hostname,
      releasedFrom: { orgId: holder.orgId, websiteId: holder.websiteId },
      verifiedFor: { orgId: claimantDomain.orgId, websiteId: claimantDomain.websiteId },
      applied: request.apply,
    };
    if (!request.apply) {
      return summary;
    }

    const holderScope = systemScope(holder.orgId, 'support_tool');
    const details = { reference: request.reference, operator: request.operator, hostname };
    await this.db.transaction(async (session) => {
      const now = new Date();
      const released = await this.websitesRepository
        .websiteDomains(holderScope)
        .updateOne(
          { _id: holder._id, status: 'verified' },
          { $set: { status: 'released', releasedAt: now, releaseReason: 'support_recovery' } },
          { session },
        );
      const won = await this.websitesRepository
        .domainVerifications(claimantScope)
        .updateOne(
          { _id: challenge._id, state: 'active', expiresAt: { $gt: now } },
          { $set: { state: 'succeeded', lastCheckedAt: now }, $unset: { lastResult: '' } },
          { session },
        );
      const verified = await this.websitesRepository
        .websiteDomains(claimantScope)
        .updateOne(
          { _id: claimantDomain._id, status: 'unverified' },
          { $set: { status: 'verified', verifiedAt: now } },
          { session },
        );
      const claimantActive = await this.websitesRepository
        .websites(claimantScope)
        .updateOne(
          { _id: claimant._id, status: 'active' },
          { $inc: { revision: 1 }, $set: { updatedAt: now } },
          { session },
        );
      await this.websitesRepository
        .websites(holderScope)
        .updateOne(
          { _id: holder.websiteId },
          { $inc: { revision: 1 }, $set: { updatedAt: now } },
          { session },
        );
      if (
        released.modifiedCount !== 1 ||
        won.modifiedCount !== 1 ||
        verified.modifiedCount !== 1 ||
        claimantActive.modifiedCount !== 1
      ) {
        throw new RecoveryRefused('Something changed during recovery. No change was made.');
      }
      await this.audit.record(session, {
        scope: 'workspace',
        orgId: holder.orgId,
        actorUserId: 'support',
        action: 'website.domain_released',
        resource: { type: 'website', id: holder.websiteId },
        details: { ...details, reason: 'support_recovery' },
        requestId: request.reference,
      });
      await this.audit.record(session, {
        scope: 'workspace',
        orgId: claimantDomain.orgId,
        actorUserId: 'support',
        action: 'website.domain_recovered',
        resource: { type: 'website', id: claimant._id },
        details,
        requestId: request.reference,
      });
    });
    return summary;
  }
}
