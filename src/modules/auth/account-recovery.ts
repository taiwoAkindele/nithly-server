import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UsersRepository } from '../../core/users.repository.js';
import {
  Recovery,
  type RecoveryContext,
  type RecoveryResult,
  resourcesOf,
} from '../../platform/safety/recovery.js';
import { PasswordLinksRepository } from './password-links.repository.js';
import { SessionsRepository } from './sessions.repository.js';

/**
 * After a restore: everyone signs in again, and no link sent before works. A password changed
 * since the backup is the old one again, which may be why it was changed, so it stops working.
 * Without a complete ledger that goes for every password: people set a new one from their email.
 */
@Injectable()
export class AccountRecovery implements OnModuleInit {
  constructor(
    private readonly sessions: SessionsRepository,
    private readonly links: PasswordLinksRepository,
    private readonly users: UsersRepository,
    private readonly recovery: Recovery,
  ) {}

  onModuleInit() {
    this.recovery.register({ name: 'accounts', reconcile: (context) => this.reconcile(context) });
  }

  private async reconcile({ complete, decided }: RecoveryContext): Promise<RecoveryResult> {
    const sessions = await this.sessions.sessions.deleteMany({});
    await this.sessions.signInAttempts.deleteMany({});
    await this.links.passwordResets.deleteMany({});
    await this.links.registrationLinks.deleteMany({});
    await this.users.users.updateMany(
      { emailVerification: { $exists: true } },
      { $unset: { emailVerification: true } },
    );
    // Digests nobody knows a password for. The way back in is a link to the account's address.
    const passwords = await this.users.users.updateMany(
      {
        password: { $exists: true },
        ...(complete && { _id: { $in: resourcesOf(decided, 'account.password_changed') } }),
      },
      {
        $set: {
          password: {
            salt: randomBytes(16).toString('hex'),
            digest: randomBytes(32).toString('hex'),
            version: randomUUID(),
          },
        },
      },
    );
    return {
      done: { sessionsEnded: sessions.deletedCount, passwordsToReset: passwords.modifiedCount },
    };
  }
}
