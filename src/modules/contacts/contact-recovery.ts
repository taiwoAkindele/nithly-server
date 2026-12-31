import { Injectable, type OnModuleInit } from '@nestjs/common';
import { contactLimits } from '@nithly/contracts';
import { ApiException } from '../../common/http.js';
import { Database } from '../../database/database.js';
import { crossTenant, systemScope } from '../../platform/access/scopes.js';
import { LedgerCopy, LedgerUnavailable, optOutKind } from '../../platform/safety/ledger-copy.js';
import type { LedgerFact } from '../../platform/safety/ledger.repository.js';
import {
  Recovery,
  type RecoveryContext,
  type RecoveryResult,
} from '../../platform/safety/recovery.js';
import { ConsentRecords } from '../submissions/index.js';
import { Suppressions } from '../suppressions/index.js';
import { ContactRecords } from './contact-records.js';
import { type Contact, ContactsRepository } from './contacts.repository.js';

const stateKind = 'contact_state';
type StateFact = Pick<Contact, 'state' | 'deletedAt' | 'purgeAt'> & { contactId?: string };

const dayMs = 86_400_000;
/** When a contact deleted now is gone for good. */
export const purgeAfter = (deletedAt: Date) =>
  new Date(deletedAt.getTime() + contactLimits.recoveryDays * dayMs);

const notSaved = () =>
  new ApiException(
    503,
    'unavailable',
    'Nithly can’t delete contacts safely right now, so nothing was deleted. Try again in a few minutes.',
  );

/**
 * What the ledger remembers of contacts, and what is done with it after a restore: people who
 * unsubscribed are unsubscribed again, and contacts that were deleted are in Recently deleted
 * again. Nobody counts as subscribed until they have agreed anew, or the business has recorded
 * that they did: a restore never brings back earlier marketing consent, whatever the ledger knows.
 */
@Injectable()
export class ContactRecovery implements OnModuleInit {
  constructor(
    private readonly repository: ContactsRepository,
    private readonly records: ContactRecords,
    private readonly consents: ConsentRecords,
    private readonly suppressions: Suppressions,
    private readonly db: Database,
    private readonly ledger: LedgerCopy,
    private readonly recovery: Recovery,
  ) {}

  onModuleInit() {
    this.ledger.register({ kind: stateKind, changed: (from) => this.changedSince(from) });
    this.recovery.register({ name: 'contacts', reconcile: (context) => this.reconcile(context) });
  }

  private async *changedSince(from: Date) {
    const changed = this.repository.contacts(crossTenant('ledger_copy')).find(
      { stateAt: { $gte: from } },
      {
        sort: { stateAt: 1 },
        projection: { orgId: 1, state: 1, stateAt: 1, deletedAt: 1, purgeAt: 1 },
        readConcern: 'majority',
      },
    );
    for await (const { _id, orgId, state, stateAt, deletedAt, purgeAt } of changed) {
      if (stateAt) {
        yield {
          _id,
          orgId,
          at: stateAt,
          data: {
            state,
            ...(deletedAt && { deletedAt }),
            ...(purgeAt && { purgeAt }),
          } satisfies StateFact,
        };
      }
    }
  }

  /** Written down before contacts are deleted. Without that, they aren't. */
  async announceDeleted(orgId: string, contactIds: readonly string[], deletedAt: Date) {
    const at = new Date();
    try {
      await this.ledger.ahead(
        contactIds.map((contactId) => ({
          kind: stateKind,
          orgId,
          at,
          data: {
            contactId,
            state: 'deleted',
            deletedAt,
            purgeAt: purgeAfter(deletedAt),
          } satisfies StateFact,
        })),
        { required: true },
      );
    } catch (error) {
      throw error instanceof LedgerUnavailable ? notSaved() : error;
    }
  }

