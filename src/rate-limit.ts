import { tokenHash } from './auth.js';
import { type Database, duplicateKey } from './database.js';
import { ApiException } from './http.js';

/** Counts one event in the current window and returns the window's count, or null. */
export const countEvent = async (
  database: Database,
  action: string,
  key: string,
  interval: number,
) => {
  const window = Math.floor(Date.now() / interval);
  const filter = { _id: tokenHash(`${action}:${key}:${window}`) };
  const update = {
    $inc: { count: 1 },
    $setOnInsert: { expiresAt: new Date((window + 2) * interval) },
  };

  let counter;
  try {
    counter = await database.rateLimits.findOneAndUpdate(filter, update, {
      upsert: true,
      returnDocument: 'after',
    });
  } catch (error) {
    if (!duplicateKey(error)) {
      throw error;
    }
    counter = await database.rateLimits.findOneAndUpdate(filter, update, {
      returnDocument: 'after',
    });
  }
  return counter?.count ?? null;
};

export const rateLimit = async (
  database: Database,
  action: string,
  key: string,
  maximum: number,
  interval: number,
) => {
  const count = await countEvent(database, action, key, interval);
  if (count === null || count > maximum) {
    throw new ApiException(
      429,
      'rate_limited',
      'Too many attempts. Wait a few minutes and try again.',
    );
  }
};

export const limitPasswordSignIn = async (
  database: Database,
  ip: string | undefined,
  email: string,
) => {
  await rateLimit(database, 'password-login:ip', ip ?? 'unknown', 40, 5 * 60_000);
  await rateLimit(database, 'password-login:email', email, 10, 5 * 60_000);
};
