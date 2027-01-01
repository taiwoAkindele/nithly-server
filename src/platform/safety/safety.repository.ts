import { Injectable } from '@nestjs/common';
import { Database } from '../../database/database.js';

/**
 * Why nothing runs. `earlier_data`: this database knows less than it did, so a backup was put
 * back. `other_database`: the ledger belongs to another one. `announced`: an operator said that a
 * restore is about to happen. The last two are never stored, and end by themselves.
 * `unconfirmed`: this server started while the ledger is away, and nothing else shows that the
 * database is the latest one. `newer_release`: a release this one can't safely follow has run.
 */
export type RecoveryCause =
  'earlier_data' | 'other_database' | 'announced' | 'unconfirmed' | 'newer_release';
export type RecoveryLock = { why: RecoveryCause; at: Date; by: string; reference?: string };
/**
 * Why the ledger doesn't cover everything between a backup and the moment it was put back.
 * `not_closed`: the old database wasn't closed first, so something may have been decided in its
 * last moments that the ledger never heard of.
 */
export type NotCovered =
  'no_ledger' | 'backup_unknown' | 'backup_before_ledger' | 'backup_too_old' | 'not_closed';
/** What was put right after a restore. `complete`: the ledger knew all that the backup forgot. */
export type Reconciled = {
  at: Date;
  complete: boolean;
  backupAt: Date | null;
  missing?: NotCovered;
  /** Deletions known only as a number, from before each was kept: a person repeats them. */
  unrepeated?: number;
  /** What the release that did it knew about safety. Missing for level 2. */
  level?: number;
};

/**
 * What this version knows about safety. Raise it with a change that an earlier version would
 * undo. Then raise `minimumLevel` in the migration that comes with it, to keep earlier versions
 * from sending customer email, or `minimumRelease` here, to keep them from running at all.
 *
 * 3: repeats the deletions of visitors after a restore. Release A (2) may still run after a
 * rollback, and can't finish a recovery once there is such a deletion: see `LedgerRepository.fence`.
 */
export const safetyLevel = 3;
/** The earliest version that may run on a database this one has used. */
export const minimumRelease = 2;
/**
 * What versions before `minimumRelease` existed find in `recovery`, the field they stop for. It
 * stays there: after a rollback they answer "temporarily unavailable" and change nothing, instead
 * of deleting, unsubscribing and collecting under the old rules.
 */
export const earlierReleases: RecoveryLock = {
  why: 'announced',
  at: new Date(0),
  by: 'newer_server',
  reference: 'minimum release',
};

/** Which database this is, and how far it has come. One document. */
export type PlatformState = {
  _id: 'platform';
  /** Made once, for as long as this deployment has a database. A backup brings it back. */
  databaseId: string;
  /** Raised every few seconds while a server runs, and never lowered. A backup lowers it. */
  beat: number;
  beatAt?: Date;
  /** A server that had shown this to be the latest database was running on it at this time. */
  aliveAt?: Date;
  /** It has been bound to a ledger. One that is empty after that has lost its memory. */
  boundAt?: Date;
  /** The least a server has to know about safety to send customer email. */
  minimumLevel?: number;
  /** The earliest version that may run here. A version that knows less refuses to start. */
  minimumRelease?: number;
  /** For earlier versions only: see `earlierReleases`. */
  recovery?: RecoveryLock;
  /** Everything is stopped, until an operator starts it again. */
  stopped?: RecoveryLock;
  reconciled?: Reconciled;
  /**
   * Marketing consent recorded before this isn't relied on: a backup was put back at this time,
   * and consent it holds may have been withdrawn since.
   */
  consentsFrom?: Date;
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
