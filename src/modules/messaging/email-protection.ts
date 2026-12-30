import type { Reviewed } from './messaging.repository.js';

export type Counts = { emails: number; bounced: number; complained: number };

/**
 * When sending stops by itself. Rates alone say nothing at the volumes a small business sends,
 * and counts alone would stop a large one for nothing, so each rule is a count and a rate over a
 * floor: with few emails, a handful of bad outcomes is enough.
 *
 * The provider wants bounces under 4% and complaints under 0.08% for the whole account, which is
 * shared, so one workspace is stopped well before it could take the others with it.
 */
export const protection = {
  /** Days looked back over. */
  days: 30,
  workspace: {
    complaints: 2,
    bounces: [
      { count: 3, rate: 0.1, floor: 20 },
      { count: 10, rate: 0.04, floor: 20 },
    ],
  },
  platform: {
    complaints: 3,
    /** Fewer complaints are enough at this rate, when they are about different workspaces. */
    spread: { complaints: 2, workspaces: 2, rate: 0.0006 },
    bounces: [{ count: 5, rate: 0.03, floor: 50 }],
  },
} as const;

type BounceRule = { count: number; rate: number; floor: number };

const bouncedTooMuch = ({ emails, bounced }: Counts, rules: readonly BounceRule[]) =>
  rules.some(
    ({ count, rate, floor }) => bounced >= count && bounced / Math.max(floor, emails) >= rate,
  );

/** Why a workspace's emails should stop, or null. */
export const workspaceProblem = (counts: Counts) =>
  counts.complained >= protection.workspace.complaints
    ? 'complaints'
    : bouncedTooMuch(counts, protection.workspace.bounces)
      ? 'bounces'
      : null;

/** Why everyone's emails should stop, or null. */
export const platformProblem = (counts: Counts, workspacesComplained: number) => {
  const { complaints, spread, bounces } = protection.platform;
  const spreading =
    counts.complained >= spread.complaints &&
    workspacesComplained >= spread.workspaces &&
    counts.complained / Math.max(1, counts.emails) >= spread.rate;
  return counts.complained >= complaints || spreading
    ? 'complaints'
    : bouncedTooMuch(counts, bounces)
      ? 'bounces'
      : null;
};

/** The days that count, and what of them was already reviewed. */
export const countsSince = (
  days: readonly ({ day: string } & Partial<Counts>)[],
  from: string,
  reviewed: Reviewed | undefined,
): Counts => {
  const start = reviewed && reviewed.day > from ? reviewed.day : from;
  const total = (key: keyof Counts) =>
    days.reduce((sum, day) => sum + (day.day >= start ? (day[key] ?? 0) : 0), 0) -
    (reviewed && reviewed.day >= start ? reviewed[key] : 0);
  return {
    emails: Math.max(0, total('emails')),
    bounced: Math.max(0, total('bounced')),
    complained: Math.max(0, total('complained')),
  };
};
