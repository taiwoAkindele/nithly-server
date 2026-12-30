import type { CreateIndexesOptions, IndexSpecification } from 'mongodb';
import type { Migration } from '../database/migrations.js';

/**
 * What became of Nithly's own email, by day, and finding emails nobody could confirm and
 * workspaces with a stopped workflow. Creates indexes, and changes no existing record.
 */
export const mailRecordIndexes: Record<
  string,
  readonly (readonly [IndexSpecification, CreateIndexesOptions])[]
> = {
  mail_days: [
    [{ day: 1 }, {}],
    [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  ],
  email_messages: [
    [
      { updatedAt: 1 },
      { name: 'email_unconfirmed', partialFilterExpression: { status: 'unconfirmed' } },
    ],
  ],
  email_workspaces: [
    [
      { sourceHeldAt: 1 },
      {
        name: 'email_source_held',
        partialFilterExpression: { sourceHeldAt: { $exists: true } },
      },
    ],
  ],
};

export const addMailRecordIndexes: Migration = {
  id: '0015-mail-records',
  description: 'Create the indexes of mail records, unconfirmed emails and stopped workflows',
  apply: async ({ db }) => {
    for (const [collection, indexes] of Object.entries(mailRecordIndexes)) {
      for (const [keys, options] of indexes) {
        await db.collection(collection).createIndex(keys, options);
      }
    }
  },
};
