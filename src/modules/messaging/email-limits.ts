import type { EmailSettings } from './messaging.repository.js';

type Configured = {
  daily: number;
  monthly: number;
  workspaceDaily: number;
  newWorkspaceDaily: number;
  perSecond: number;
};
type Definition = {
  min: number;
  max: number;
  /** What applies until support sets something else. */
  usual: number | ((configured: Configured) => number);
};

const count = (usual: Definition['usual'], max = 10_000_000, min = 1): Definition => ({
  min,
  max,
  usual,
});

/**
 * Every limit on email from businesses. Support changes any of them while the server runs, within
 * these bounds; each change is recorded. None of them is a plan or a price: they are here to stay
 * inside what the provider allows and to stop abuse.
 */
export const emailLimits = {
  /**
   * What the provider allows the whole account in a UTC day and month, and how much of it is kept
   * for sign-in email. No reserve means this email has a provider account of its own. The usual
   * values are Resend's free plan.
   */
  'provider-daily': count(100),
  'provider-monthly': count(3_000, 100_000_000),
  'reserve-daily': count(40, 10_000_000, 0),
  'reserve-monthly': count(1_200, 100_000_000, 0),

  /** The most all businesses together may use of the rest. */
  daily: count(({ daily }) => daily),
  monthly: count(({ monthly }) => monthly, 100_000_000),
  /** Handed to the provider in a second, by every server together. */
  'per-second': count(({ perSecond }) => perSecond, 1_000),

  /** One workspace in a day; a lower one while it is new, or has just been let back in. */
  'workspace-daily': count(({ workspaceDaily }) => workspaceDaily, 1_000_000),
  'new-workspace-daily': count(({ newWorkspaceDaily }) => newWorkspaceDaily, 1_000_000),
  'new-workspace-days': count(7, 90, 0),

  /** One address in 24 hours: from one form, one workspace, and all of them. */
  'recipient-form': count(1, 100),
  'recipient-workspace': count(2, 100),
  'recipient-everywhere': count(3, 100),
  /** Responses to one form, or sent with one key, that are answered at once. The rest wait. */
  'burst-count': count(30, 100_000),
  'burst-minutes': count(10, 1_440),

  /** Tests one person may send in an hour, and a workspace in a day. */
  'test-person-hourly': count(5, 1_000),
  'test-workspace-daily': count(20, 10_000),

  /** How long after a response its email may still begin. */
  'start-hours': count(12, 22),
  /**
   * How long after it an unanswered attempt may still be repeated. Never more than 23 hours: the
   * provider drops a repeat for only 24 after the first attempt, which is never before the
   * response. So whatever this database remembers, or forgot when it was restored, a repeat never
   * becomes a second email.
   */
  'finish-hours': count(23, 23, 2),
  /** With no server looking after this email for longer, someone checks that nothing was restored. */
  'unattended-minutes': count(60, 10_080, 10),
} as const satisfies Record<string, Definition>;

export type LimitName = keyof typeof emailLimits;
export type LimitValues = Record<LimitName, number>;
/** Null: whatever is usual. */
export type LimitChanges = Partial<Record<LimitName, number | null>>;

export const limitNames = Object.keys(emailLimits) as LimitName[];
export const isLimitName = (name: string): name is LimitName => Object.hasOwn(emailLimits, name);

/** Where earlier servers read the three they knew, so a rollback keeps those. */
const formerFields = {
  daily: 'dailyLimit',
  monthly: 'monthlyLimit',
  'workspace-daily': 'workspaceDailyLimit',
} as const satisfies Partial<Record<LimitName, keyof EmailSettings>>;
const formerField = (name: LimitName) =>
  name in formerFields ? formerFields[name as keyof typeof formerFields] : null;

const chosen = (settings: EmailSettings, name: LimitName) => {
  const field = formerField(name);
  return field ? settings[field] : settings.limits?.[name];
};

/** What applies now: what support chose, or what is usual. */
export const limitsOf = (settings: EmailSettings, configured: Configured): LimitValues =>
  Object.fromEntries(
    limitNames.map((name) => {
      const { usual }: Definition = emailLimits[name];
      return [
        name,
        chosen(settings, name) ?? (typeof usual === 'function' ? usual(configured) : usual),
      ];
    }),
  ) as LimitValues;

/** Why these can't apply together, as a fixed sentence for whoever set them. */
export const limitProblem = (changes: LimitChanges, after: LimitValues) => {
  for (const [name, value] of Object.entries(changes) as [LimitName, number | null][]) {
    const { min, max } = emailLimits[name];
    if (value !== null && (!Number.isSafeInteger(value) || value < min || value > max)) {
      return `Set ${name} to a whole number from ${min} to ${max}, or to default.`;
    }
  }
  if (after['finish-hours'] <= after['start-hours']) {
    return 'An email needs time after it begins: set finish-hours above start-hours.';
  }
  if (
    after['reserve-daily'] >= after['provider-daily'] ||
    after['reserve-monthly'] >= after['provider-monthly']
  ) {
    return 'The reserve must be less than what the provider allows.';
  }
  return null;
};

export const withLimits = (settings: EmailSettings, changes: LimitChanges): EmailSettings => {
  const next: EmailSettings = { ...settings, limits: { ...settings.limits } };
  for (const [name, value] of Object.entries(changes) as [LimitName, number | null][]) {
    const field = formerField(name);
    if (field) {
      if (value === null) {
        delete next[field];
      } else {
        next[field] = value;
      }
    } else if (value === null) {
      delete next.limits?.[name];
    } else {
      next.limits = { ...next.limits, [name]: value };
    }
  }
  return next;
};
