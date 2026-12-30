import type { Reviewed } from './messaging.repository.js';

export type Counts = { emails: number; bounced: number; complained: number };
type BounceRule = { count: number; rate: number; floor: number };

/**
 * When sending stops by itself, and for whom. Rates alone say nothing at the volumes a small
 * business sends, and counts alone would stop a large one for nothing, so each bounce rule is a
 * count and a rate over a floor. Some mail services never report complaints, so there are always
 * more than are seen, and very few are enough.
 *
 * It starts with what sent the emails, one workflow, and goes further only when that didn't end
 * it: to the workspace, and last to everyone. The provider wants bounces under 4% and complaints
 * under 0.08% for the whole account, which is shared.
 */
export const protection = {
  /** Days looked back over. */
  days: 30,
  source: {
    complaints: 2,
    bounces: [
      { count: 3, rate: 0.1, floor: 20 },
      { count: 10, rate: 0.04, floor: 20 },
    ],
  },
  workspace: {
    complaints: 3,
    /** Workflows stopped: the trouble isn't one workflow. */
    sources: 2,
    bounces: [
      { count: 6, rate: 0.1, floor: 20 },
      { count: 15, rate: 0.04, floor: 20 },
    ],
  },
  platform: {
    /** Counted without what is already stopped: it can't add to it. */
    open: {
      complaints: 3,
      /** Fewer are enough at this rate, when they are about different workspaces. */
      spread: { complaints: 2, workspaces: 2, rate: 0.0006 },
      bounces: [{ count: 5, rate: 0.03, floor: 50 }],
    },
    /** Counted whole, as the provider does. Past this the account itself is in danger. */
    whole: { complaints: 5, bounces: [{ count: 15, rate: 0.04, floor: 100 }] },
  },
} as const;

const bouncedTooMuch = ({ emails, bounced }: Counts, rules: readonly BounceRule[]) =>
  rules.some(
    ({ count, rate, floor }) => bounced >= count && bounced / Math.max(floor, emails) >= rate,
  );
const problemBy = (
  counts: Counts,
  { complaints, bounces }: { complaints: number; bounces: readonly BounceRule[] },
) =>
  counts.complained >= complaints
    ? 'complaints'
    : bouncedTooMuch(counts, bounces)
      ? 'bounces'
      : null;

/** Why one workflow's emails should stop, or null. */
export const sourceProblem = (counts: Counts) => problemBy(counts, protection.source);

/** Why all of a workspace's emails should stop, or null. */
export const workspaceProblem = (counts: Counts, sourcesHeld: number) =>
  problemBy(counts, protection.workspace) ??
  (sourcesHeld >= protection.workspace.sources ? 'several_workflows' : null);

/** Why everyone's emails should stop, or null. `stopped`: what is held already sent of `whole`. */
export const platformProblem = (whole: Counts, stopped: Counts, workspacesComplained: number) => {
  const { open, whole: limit } = protection.platform;
  const left: Counts = {
    emails: Math.max(0, whole.emails - stopped.emails),
    bounced: Math.max(0, whole.bounced - stopped.bounced),
    complained: Math.max(0, whole.complained - stopped.complained),
  };
  const spreading =
    left.complained >= open.spread.complaints &&
    workspacesComplained >= open.spread.workspaces &&
    left.complained / Math.max(1, left.emails) >= open.spread.rate;
  return problemBy(whole, limit) ?? problemBy(left, open) ?? (spreading ? 'complaints' : null);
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
