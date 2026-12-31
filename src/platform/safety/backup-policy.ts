import { z } from 'zod';

/**
 * Compares what the database host says about its backups with the oldest one the ledger allows
 * for. It reads what the operator exported and nothing else: it never contacts the host, and
 * never deletes or changes a backup.
 */

const dayMs = 86_400_000;
/** Longest first: a policy "3 months" is counted as the longest three months can be. */
const daysIn = { days: 1, weeks: 7, months: 31, years: 366 } as const;

const list = <T extends z.ZodType>(item: T) => z.array(item).nullish();
const schedule = z.object({
  policies: z
    .array(
      z.object({
        policyItems: list(
          z.object({
            frequencyType: z.string(),
            retentionUnit: z.enum(['days', 'weeks', 'months', 'years']),
            retentionValue: z.number().nonnegative(),
          }),
        ),
      }),
    )
    .min(1),
  /** How far back point-in-time recovery reaches. Missing while it is off. */
  restoreWindowDays: z.number().nonnegative().nullish(),
  autoExportEnabled: z.boolean().nullish(),
  extraRetentionSettings: list(z.object({ frequencyType: z.string(), retentionDays: z.number() })),
  copySettings: list(z.object({ regionName: z.string().nullish() })),
});
const page = <T extends z.ZodType>(item: T) =>
  z.object({ results: z.array(item), totalCount: z.number().optional() });
const snapshots = page(
  z.object({
    id: z.string(),
    createdAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }).nullish(),
    snapshotType: z.string().nullish(),
  }),
);
const exportJobs = page(
  z.object({
    id: z.string(),
    createdAt: z.iso.datetime({ offset: true }).nullish(),
    state: z.string().nullish(),
  }),
);

/** The files an operator exports, parsed as JSON. Each may be missing. */
export type BackupReport = Partial<Record<'schedule' | 'snapshots' | 'exports', unknown>>;
export type BackupFinding = { what: string; days?: number; ids?: string[] };
export type BackupCheck = {
  /** Everything was read, and nothing outlives what the ledger covers. */
  safe: boolean;
  /** Kept for longer than is allowed: putting one back would undo deletions nobody remembers. */
  tooLong: BackupFinding[];
  /** Nobody can say from these files. Not a problem found, and not a clean result either. */
  unknown: string[];
  /** For the operator to know. */
  notes: string[];
};

export const checkBackups = (
  report: BackupReport,
  { maxAgeDays, now = new Date() }: { maxAgeDays: number; now?: Date },
): BackupCheck => {
  const tooLong: BackupFinding[] = [];
  const unknown: string[] = [];
  const notes: string[] = [];
  const read = <T extends z.ZodType>(name: keyof BackupReport, shape: T): z.output<T> | null => {
    const parsed = shape.safeParse(report[name]);
    if (!parsed.success) {
      unknown.push(report[name] === undefined ? `${name}: not given` : `${name}: not understood`);
      return null;
    }
    return parsed.data;
  };

  const plan = read('schedule', schedule);
  if (plan) {
    const kept = [
      ...plan.policies.flatMap(({ policyItems }) =>
        (policyItems ?? []).map((item) => ({
          what: `policy: ${item.frequencyType}`,
          days: item.retentionValue * daysIn[item.retentionUnit],
        })),
      ),
      ...(plan.extraRetentionSettings ?? []).map((item) => ({
        what: `extra retention: ${item.frequencyType}`,
        days: item.retentionDays,
      })),
      { what: 'point-in-time recovery', days: plan.restoreWindowDays ?? 0 },
    ];
    tooLong.push(...kept.filter(({ days }) => days > maxAgeDays));
    if (plan.autoExportEnabled) {
      tooLong.push({ what: 'automatic export: exported copies never expire by themselves' });
    }
    if ((plan.copySettings ?? []).length > 0) {
      notes.push('Snapshots are copied to other regions. The copies are listed with the others.');
    }
  }

  const taken = read('snapshots', snapshots);
  if (taken) {
    if (taken.totalCount !== undefined && taken.totalCount > taken.results.length) {
      unknown.push('snapshots: only a part of them is in the file');
    }
    const old = taken.results.flatMap(({ id, createdAt, expiresAt, snapshotType }) => {
      const created = Date.parse(createdAt);
      const until = expiresAt ? Date.parse(expiresAt) : Number.POSITIVE_INFINITY;
      return until - created > maxAgeDays * dayMs || now.getTime() - created > maxAgeDays * dayMs
        ? [{ id, manual: snapshotType === 'onDemand' }]
        : [];
    });
    for (const [what, manual] of [
      ['snapshots taken by hand', true],
      ['snapshots taken by the schedule', false],
    ] as const) {
      const ids = old.filter((item) => item.manual === manual).map(({ id }) => id);
      if (ids.length > 0) {
        tooLong.push({ what, ids });
      }
    }
  }

  const jobs = read('exports', exportJobs);
  if (jobs) {
    if (jobs.totalCount !== undefined && jobs.totalCount > jobs.results.length) {
      unknown.push('exports: only a part of them is in the file');
    }
    const ids = jobs.results
      .filter(({ state, createdAt }) => {
        const failed = ['cancelled', 'failed'].includes((state ?? '').toLowerCase());
        const age = createdAt ? now.getTime() - Date.parse(createdAt) : Number.POSITIVE_INFINITY;
        return !failed && age > maxAgeDays * dayMs;
      })
      .map(({ id }) => id);
    if (ids.length > 0) {
      tooLong.push({ what: 'exports old enough that their files must be gone', ids });
    }
    if (jobs.results.length > 0) {
      notes.push(
        'Exported files stay in their storage bucket until its own rule removes them. Check that rule.',
      );
    }
  }
  notes.push(
    'Copies made in any other way (mongodump, a clone of the cluster, a laptop) aren’t in these files.',
  );
  return { safe: tooLong.length === 0 && unknown.length === 0, tooLong, unknown, notes };
};
