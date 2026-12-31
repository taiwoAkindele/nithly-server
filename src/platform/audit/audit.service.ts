import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { Logger } from '../logging/logger.js';
import {
  type AuditAction,
  type AuditDetails,
  type AuditEvent,
  AuditRepository,
  type AuditResource,
} from './audit.repository.js';

export type AuditRecord = {
  actorUserId: string;
  action: AuditAction;
  resource: AuditResource;
  requestId: string;
  details?: AuditDetails;
} & ({ scope: 'account' } | { scope: 'workspace'; orgId: string });

const maximumDetails = 10;
const maximumDetailLength = 255;

/**
 * Writes audit events. Always pass the transaction of the change being recorded, so an event
 * exists if and only if the change committed. Details are short labels, never secrets or tokens.
 *
 * Each is logged too, as codes and identifiers. The log is kept apart from the database, so it
 * still says what was decided after a backup that a restored database knows nothing of: a key
 * revoked, a workflow paused, someone removed. It may also name a change that was then undone or
 * tried twice, so it says where to look, not what is so.
 */
@Injectable()
export class AuditService {
  private readonly listeners: ((event: AuditEvent) => Promise<void>)[] = [];

  constructor(
    private readonly auditRepository: AuditRepository,
    @Inject(CONFIG) private readonly config: Config,
    private readonly logger: Logger,
  ) {}

  /** Told of each event inside its transaction, before it commits. It must not fail. */
  onRecorded(listener: (event: AuditEvent) => Promise<void>) {
    this.listeners.push(listener);
  }

  async record(session: ClientSession, record: AuditRecord) {
    const details = record.details && Object.entries(record.details);
    if (
      details &&
      (details.length > maximumDetails ||
        details.some(
          ([key, value]) =>
            key.length > 40 || (typeof value === 'string' && value.length > maximumDetailLength),
        ))
    ) {
      throw new Error('Audit details exceed their bounds.');
    }
    const occurredAt = new Date();
    const event: AuditEvent = {
      ...record,
      _id: randomUUID(),
      occurredAt,
      purgeAt: new Date(occurredAt.getTime() + this.config.audit.retentionDays * 86_400_000),
    };
    await this.auditRepository.auditEvents.insertOne(event, { session });
    for (const listener of this.listeners) {
      await listener(event);
    }
    this.logger.info({
      event: 'audit',
      action: record.action,
      resourceType: record.resource.type,
      resourceId: record.resource.id,
      ...(record.scope === 'workspace' && { workspaceId: record.orgId }),
    });
  }
}
