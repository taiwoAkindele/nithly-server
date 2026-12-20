import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Module } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { CONFIG, type Config } from './config.js';
import {
  Database,
  type AuditAction,
  type AuditDetails,
  type AuditEvent,
  type AuditResource,
} from './database.js';

export type AuditRecord = {
  actorUserId: string;
  action: AuditAction;
  resource: AuditResource;
  requestId: string;
  details?: AuditDetails;
} & ({ scope: 'account' } | { scope: 'workspace'; orgId: string });

const maximumDetails = 8;
const maximumDetailLength = 255;

/**
 * Writes audit events. Always pass the transaction of the change being recorded, so an event
 * exists if and only if the change committed. Details are short labels, never secrets or tokens.
 */
@Injectable()
export class AuditService {
  constructor(
    private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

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
      purgeAt: new Date(occurredAt.getTime() + this.config.AUDIT_RETENTION_DAYS * 86_400_000),
    };
    await this.db.auditEvents.insertOne(event, { session });
  }
}

@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
