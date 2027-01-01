import type { Document, Filter } from 'mongodb';
import type { TenantCollection } from '../database/tenant-collection.js';

const batch = 500;

/** New values for some fields, by their dotted names, each given what it is now. */
export type Rewritten = Record<string, { from: string; to: string }>;

/**
 * Goes through documents a batch at a time and gives some of their text fields new values, or only
 * counts those it would change. A document is written only while it still holds what was read, so
 * it can run beside anything else, be stopped anywhere and be run again.
 */
export const rewriteFields = async <T extends Document>(
  collection: TenantCollection<T>,
  filter: Filter<T>,
  fields: readonly string[],
  clean: (value: string) => string,
  apply: boolean,
): Promise<{ read: number; changed: number }> => {
  const counts = { read: 0, changed: 0 };
  let waiting: Document[] = [];
  const flush = async () => {
    const groups = new Map<string, { ids: unknown[]; change: Rewritten }>();
    for (const row of waiting) {
      const change = changesOf(row, fields, clean);
      if (change) {
        const key = JSON.stringify(change);
        const group = groups.get(key) ?? { ids: [], change };
        group.ids.push(row['_id']);
        groups.set(key, group);
      }
    }
    waiting = [];
    for (const { ids, change } of groups.values()) {
      if (!apply) {
        counts.changed += ids.length;
        continue;
      }
      const entries = Object.entries(change);
      const { modifiedCount } = await collection.updateMany(
        {
          _id: { $in: ids },
          ...Object.fromEntries(entries.map(([field, { from }]) => [field, from])),
        } as Filter<T>,
        { $set: Object.fromEntries(entries.map(([field, { to }]) => [field, to])) } as never,
      );
      counts.changed += modifiedCount;
    }
  };
  const projection = Object.fromEntries(fields.map((field) => [field, 1]));
  for await (const row of collection.find(filter, { projection, batchSize: batch })) {
    counts.read += 1;
    waiting.push(row);
    if (waiting.length === batch) {
      await flush();
    }
  }
  await flush();
  return counts;
};

const valueAt = (row: Document, field: string) =>
  field
    .split('.')
    .reduce<unknown>(
      (at, step) => (typeof at === 'object' && at !== null ? Reflect.get(at, step) : undefined),
      row,
    );

const changesOf = (
  row: Document,
  fields: readonly string[],
  clean: (value: string) => string,
): Rewritten | null => {
  const change: Rewritten = {};
  for (const field of fields) {
    const from = valueAt(row, field);
    const to = typeof from === 'string' ? clean(from) : from;
    if (typeof from === 'string' && typeof to === 'string' && from !== to) {
      change[field] = { from, to };
    }
  }
  return Object.keys(change).length > 0 ? change : null;
};
