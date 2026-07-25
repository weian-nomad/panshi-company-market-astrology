import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Isolated on-disk DB per test run (mirrors tests/query-ledger.test.ts and
// studio/__tests__/market-ingest-policy.test.ts): market-db.ts's connection
// is a module-level singleton, so MARKET_DB_PATH must be set before the
// first getMarketDb() call anywhere in this process.
const databaseRoot = mkdtempSync(join(tmpdir(), "panshi-market-coverage-"));
process.env.MARKET_DB_PATH = join(databaseRoot, "market.db");

const { getPriceHistoryUnified } = await import("@/lib/market-data");
const { isIngestRangeComplete, markIngestDay, upsertDailyPrices } = await import("@/lib/market-db");

// Local copies of market-data.ts's private date helpers so this test can
// pin the exact same "today" / calendar-date arithmetic the production code
// uses, without exporting internals purely for test access.
function taipeiToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function addDaysIso(isoDate: string, days: number) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function enumerateInclusive(fromIso: string, throughIso: string) {
  const dates: string[] = [];
  let cursor = fromIso;
  while (cursor <= throughIso) {
    dates.push(cursor);
    cursor = addDaysIso(cursor, 1);
  }
  return dates;
}

const TODAY = taipeiToday();
const FROM_DATE = addDaysIso(TODAY, -40);
const MID_GAP_DATE = addDaysIso(FROM_DATE, 20);
const SYMBOL = "TEST_DEEP_HISTORY";

// Pre-seed exactly one cached bar at TODAY. This makes `latestCached ===
// TODAY >= fromDate`, so `gapStart` collapses to TODAY and the live
// gap-fill window (`gapDates`) is empty — the request-time code takes zero
// network round trips. That isolates the assertions below to purely the
// ingest-ledger fail-closed judgment added in lib/market-data.ts /
// lib/market-db.ts, with no need to stub fetch for TWSE/TPEx endpoints.
upsertDailyPrices(SYMBOL, [{ date: TODAY, open: 1, high: 1, low: 1, close: 1, volume: 1 }]);

// These three tests share one symbol and one ingest_log window on purpose —
// they walk the same window through increasing (then a re-punctured) ledger
// coverage, in order, exactly like the AUDIT's "before backfill / after
// backfill" reproduction. Order matters (node:test runs top-level tests in
// one file sequentially): each step's setup builds on the previous step's DB
// state.

test("deep history never ingested: a recent cached day alone must not flip coverage.complete to true", async () => {
  const result = await getPriceHistoryUnified(SYMBOL, "TWSE", 12, { notBefore: FROM_DATE });
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.coverage.missingMonths, ["cache-not-yet-backfilled"]);
});

test("same symbol, same range: once the ingest ledger genuinely covers [fromDate, today], coverage.complete becomes true", async () => {
  for (const date of enumerateInclusive(FROM_DATE, TODAY)) {
    markIngestDay("TWSE", date, "ok", 1);
  }

  const result = await getPriceHistoryUnified(SYMBOL, "TWSE", 12, { notBefore: FROM_DATE });
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(result.coverage.missingMonths, []);
});

test("re-punching a single day in the ledger (status back to error) re-triggers fail-closed on the very same range", async () => {
  markIngestDay("TWSE", MID_GAP_DATE, "error", 0);

  const result = await getPriceHistoryUnified(SYMBOL, "TWSE", 12, { notBefore: FROM_DATE });
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.coverage.missingMonths, ["cache-not-yet-backfilled"]);
});

test("isIngestRangeComplete: direct range checks are market-scoped and fail-closed on gaps, errors and missing rows", () => {
  markIngestDay("TWSE", "2020-01-10", "ok", 1);
  markIngestDay("TWSE", "2020-01-11", "no-trading", 0);

  assert.equal(isIngestRangeComplete("TWSE", "2020-01-10", "2020-01-11"), true);
  // 2020-01-12 was never marked at all.
  assert.equal(isIngestRangeComplete("TWSE", "2020-01-10", "2020-01-12"), false);
  // Degenerate empty range (from > through) is vacuously complete.
  assert.equal(isIngestRangeComplete("TWSE", "2020-01-11", "2020-01-10"), true);

  // `error` never counts as done, and the check is scoped per market — an
  // entry logged for TPEx must not satisfy a TWSE query for the same date.
  markIngestDay("TPEx", "2020-01-10", "error", 0);
  assert.equal(isIngestRangeComplete("TPEx", "2020-01-10", "2020-01-10"), false);
  assert.equal(isIngestRangeComplete("TWSE", "2020-01-10", "2020-01-10"), true);
});
