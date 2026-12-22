import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { WorkspacePrivacy } from '@nithly/contracts';
import { Database } from '../../database/database.js';

export type PrivacySettings = WorkspacePrivacy & {
  _id: string;
  orgId: string;
  revision: number;
  updatedBy: string;
  updatedAt: Date;
  /** Written by every production intake, so a change to these settings conflicts with it. */
  intakeSequence?: number;
  /** Written by every save, so two saves serialize. */
  lockSequence?: number;
};

/** Owns `privacy_settings`: their documents and indexes. */
@Injectable()
export class PrivacyRepository implements OnModuleInit {
  constructor(private readonly database: Database) {}

  get privacySettings() {
    return this.database.collection<PrivacySettings>('privacy_settings');
  }

  /**
   * Declares the indexes on startup. Keep each definition exactly as it is: MongoDB refuses a
   * changed definition under the same name, and creates a second index under a new one.
   */
  async onModuleInit() {
    await this.database.connect();
    await Promise.all([this.privacySettings.createIndex({ orgId: 1 }, { unique: true })]);
  }
}
