import {
  type LimitDefinition,
  type MailLimitName,
  mailLimitProblem,
  mailLimits,
  type MailLimitValues,
} from '../../platform/mail/mail-limits.js';
import type { EmailSettings } from './messaging.repository.js';

type Configured = {
  daily: number;
  monthly: number;
  workspaceDaily: number;
  newWorkspaceDaily: number;
  perSecond: number;
};
/** `usual`: what applies until support sets something else. */
type Definition = LimitDefinition<number | ((configured: Configured) => number)>;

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
const ownLimits = {
  /** The most all businesses together may use of what the account leaves them. */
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
} as const satisfies Record<string, Definition>;

/** Every limit support can change: this email's own, and how the provider account is shared. */
export const emailLimits = { ...mailLimits, ...ownLimits } as const;

export type LimitName = keyof typeof ownLimits;
export type LimitValues = Record<LimitName, number>;
type AnyLimit = LimitName | MailLimitName;
/** Null: whatever is usual. */
export type LimitChanges = Partial<Record<AnyLimit, number | null>>;

const limitNames = Object.keys(ownLimits) as LimitName[];
export const isLimitName = (name: string): name is AnyLimit => Object.hasOwn(emailLimits, name);
const isMailLimit = (name: AnyLimit): name is MailLimitName => Object.hasOwn(mailLimits, name);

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
      const { usual }: Definition = ownLimits[name];
      return [
        name,
        chosen(settings, name) ?? (typeof usual === 'function' ? usual(configured) : usual),
      ];
    }),
  ) as LimitValues;

/** Why these can't apply together, as a fixed sentence for whoever set them. */
export const limitProblem = (
  changes: LimitChanges,
  after: LimitValues,
  mailAfter: MailLimitValues,
) => {
  for (const [name, value] of Object.entries(changes) as [AnyLimit, number | null][]) {
    const { min, max } = emailLimits[name];
    if (value !== null && (!Number.isSafeInteger(value) || value < min || value > max)) {
      return `Set ${name} to a whole number from ${min} to ${max}, or to default.`;
    }
  }
  if (after['finish-hours'] <= after['start-hours']) {
    return 'An email needs time after it begins: set finish-hours above start-hours.';
  }
  return mailLimitProblem(mailAfter);
};

/** The same for how the account is shared, which is kept with Nithly's own email. */
export const withMailLimits = (
  chosen: Partial<MailLimitValues>,
  changes: LimitChanges,
): Partial<MailLimitValues> => {
  const next = { ...chosen };
  for (const [name, value] of Object.entries(changes) as [AnyLimit, number | null][]) {
    if (!isMailLimit(name)) {
      continue;
    }
    if (value === null) {
      delete next[name];
    } else {
      next[name] = value;
    }
  }
  return next;
};

export const withLimits = (settings: EmailSettings, changes: LimitChanges): EmailSettings => {
  const next: EmailSettings = { ...settings, limits: { ...settings.limits } };
  for (const [name, value] of Object.entries(changes) as [AnyLimit, number | null][]) {
    if (isMailLimit(name)) {
      continue;
    }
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
