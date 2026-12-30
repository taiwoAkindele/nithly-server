import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { crossTenant, type WorkspaceScope } from '../../platform/access/scopes.js';
import { AuditService } from '../../platform/audit/audit.service.js';
import { tokenHash } from '../../platform/crypto/tokens.js';
import { Logger } from '../../platform/logging/logger.js';
import { ApiKeysRepository, type ApiKey } from './api-keys.repository.js';

export type ApiKeyPrincipal = {
  kind: 'api_key';
  keyId: string;
  orgId: string;
  websiteId: string;
  environment: ApiKey['environment'];
};

export const activeKey = { revokedAt: null };

@Injectable()
export class ApiKeyRecords {
  constructor(
    private readonly keys: ApiKeysRepository,
    private readonly audit: AuditService,
    private readonly logger: Logger,
  ) {}

  async authenticate(secret: string): Promise<ApiKeyPrincipal | null> {
    const key = await this.keys.apiKeys(crossTenant('api_key_lookup')).findOne(
      // A test key (`nk_test_`), from before test mode was retired, no longer sends anything.
      { verifier: tokenHash(secret), environment: 'production', ...activeKey },
      { projection: { _id: 1, orgId: 1, websiteId: 1, environment: 1 } },
    );
    return (
      key && {
        kind: 'api_key',
        keyId: key._id,
        orgId: key.orgId,
        websiteId: key.websiteId,
        environment: key.environment,
      }
    );
  }

  async isActive(scope: WorkspaceScope, key: ApiKeyPrincipal, session: ClientSession) {
    return Boolean(
      await this.keys
        .apiKeys(scope)
        .findOne(
          { _id: key.keyId, websiteId: key.websiteId, environment: key.environment, ...activeKey },
          { session, projection: { _id: 1 } },
        ),
    );
  }

  /** Whether a key by its identifier is still in use, for work about what it sent. */
  async inUse(scope: WorkspaceScope, keyId: string, session?: ClientSession) {
    return Boolean(
      await this.keys
        .apiKeys(scope)
        .findOne(
          { _id: keyId, ...activeKey },
          { projection: { _id: 1 }, ...(session && { session }) },
        ),
    );
  }

  async markUsed(scope: WorkspaceScope, key: ApiKeyPrincipal, now: Date) {
    try {
      await this.keys.apiKeys(scope).updateOne(
        {
          _id: key.keyId,
          websiteId: key.websiteId,
          ...activeKey,
          $or: [
            { lastUsedAt: { $exists: false } },
            { lastUsedAt: { $lte: new Date(now.getTime() - 3_600_000) } },
          ],
        },
        { $set: { lastUsedAt: now } },
      );
    } catch {
      this.logger.warn({ event: 'api_key_usage_failed', outcome: 'update_failed' });
    }
  }

  async revokeWebsite(
    scope: WorkspaceScope,
    websiteId: string,
    userId: string,
    requestId: string,
    revokedAt: Date,
    session: ClientSession,
  ) {
    const keys = this.keys.apiKeys(scope);
    const active = await keys.find({ websiteId, ...activeKey }, { session }).toArray();
    await keys.updateMany(
      { websiteId, ...activeKey },
      { $set: { revokedAt, revokedBy: userId } },
      { session },
    );
    for (const key of active) {
      await this.record(session, key, userId, requestId, 'api_key.revoked');
    }
  }

  record(
    session: ClientSession,
    key: ApiKey,
    userId: string,
    requestId: string,
    action: 'api_key.created' | 'api_key.revoked',
  ) {
    return this.audit.record(session, {
      scope: 'workspace',
      orgId: key.orgId,
      actorUserId: userId,
      action,
      resource: { type: 'api_key', id: key._id },
      details: { websiteId: key.websiteId, environment: key.environment, prefix: key.prefix },
      requestId,
    });
  }
}
