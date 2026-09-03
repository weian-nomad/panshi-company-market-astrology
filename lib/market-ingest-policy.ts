import type { IngestStatus, Market } from "@/lib/market-db";

const MARKET_TIME_ZONE = "Asia/Taipei";

/**
 * Gap repair looks behind the high-water mark for isolated missing/error
 * ledger rows, while the cursor itself can continue from an older date in
 * bounded batches. This keeps routine runs cheap without making a long
 * outage silently permanent.
 */
export const INGEST_GAP_REPAIR_DAYS = 400;
export const INGEST_BOOTSTRAP_DAYS = 7;
export const MAX_INCREMENTAL_DATES_PER_RUN = 45;

type IngestCoverage = {
  firstLoggedDate: string | null;
  latestCompletedDate: string | null;
};

type IncrementalPlanOptions = IngestCoverage & {
  todayIso: string;
  statuses: ReadonlyMap<string, IngestStatus>;
  gapRepairDays?: number;
  bootstrapDays?: number;
  maxDates?: number;
};

type RetryOptions<T> = {
  attempts?: number;
  delayMs?: number;
  onRetry?: (attempt: number, reason: unknown) => void;
  shouldRetryResult?: (result: T) => boolean;
  sleep?: (ms: number) => Promise<void>;
};

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** ISO calendar date in the market's timezone, independent of host timezone. */
export function currentMarketDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: MARKET_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get("year")}-${values.get("month")}-${values.get("day")}`;
}

/**
 * An empty historical response can be finalized as a market closure. An empty
 * response for today (or an impossible future date) remains retryable because
 * the daily dataset may simply not have been published yet.
 */
export function emptyIngestStatus(date: string, todayIso: string): IngestStatus {
  return date < todayIso ? "no-trading" : "error";
}

function assertIsoDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`Invalid ISO market date: ${value}`);
  const date = new Date(`${value}T00:00:00Z`);
  if (date.toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid ISO market date: ${value}`);
  }
  return date;
}

