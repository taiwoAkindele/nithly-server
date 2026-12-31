import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { type Config, CONFIG } from '../../config/config.js';
import { crossTenant, systemScope, type WorkspaceScope } from '../../platform/access/scopes.js';
import { tokenHash } from '../../platform/crypto/tokens.js';
import { LedgerCopy, optOutKind } from '../../platform/safety/ledger-copy.js';
import { ledgerDigest } from '../../platform/safety/ledger-keys.js';
import type { LedgerFact } from '../../platform/safety/ledger.repository.js';
import { type Suppression, SuppressionsRepository } from './suppressions.repository.js';

/** The digest that stands for one address in one workspace. */
export const suppressionId = (orgId: string, email: string) =>
  tokenHash(`marketing:${orgId}:${email.trim().toLowerCase()}`);

const dayMs = 86_400_000;
/** Marks a record that only the ledger remembered: its digest is the ledger's own. */
const keyedPrefix = 'k:';
const changedOf = ({ changedAt, at }: Suppression) => changedAt ?? at;

type OptOutFact = Pick<Suppression, 'at' | 'source' | 'lifted'> & { key?: string };
type RememberedOptOut = OptOutFact & { orgId: string; changedAt: Date };

/**
 * The workspace's marketing opt-outs. One outlives the response it came from, the contact, and a
 * request to erase the person, so nothing done later (an import, another form, a new contact)
 * can start marketing to them again by accident. Only a member confirming that the person asked
 * to be written to lifts it. There is no list to read: other modules ask about one address.
 *
 * It outlives a restored backup as well. The safety ledger holds a keyed digest of each record,
 * so one the backup has never heard of is put back, and still answers for its address.
 */
@Injectable()
export class Suppressions implements OnModuleInit {
  constructor(
    private readonly repository: SuppressionsRepository,
    private readonly ledger: LedgerCopy,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  onModuleInit() {
    if (this.config.safety.optOuts) {
      this.ledger.register({ kind: optOutKind, changed: (from) => this.changedSince(from) });
    }
  }

  /** What the ledger calls a record: by the secret in use first, then by earlier ones. */
  private keysOf(id: string) {
    return id.startsWith(keyedPrefix)
      ? [id.slice(keyedPrefix.length)]
      : this.config.safety.secrets.map((secret) => ledgerDigest(secret, 'marketing', id));
  }

  /** Every record an address may have. */
  private idsOf({ orgId }: WorkspaceScope, email: string) {
    const id = suppressionId(orgId, email);
    return [id, ...this.keysOf(id).map((key) => `${keyedPrefix}${key}`)];
  }

  async find(scope: WorkspaceScope, email: string, session?: ClientSession) {
    const records = await this.repository
      .suppressions(scope)
      .find({ _id: { $in: this.idsOf(scope, email) } }, session ? { session } : {})
      .toArray();
    const [latest] = records.sort(
      (one, other) => changedOf(other).getTime() - changedOf(one).getTime(),
    );
    return latest && !latest.lifted ? latest : null;
  }

  /** The latest opt-out stands: it is what a later opt-in is compared with. */
  async add(
    scope: WorkspaceScope,
    email: string,
    { at, source }: Pick<Suppression, 'at' | 'source'>,
    session: ClientSession,
  ) {
    const known = await this.find(scope, email, session);
    if (known && known.at >= at) {
      return;
    }
    const _id = suppressionId(scope.orgId, email);
    const changedAt = new Date();
    const record = { at, source: known?.source ?? source };
    const [key] = this.keysOf(_id);
    if (key && this.config.safety.optOuts) {
      await this.ledger.ahead([
        {
          kind: optOutKind,
          orgId: scope.orgId,
          at: changedAt,
          data: { ...record, key } satisfies OptOutFact,
        },
      ]);
    }
    await this.repository
      .suppressions(scope)
      .replaceOne({ _id }, { orgId: scope.orgId, ...record, changedAt }, { upsert: true, session });
  }

  /** Lifted on the word of a member who confirmed it with the person. */
  async lift(scope: WorkspaceScope, email: string, session: ClientSession) {
    const now = new Date();
    const { modifiedCount } = await this.repository
      .suppressions(scope)
      .updateMany(
        { _id: { $in: this.idsOf(scope, email) }, lifted: { $exists: false } },
        { $set: { lifted: now, changedAt: now, purgeAt: this.purgeAfter(now) } },
        { session },
      );
    return modifiedCount > 0;
  }

  /** As long as the ledger remembers that it was lifted. */
  private purgeAfter(lifted: Date) {
    return new Date(lifted.getTime() + this.config.safety.retentionDays * dayMs);
  }

  private async *changedSince(from: Date) {
    const records = this.repository.suppressions(crossTenant('ledger_copy'));
    // An earlier server doesn't write down when: what it adds counts as changed now.
    await records.updateMany(
      { changedAt: { $exists: false } },
      { $set: { changedAt: new Date() } },
    );
    const changed = records.find(
      { changedAt: { $gte: from } },
      { sort: { changedAt: 1 }, readConcern: 'majority' },
    );
    for await (const record of changed) {
      const { _id, orgId, at, source, lifted } = record;
      const [key] = this.keysOf(_id);
      if (key) {
        yield {
          _id: key,
          orgId,
          at: changedOf(record),
          data: { at, source, ...(lifted && { lifted }) } satisfies OptOutFact,
        };
      }
    }
  }

  /**
   * After a restore: every opt-out is again as it last was, also for people the backup has never
   * heard of. The later of what the ledger and the backup say stands, so it is safe to repeat.
   */
  async restore(facts: AsyncIterable<LedgerFact>) {
    const remembered = new Map<string, RememberedOptOut>();
    for await (const { _id, orgId, at: changedAt, data } of facts) {
      const fact = data as OptOutFact;
      const key = fact.key ?? _id.slice(optOutKind.length + 1);
      const other = remembered.get(key);
      if (orgId && (!other || other.changedAt < changedAt)) {
        remembered.set(key, { ...fact, orgId, changedAt });
      }
    }
    const put = async (_id: string, fact: RememberedOptOut) => {
      const { orgId, at, source, lifted, changedAt } = fact;
      await this.repository.suppressions(systemScope(orgId, 'recovery')).replaceOne(
        { _id },
        {
          orgId,
          at,
          source,
          changedAt,
          ...(lifted && { lifted, purgeAt: this.purgeAfter(lifted) }),
        },
        { upsert: true },
      );
    };
    let restored = 0;
    let lifted = 0;
    for await (const record of this.repository.suppressions(crossTenant('recovery')).find({})) {
      for (const key of this.keysOf(record._id)) {
        const fact = remembered.get(key);
        remembered.delete(key);
        if (fact && fact.orgId === record.orgId && fact.changedAt > changedOf(record)) {
          await put(record._id, fact);
          restored += fact.lifted ? 0 : 1;
          lifted += fact.lifted ? 1 : 0;
        }
      }
    }
    // The rest are unknown here. One that was lifted since leaves nothing to put back.
    for (const [key, fact] of remembered) {
      if (!fact.lifted) {
        await put(`${keyedPrefix}${key}`, fact);
        restored += 1;
      }
    }
    return { restored, lifted };
  }
}
