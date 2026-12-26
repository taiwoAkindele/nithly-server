/**
 * Calendar days in a time zone, by the platform's Intl data, so the server and the dashboard agree
 * on every zone name and offset. Dates are `YYYY-MM-DD` strings; instants are `Date`s.
 */
const dayMs = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (timeZone: string) => {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
};

/** The wall-clock time in the zone at an instant, read as if it were UTC. */
const wallClock = (instant: number, timeZone: string) => {
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(new Date(instant))
      .map(({ type, value }) => [type, Number(value)]),
  );
  return Date.UTC(
    parts.year ?? 0,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  );
};

const utcDay = (date: string) => {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
};
const asDate = (utc: number) => new Date(utc).toISOString().slice(0, 10);

/** The calendar date in the zone at an instant. */
export const localDate = (instant: Date, timeZone: string) =>
  asDate(wallClock(instant.getTime(), timeZone));

export const addDays = (date: string, days: number) => asDate(utcDay(date) + days * dayMs);

/** Whole days from `from` to `to`; 0 for the same day. */
export const daysBetween = (from: string, to: string) =>
  Math.round((utcDay(to) - utcDay(from)) / dayMs);

/** The first day of the month after the one `date` is in. */
export const nextMonth = (date: string) => {
  const [year = 0, month = 1] = date.split('-').map(Number);
  return asDate(Date.UTC(year, month, 1));
};

/**
 * The instant a calendar day starts in the zone. Where a time change skips midnight, the first
 * instant that falls on that day.
 */
export const startOfDay = (date: string, timeZone: string) => {
  const wall = utcDay(date);
  // The offset at a guess, then at the instant it gives: right on both sides of a change.
  let instant = wall - (wallClock(wall, timeZone) - wall);
  instant = wall - (wallClock(instant, timeZone) - instant);
  // A skipped midnight lands in the day before: step forward to the day itself.
  for (let step = 0; step < 4 && localDate(new Date(instant), timeZone) < date; step += 1) {
    instant += 30 * 60_000;
  }
  return new Date(instant);
};