  /** Contacts are deleted, or not, as they last were. */
  private async restoreStates(facts: AsyncIterable<LedgerFact>) {
    const latest = new Map<string, { orgId: string; at: Date; fact: StateFact }>();
    for await (const { _id, orgId, at, data } of facts) {
      const fact = data as StateFact;
      const contactId = fact.contactId ?? _id.slice(stateKind.length + 1);
      const other = latest.get(contactId);
      if (orgId && (!other || other.at < at)) {
        latest.set(contactId, { orgId, at, fact });
      }
    }
    let deleted = 0;
    let active = 0;
    const review: string[] = [];
    for (const [_id, { orgId, at, fact }] of latest) {
      const scope = systemScope(orgId, 'recovery');
      const { state, deletedAt = at, purgeAt = purgeAfter(deletedAt) } = fact;
      const changed = await this.db.transaction(async (session) => {
        const contact = await this.records.lock(scope, { _id }, session);
        if (!contact || contact.state === state || (contact.stateAt && contact.stateAt >= at)) {
          return null;
        }
        if (contact.restrictedAt) {
          // Kept as it is while restricted; whether it still should be is for a person to say.
          return 'review' as const;
        }
        await this.records.update(
          scope,
          contact,
          state === 'deleted'
            ? { state, deletedAt, purgeAt }
            : { state, deletedAt: undefined, purgeAt: undefined },
          session,
        );
        return state;
      });
      deleted += changed === 'deleted' ? 1 : 0;
      active += changed === 'active' ? 1 : 0;
      if (changed === 'review') {
        review.push(_id);
      }
    }
    return { deleted, active, review };
  }

  /** Consent that an opt-out ended is withdrawn again, so the evidence says so too. */
  private async withdraw() {
    let withdrawn = 0;
    for await (const { orgId, email } of this.consents.givenPeople(crossTenant('recovery'))) {
      const scope = systemScope(orgId, 'recovery');
      withdrawn += await this.db.transaction(async (session) => {
        const optOut = await this.suppressions.find(scope, email, session);
        return optOut
          ? this.consents.withdraw(
              scope,
              email,
              { at: optOut.at, channel: 'request', userId: 'recovery', until: optOut.at },
              session,
            )
          : 0;
      });
    }
    return withdrawn;
  }

  /** Whether each contact may be sent marketing, worked out again. */
  private async workOut() {
    let changed = 0;
    const known = this.repository
      .contacts(crossTenant('recovery'))
      .find({}, { projection: { orgId: 1, email: 1, 'marketing.status': 1 } });
    for await (const { _id, orgId, email, marketing: before } of known) {
      const scope = systemScope(orgId, 'recovery');
      // Nothing was ever said about most contacts, and an opt-out is all that could change that.
      if (before.status === 'not_set' && !(email && (await this.suppressions.find(scope, email)))) {
        continue;
      }
      changed += await this.db.transaction(async (session) => {
        const contact = await this.records.lock(scope, { _id }, session);
        if (!contact) {
          return 0;
        }
        const marketing = await this.records.marketing(scope, contact, session);
        await this.records.update(scope, contact, { marketing }, session);
        return marketing.status === contact.marketing.status ? 0 : 1;
      });
    }
    return changed;
  }

  private async reconcile(context: RecoveryContext): Promise<RecoveryResult> {
    const optOuts = await this.suppressions.restore(context.all(optOutKind));
    await context.holdConsents();
    const withdrawn = await this.withdraw();
    const changed = await this.workOut();
    const { deleted, active, review } = await this.restoreStates(context.facts(stateKind));
    return {
      done: {
        optOutsRestored: optOuts.restored,
        optOutsLiftedAgain: optOuts.lifted,
        consentsWithdrawnAgain: withdrawn,
        contactsNoLongerSubscribed: changed,
        contactsDeletedAgain: deleted,
        contactsBroughtBackAgain: active,
        marketingConsentHeld: 1,
      },
      review: { restrictedContactsDeletedSince: review },
    };
  }
}
