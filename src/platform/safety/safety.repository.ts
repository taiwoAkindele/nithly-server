import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';

/**
 * Why nothing runs. `earlier_data`: this database knows less than it did, so a backup was put
 * back. `other_database`: the ledger belongs to another one. `announced`: an operator said that a
 * restore is about to happen.
 */
export type RecoveryCause = 'earlier_data' | 'other_database' | 'announced';
export type RecoveryLock = { why: RecoveryCause; at: Date; by: string; reference?: string };
/** What was put right after a restore. `complete`: the ledger knew all that the backup forgot. */
export type Reconciled = { at: Date; complete: boolean; backupAt: Date | null };

/** Which database this is, and how far it has come. One document. */
export type PlatformState = {
  _id: 'platform';
  /** Made once, for as long as this deployment has a database. A backup brings it back. */
  databaseId: string;
  /** Raised every few seconds while a server runs, and never lowered. A backup lowers it. */
  beat: number;
  beatAt?: Date;
  /** It has been bound to a ledger. One that is empty after that has lost its memory. */
  boundAt?: Date;
  /** The least a server has to know about safety to send customer email. */
  minimumLevel?: number;
  recovery?: RecoveryLock;
  reconciled?: Reconciled;
  /** The latest decisions of operators, newest last. */
  history?: { action: string; at: Date; by: string; reference: string; value?: string }[];
};

/** Owns `platform_state`: its document. */
@Injectable()
export class SafetyRepository {
  constructor(private readonly database: Database) {}

  get state() {
    return this.database.collection<PlatformState>('platform_state');
  }
}
