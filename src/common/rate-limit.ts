import { duplicateKey } from '../database/database.js';
import { tokenHash } from '../platform/crypto/tokens.js';
import { ApiException } from './http.js';
import type { RateLimitsRepository } from './rate-limits.repository.js';

const windowKey = (action: string, key: string, window: number) => ({
  _id: tokenHash(`${action}:${key}:${window}`),
});

export const currentCount = async (
  limits: RateLimitsRepository,
  action: string,
  key: string,
  interval: number,
) => {
  const window = Math.floor(Date.now() / interval);
  const counter = await limits.rateLimits.findOne(windowKey(action, key, window));
  return counter?.count ?? 0;
};

/** Counts one event in the current window and returns the window's count, or null. */
export const countEvent = async (
  limits: RateLimitsRepository,
  action: string,
  key: string,
  interval: number,
) => {
  const window = Math.floor(Date.now() / interval);
  const filter = windowKey(action, key, window);
  const update = {
    $inc: { count: 1 },
    $setOnInsert: { expiresAt: new Date((window + 2) * interval) },
  };

  let counter;
  try {
    counter = await limits.rateLimits.findOneAndUpdate(filter, update, {
      upsert: true,
      returnDocument: 'after',
    });
  } catch (error) {
    if (!duplicateKey(error)) {
      throw error;
    }
    counter = await limits.rateLimits.findOneAndUpdate(filter, update, {
      returnDocument: 'after',
    });
  }
  return counter?.count ?? null;
};

export const rateLimit = async (
  limits: RateLimitsRepository,
  action: string,
  key: string,
  maximum: number,
  interval: number,
) => {
  const count = await countEvent(limits, action, key, interval);
  if (count === null || count > maximum) {
    throw new ApiException(
      429,
      'rate_limited',
      'Too many attempts. Wait a few minutes and try again.',
    );
  }
};

export const limitPasswordSignIn = async (
  limits: RateLimitsRepository,
  ip: string | undefined,
  email: string,
) => {
  await rateLimit(limits, 'password-login:ip', ip ?? 'unknown', 40, 5 * 60_000);
  await rateLimit(limits, 'password-login:email', email, 10, 5 * 60_000);
};
