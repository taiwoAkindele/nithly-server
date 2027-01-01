import { Injectable } from '@nestjs/common';

/**
 * `busy`: messages were left out because too many came at once. `refused`: many were refused for
 * coming too fast from one address, which can mean that TRUST_PROXY is wrong and all visitors seem
 * to have the same one. `storage_failing`: visits couldn't be stored.
 */
export type AnalyticsTrouble = 'busy' | 'refused' | 'storage_failing';
type Counted = 'received' | 'leftOut' | 'refused' | 'failed';

const minuteMs = 60_000;
const windowMinutes = 15;
/** Fewer than these in the window say nothing yet. */
const fewest = { leftOut: 20, received: 100, failed: 3 };
const refusedShare = 0.05;

/**
 * How taking in visits has gone in this process in the last minutes, for a monitor outside. Counts
 * in memory only: no website, visitor or address. A website at its own daily limit isn't trouble.
 */
@Injectable()
export class AnalyticsHealth {
  private readonly minutes = new Map<number, Record<Counted, number>>();

  count(what: Counted, now = Date.now()) {
    const minute = Math.floor(now / minuteMs);
    let counts = this.minutes.get(minute);
    if (!counts) {
      for (const at of this.minutes.keys()) {
        if (at <= minute - windowMinutes) {
          this.minutes.delete(at);
        }
      }
      counts = { received: 0, leftOut: 0, refused: 0, failed: 0 };
      this.minutes.set(minute, counts);
    }
    counts[what] += 1;
  }

  problems(now = Date.now()): AnalyticsTrouble[] {
    const since = Math.floor(now / minuteMs) - windowMinutes;
    const recent = [...this.minutes].flatMap(([at, counts]) => (at > since ? [counts] : []));
    const total = (what: Counted) => recent.reduce((sum, counts) => sum + counts[what], 0);
    const received = total('received');
    return [
      ...(total('leftOut') >= fewest.leftOut ? (['busy'] as const) : []),
      ...(received >= fewest.received && total('refused') > received * refusedShare
        ? (['refused'] as const)
        : []),
      ...(total('failed') >= fewest.failed ? (['storage_failing'] as const) : []),
    ];
  }
}