export function shiftIsoDate(value: string, days: number) {
  const date = assertIsoDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function enumerateIsoDates(startIso: string, endIso: string) {
  const start = assertIsoDate(startIso);
  const end = assertIsoDate(endIso);
  if (start > end) return [];
  const dates: string[] = [];
  for (const cursor = start; cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    dates.push(cursor.toISOString().slice(0, 10));
  }
  return dates;
}

/**
 * The cursor starts immediately after the latest completed ledger row. A
 * separate bounded repair window looks for holes behind that high-water mark.
 * With no ledger yet, the daily updater deliberately bootstraps only a short
 * window; the seven-year history remains the backfill command's job.
 */
export function incrementalScanStart(
  todayIso: string,
  coverage: IngestCoverage,
  options: { gapRepairDays?: number; bootstrapDays?: number } = {},
) {
  assertIsoDate(todayIso);
  const gapRepairDays = Math.max(1, Math.floor(options.gapRepairDays ?? INGEST_GAP_REPAIR_DAYS));
  const bootstrapDays = Math.max(1, Math.floor(options.bootstrapDays ?? INGEST_BOOTSTRAP_DAYS));
  const bootstrapStart = shiftIsoDate(todayIso, -(bootstrapDays - 1));

  if (!coverage.firstLoggedDate && !coverage.latestCompletedDate) return bootstrapStart;

  const repairFloor = shiftIsoDate(todayIso, -(gapRepairDays - 1));
  const repairStart = coverage.firstLoggedDate
    ? [coverage.firstLoggedDate, repairFloor].sort().at(-1)!
    : bootstrapStart;
  const cursorStart = coverage.latestCompletedDate
    ? shiftIsoDate(coverage.latestCompletedDate, 1)
    : bootstrapStart;

  // The cursor may be older than the repair window after a long outage. It is
  // intentionally retained; maxDates bounds the number of network requests.
  return [repairStart, cursorStart, todayIso].sort()[0];
}

function isCompletedStatus(status: IngestStatus | undefined, date: string, todayIso: string) {
  if (status === undefined || status === "error") return false;
  // A same-day empty result may only mean the official file is not published
  // yet, so it remains retryable until the date becomes historical.
  if (status === "no-trading" && date === todayIso) return false;
  return true;
}

/** Build the next bounded batch of missing/error calendar dates. */
export function planIncrementalMarketDates(options: IncrementalPlanOptions) {
  const scanStart = incrementalScanStart(options.todayIso, options, options);
  const maxDates = Math.max(1, Math.floor(options.maxDates ?? MAX_INCREMENTAL_DATES_PER_RUN));
  const pending = enumerateIsoDates(scanStart, options.todayIso)
    .filter((date) => !isCompletedStatus(options.statuses.get(date), date, options.todayIso));
  const batch = pending.slice(0, maxDates);

  // Reserve the final slot for today's official file when a large repair
  // backlog would otherwise keep it outside the bounded batch. Older gaps
  // continue advancing in the remaining slots on every timer run.
  if (pending.includes(options.todayIso) && !batch.includes(options.todayIso)) {
    batch[batch.length - 1] = options.todayIso;
  }
  return batch;
}

/* ------------------------------------------------------------------ *
 * Dual world/platform timestamps (fact-manifest/v1 knowability inputs)
 * ------------------------------------------------------------------ */

/**
 * One declared revision of a market's regular-session calendar. `closeTimeTaipei`
 * is the Asia/Taipei wall clock at which the session settles — the instant a
 * day's OHLCV becomes a fact in the market world, i.e. its `worldPublishedAt`.
 *
 * This table is DECLARED, never inferred. A date that no declared revision
 * covers has no derivable close point, so it is left unresolved rather than
 * given a plausible-looking guess: `fact-manifest/v1` decides historical
 * knowability solely on `world_published_at <= evidenceCutoffAt`, and a
 * fabricated world time would silently release evidence early.
 */
export type MarketSessionCalendarRevision = {
  readonly revisionId: string;
  /** Inclusive ISO date from which this revision applies. */
  readonly effectiveFrom: string;
  /** Asia/Taipei wall clock, `HH:MM`. */
  readonly closeTimeTaipei: string;
};

export const MARKET_SESSION_CALENDAR: Readonly<
  Record<Market, readonly MarketSessionCalendarRevision[]>
> = {
  TWSE: [
    { revisionId: "twse.regular-session.2001-01-01", effectiveFrom: "2001-01-01", closeTimeTaipei: "13:30" },
  ],
  TPEx: [
    { revisionId: "tpex.regular-session.2001-01-01", effectiveFrom: "2001-01-01", closeTimeTaipei: "13:30" },
  ],
};

export type MarketSessionClose = {
  /** RFC 3339 UTC instant, second precision. */
  readonly instant: string;
  readonly calendarRevisionId: string;
};

/** Reasons an ingest_log day is refused for a sealed manifest. Stable strings —
 * a consumer may branch on them, so they are part of the read API. */
export type IngestPublishabilityBlock =
  | "legacy-row-without-timestamps"
  | "missing-world-published-at"
  | "missing-platform-received-at"
  | "unparsable-timestamp"
  | "received-before-world-published"
  | "no-rows"
  | `status-not-ok:${IngestStatus}`;

export type IngestPublishability = {
  readonly publishable: boolean;
  readonly blockedReason: IngestPublishabilityBlock | null;
};

function taipeiWallClock(instantMs: number): string | null {
  if (!Number.isFinite(instantMs)) return null;
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: MARKET_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(instantMs));
  const values = new Map(parts.map((part) => [part.type, part.value]));
  const year = values.get("year");
  const month = values.get("month");
  const day = values.get("day");
  const hour = values.get("hour");
  const minute = values.get("minute");
  if (!year || !month || !day || !hour || !minute) return null;
  // Some ICU builds render midnight as hour "24" under hour12:false.
  const normalizedHour = hour === "24" ? "00" : hour;
  return `${year}-${month}-${day}T${normalizedHour}:${minute}`;
}

/**
 * Convert an Asia/Taipei wall clock to a UTC instant WITHOUT hardcoding a UTC
 * offset: converge on the instant, then verify it formats back to exactly the
 * requested wall clock. A wall clock that does not round-trip (a zone rule this
 * runtime disagrees about, an impossible local time) yields null — fail closed.
 */
function taipeiWallClockToInstantMs(isoDate: string, hourMinute: string): number | null {
  const naive = Date.parse(`${isoDate}T${hourMinute}:00Z`);
  if (!Number.isFinite(naive)) return null;
  const target = `${isoDate}T${hourMinute}`;
  let guess = naive;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const wall = taipeiWallClock(guess);
    if (wall === null) return null;
    if (wall === target) return guess;
    const wallAsUtc = Date.parse(`${wall}:00Z`);
    if (!Number.isFinite(wallAsUtc)) return null;
    guess += naive - wallAsUtc;
  }
  return taipeiWallClock(guess) === target ? guess : null;
}

