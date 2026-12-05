/**
 * Market wall-clock time → UTC instant.
 *
 * Taiwan keeps the fixed UTC+8 arithmetic the published charts were built
 * with (`fixedUtcOffsetHours`), so every existing TWSE/TPEx chart stays
 * byte-identical. Taiwan observed daylight saving time in some years before
 * 1980; the tz database would shift those dates by an hour. That historical
 * correction is a known, deliberately deferred change (see
 * docs/handoff-nom-72.md), not something to slip in with the US work.
 *
 * Other markets resolve through the IANA tz database, so New York charts
 * follow daylight saving time.
 */
export type MarketClock = {
  /** IANA zone name, shown to readers. */
  timeZone: string;
  /** When set, the zone's rules are ignored and this fixed offset is used. */
  fixedUtcOffsetHours?: number;
  /** Exchange open in local time; the proxy time for first-trade charts and daily transits. */
  sessionOpen: { hour: number; minute: number };
  /** Local hour used when an anchor only has a date. */
  dateOnlyHour: number;
};

export const TAIPEI_CLOCK: MarketClock = {
  timeZone: "Asia/Taipei",
  fixedUtcOffsetHours: 8,
  sessionOpen: { hour: 9, minute: 0 },
  dateOnlyHour: 12,
};

export const NEW_YORK_CLOCK: MarketClock = {
  timeZone: "America/New_York",
  sessionOpen: { hour: 9, minute: 30 },
  dateOnlyHour: 12,
};

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDateText(dateText: string) {
  const match = DATE_PATTERN.exec(dateText);
  if (!match) throw new Error("日期格式不正確");
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function offsetFormatter(timeZone: string) {
  let formatter = offsetFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    offsetFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Milliseconds the zone's wall clock is ahead of UTC at `instant`. */
function zoneOffsetMs(timeZone: string, instant: number) {
  const parts = offsetFormatter(timeZone).formatToParts(new Date(instant));
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  const wallClock = Date.UTC(
    value("year"),
    value("month") - 1,
    value("day"),
    value("hour"),
    value("minute"),
    value("second"),
  );
  return wallClock - Math.floor(instant / 1000) * 1000;
}

/**
 * The UTC instant at which the market's wall clock reads `dateText hour:minute`.
 * A wall time skipped by a daylight-saving jump resolves to the instant just
 * after the jump; a repeated wall time resolves to its first occurrence.
 */
export function marketMoment(dateText: string, hour: number, minute: number, clock: MarketClock) {
  const { year, month, day } = parseDateText(dateText);

  if (clock.fixedUtcOffsetHours !== undefined) {
    const utc = new Date(Date.UTC(year, month - 1, day, hour - clock.fixedUtcOffsetHours, minute, 0));
    if (
      utc.getUTCFullYear() !== year ||
      utc.getUTCMonth() !== month - 1 ||
      utc.getUTCDate() !== day
    ) {
      throw new Error("日期不存在");
    }
    return utc;
  }

  const civil = new Date(Date.UTC(year, month - 1, day));
  if (
    civil.getUTCFullYear() !== year ||
    civil.getUTCMonth() !== month - 1 ||
    civil.getUTCDate() !== day
  ) {
    throw new Error("日期不存在");
  }
  const wallClock = Date.UTC(year, month - 1, day, hour, minute, 0);
  const firstGuess = wallClock - zoneOffsetMs(clock.timeZone, wallClock);
  const secondOffset = zoneOffsetMs(clock.timeZone, firstGuess);
  return new Date(wallClock - secondOffset);
}

/** The market-local calendar date (YYYY-MM-DD) of an instant. */
export function marketLocalDate(instant: Date, clock: MarketClock) {
  if (clock.fixedUtcOffsetHours !== undefined) {
    return new Date(instant.getTime() + clock.fixedUtcOffsetHours * 3_600_000).toISOString().slice(0, 10);
  }
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: clock.timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/** "09:30" style label of the session open. */
export function sessionOpenLabel(clock: MarketClock) {
  const { hour, minute } = clock.sessionOpen;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
