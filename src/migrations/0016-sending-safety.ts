import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

type Settings = Record<string, unknown> & { _id: string; limits?: Record<string, number> };

/**
 * Finding what changed since a time, for the safety ledger, and what the provider account was
 * used for. Creates indexes, and changes no existing record.
 */
export const sendingSafetyIndexes: Record<
  string,
  readonly (readonly [IndexSpecification, CreateIndexesOptions])[]
> = {
  audit_events: [[{ occurredAt: 1 }, {}]],
  email_stops: [[{ at: 1 }, {}]],
  email_suppressions: [[{ changedAt: 1 }, {}]],
  mail_usage: [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]],
};

const former = 'customer';
const current = 'customer-2';
const shared = ['provider-daily', 'provider-monthly', 'reserve-daily', 'reserve-monthly'];

/**
 * Email settings move to a document of their own, and the one that earlier servers read is
 * paused. So a rollback can't send customer email: those servers don't ask whether a person
 * wanted it, and don't notice a restore the way this one does. Everything else they do goes on.
 * Nothing is deleted, and running it again changes nothing more.
 */
export const addSendingSafety: Migration = {
  id: '0016-sending-safety',
  description: 'Move email settings, keep earlier servers from sending customer email, add indexes',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(sendingSafetyIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
    const settings = db.collection<Settings>('email_settings');
    const before = await settings.findOne({ _id: former });
    if (before && !(await settings.findOne({ _id: current }))) {
      const { limits = {} } = before;
      // Not its access, which used to be given one by one, nor how it used to notice a restore.
      const left = ['_id', 'access', 'watch', 'unverified', 'limits'];
      const kept = Object.fromEntries(
        Object.entries(before).filter(([name]) => !left.includes(name)),
      );
      const own = Object.fromEntries(
        Object.entries(limits).filter(
          ([name]) => !shared.includes(name) && name !== 'unattended-minutes',
        ),
      );
      const ofAccount = Object.fromEntries(
        Object.entries(limits).filter(([name]) => shared.includes(name)),
      );
      if (ofAccount['reserve-daily'] === 0 && ofAccount['reserve-monthly'] === 0) {
        // That is how an account of its own used to be said.
        delete ofAccount['reserve-daily'];
        delete ofAccount['reserve-monthly'];
        ofAccount['separate-account'] = 1;
      }
      if (Object.keys(ofAccount).length > 0) {
        await db
          .collection<{ _id: string; values: Record<string, number> }>('mail_settings')
          .updateOne({ _id: 'limits' }, { $setOnInsert: { values: ofAccount } }, { upsert: true });
      }
      await settings.updateOne(
        { _id: current },
        { $setOnInsert: { ...kept, access: 'everyone', limits: own } },
        { upsert: true },
      );
    }
    await settings.updateOne(
      { _id: former, 'paused.reason': { $ne: 'newer_server' } },
      {
        $set: { paused: { reason: 'newer_server', by: 'migration', at: new Date() } },
        $setOnInsert: { access: 'selected' },
      },
      { upsert: true },
    );
  },
};