function toUtcSecondIso(instantMs: number) {
  return new Date(instantMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function isWeekendIsoDate(isoDate: string) {
  const day = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * The declared regular-session close for one market date, or null when no
 * declared calendar revision covers it (unknown market, pre-revision date,
 * weekend, malformed date, or a wall clock that fails the round-trip check).
 *
 * Null is the fail-closed answer: the caller must mark the day NOT publishable
 * rather than substitute an assumed close time.
 */
export function resolveMarketSessionClose(market: Market, isoDate: string): MarketSessionClose | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== isoDate) return null;
  if (isWeekendIsoDate(isoDate)) return null;

  const revisions = MARKET_SESSION_CALENDAR[market];
  if (!revisions || revisions.length === 0) return null;
  const applicable = revisions
    .filter((revision) => revision.effectiveFrom <= isoDate)
    .sort((left, right) => (left.effectiveFrom < right.effectiveFrom ? -1 : 1))
    .at(-1);
  if (!applicable) return null;
  if (!/^\d{2}:\d{2}$/.test(applicable.closeTimeTaipei)) return null;

  const instantMs = taipeiWallClockToInstantMs(isoDate, applicable.closeTimeTaipei);
  if (instantMs === null) return null;
  return { instant: toUtcSecondIso(instantMs), calendarRevisionId: applicable.revisionId };
}

function parseInstant(value: string | null | undefined): number | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Fail-closed judgment on whether one ingest_log day may enter a sealed fact
 * manifest. Every uncertainty resolves to NOT publishable; nothing here infers
 * or repairs a missing timestamp.
 *
 * `received-before-world-published` is a real corruption signal, not pedantry:
 * rows captured before the session settled are an intraday snapshot, so the
 * day's OHLCV is not yet the final fact the manifest would be sealing.
 */
export function evaluateIngestPublishability(row: {
  status: IngestStatus;
  rowCount: number;
  worldPublishedAt: string | null;
  platformReceivedAt: string | null;
}): IngestPublishability {
  const blocked = (blockedReason: IngestPublishabilityBlock): IngestPublishability => ({
    publishable: false,
    blockedReason,
  });

  const hasWorld = typeof row.worldPublishedAt === "string" && row.worldPublishedAt.length > 0;
  const hasPlatform = typeof row.platformReceivedAt === "string" && row.platformReceivedAt.length > 0;
  // Rows written before the dual-timestamp migration carry neither column and
  // must never be grandfathered in on their old single ingested_at alone.
  if (!hasWorld && !hasPlatform) return blocked("legacy-row-without-timestamps");
  if (row.status !== "ok") return blocked(`status-not-ok:${row.status}`);
  if (!Number.isInteger(row.rowCount) || row.rowCount <= 0) return blocked("no-rows");
  if (!hasWorld) return blocked("missing-world-published-at");
  if (!hasPlatform) return blocked("missing-platform-received-at");

  const worldMs = parseInstant(row.worldPublishedAt);
  const platformMs = parseInstant(row.platformReceivedAt);
  if (worldMs === null || platformMs === null) return blocked("unparsable-timestamp");
  if (platformMs < worldMs) return blocked("received-before-world-published");

  return { publishable: true, blockedReason: null };
}

/**
 * A second, registry-relative floor catches a syntactically valid but
 * implausibly truncated whole-market response before it can advance the
 * ingest ledger.
 */
export function assertRegistryQuoteCoverage(
  market: "TWSE" | "TPEx",
  quoteCount: number,
  companyCount: number,
  minimumRatio = 0.7,
) {
  if (!Number.isInteger(quoteCount) || quoteCount < 0) {
    throw new Error(`${market} daily quote count is invalid`);
  }
  if (!Number.isInteger(companyCount) || companyCount <= 0) {
    throw new Error(`${market} company registry is empty or invalid`);
  }
  const minimum = Math.ceil(companyCount * minimumRatio);
  if (quoteCount < minimum) {
    throw new Error(
      `${market} daily quotes are incomplete: ${quoteCount} rows; expected at least ${minimum}`,
    );
  }
}

/** Retry thrown errors and, optionally, suspicious successful results. */
export async function withLimitedRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions<T> = {},
): Promise<T> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 3));
  const delayMs = Math.max(0, options.delayMs ?? 300);
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await operation();
      if (attempt === attempts || !options.shouldRetryResult?.(result)) return result;
      options.onRetry?.(attempt, "retryable-result");
    } catch (error) {
      lastError = error;
      if (attempt === attempts) throw error;
      options.onRetry?.(attempt, error);
    }
    await sleep(delayMs * attempt);
  }

  throw lastError ?? new Error("Retry attempts exhausted");
}
