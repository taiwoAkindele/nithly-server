export const minuteMs = 60_000;
export const hourMs = 60 * minuteMs;
export const dayMs = 24 * hourMs;

/** The owner of the counts of all workspaces together. No workspace has this identifier. */
export const platformOwner = 'platform';
/** The owner of the counts of one workflow's emails. */
export const sourceOwner = (sourceId: string) => `source:${sourceId}`;

/** A UTC day, which is how providers count. */
export const dayOf = (at: Date) => at.toISOString().slice(0, 10);
export const nextDay = (at: Date) => new Date((Math.floor(at.getTime() / dayMs) + 1) * dayMs);
export const nextMonth = (at: Date) =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
