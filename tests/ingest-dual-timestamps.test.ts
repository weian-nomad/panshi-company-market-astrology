import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

// Isolated on-disk DB per test run (mirrors tests/market-data-coverage.test.ts):
// market-db.ts's connection is a module-level singleton, so MARKET_DB_PATH must
// be set before the first getMarketDb() call anywhere in this process.
const databaseRoot = mkdtempSync(join(tmpdir(), "panshi-ingest-timestamps-"));
process.env.MARKET_DB_PATH = join(databaseRoot, "market.db");

const {
  ensureIngestLogTimestampColumns,
  getIngestDayRecord,
  getIngestDayRecords,
  getMarketDb,
  getPublishableIngestDates,
  markIngestDay,
} = await import("@/lib/market-db");
const { resolveMarketSessionClose } = await import("@/lib/market-ingest-policy");

// One synthetic week: Mon 2026-08-24 .. Sun 2026-08-30.
const WEEK = [
  "2026-08-24",
  "2026-08-25",
  "2026-08-26",
  "2026-08-27",
  "2026-08-28",
  "2026-08-29",
  "2026-08-30",
] as const;
const WEEKDAYS = WEEK.slice(0, 5);
const WEEKEND = WEEK.slice(5);

/**
 * The actual regular-session close for a TW market date, derived INDEPENDENTLY
 * of the production code path: a literal Asia/Taipei (+08:00, no DST) offset,
 * versus market-ingest-policy.ts's converge-then-round-trip Intl derivation. An
 * agreement between the two is real evidence, not a tautology.
 */
function actualCloseInstant(isoDate: string) {
  return new Date(`${isoDate}T13:30:00+08:00`).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function columnNames(table: string) {
  const rows = getMarketDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => String(row.name)));
}

test("ingest_log carries both world_published_at and platform_received_at", () => {
  const columns = columnNames("ingest_log");
  assert.ok(columns.has("world_published_at"), "world_published_at column missing");
  assert.ok(columns.has("platform_received_at"), "platform_received_at column missing");
  // The pre-existing single timestamp stays for older readers.
  assert.ok(columns.has("ingested_at"), "ingested_at column was dropped");
});

test("backfilling one synthetic week records both times on every trading day", () => {
  for (const date of WEEKDAYS) markIngestDay("TWSE", date, "ok", 1000);
  for (const date of WEEKEND) markIngestDay("TWSE", date, "no-trading", 0);

  const records = getIngestDayRecords("TWSE", WEEK[0], WEEK[WEEK.length - 1]);
  assert.equal(records.length, WEEK.length);

  for (const record of records.filter((row) => row.status === "ok")) {
    assert.ok(record.worldPublishedAt, `${record.date} has no world_published_at`);
    assert.ok(record.platformReceivedAt, `${record.date} has no platform_received_at`);
  }
});

test("spot check: no world_published_at is earlier than the day's actual close", () => {
  for (const date of WEEKDAYS) {
    const record = getIngestDayRecord("TWSE", date);
    assert.ok(record, `${date} not logged`);
    const close = actualCloseInstant(date);
    assert.equal(record.worldPublishedAt, close, `${date} world time is not the session close`);
    assert.ok(
      Date.parse(record.worldPublishedAt!) >= Date.parse(close),
      `${date} world_published_at ${record.worldPublishedAt} precedes the actual close ${close}`,
    );
    // Receipt never precedes the world event for a genuine historical capture.
    assert.ok(Date.parse(record.platformReceivedAt!) >= Date.parse(close), `${date} received before close`);
    assert.equal(record.publishable, true);
    assert.equal(record.blockedReason, null);
  }
});

test("only the five trading days of that week are publishable", () => {
  assert.deepEqual(getPublishableIngestDates("TWSE", WEEK[0], WEEK[WEEK.length - 1]), [...WEEKDAYS]);
});

test("non-trading and error days carry no world time and are refused", () => {
  for (const date of WEEKEND) {
    const record = getIngestDayRecord("TWSE", date);
    assert.ok(record);
    assert.equal(record.worldPublishedAt, null);
    assert.equal(record.publishable, false);
    assert.equal(record.blockedReason, "status-not-ok:no-trading");
  }

  markIngestDay("TPEx", "2026-08-26", "error", 0);
  const failed = getIngestDayRecord("TPEx", "2026-08-26");
  assert.ok(failed);
  assert.equal(failed.worldPublishedAt, null);
  assert.equal(failed.publishable, false);
  assert.equal(failed.blockedReason, "status-not-ok:error");
});

test("an ok day with no derivable session close is marked not publishable, not guessed", () => {
  // A weekend has no declared regular session, so the calendar yields nothing.
  assert.equal(resolveMarketSessionClose("TPEx", "2026-08-29"), null);
  markIngestDay("TPEx", "2026-08-29", "ok", 900);
  const record = getIngestDayRecord("TPEx", "2026-08-29");
  assert.ok(record);
  assert.equal(record.worldPublishedAt, null);
  assert.equal(record.publishable, false);
  assert.equal(record.blockedReason, "missing-world-published-at");
  assert.ok(!getPublishableIngestDates("TPEx", "2026-08-29", "2026-08-29").includes("2026-08-29"));
});

test("a date before any declared calendar revision has no world time", () => {
  assert.equal(resolveMarketSessionClose("TWSE", "1999-06-15"), null);
  assert.equal(resolveMarketSessionClose("TWSE", "not-a-date"), null);
  assert.equal(resolveMarketSessionClose("TWSE", "2026-02-30"), null);
  const covered = resolveMarketSessionClose("TWSE", "2026-08-24");
  assert.ok(covered);
  assert.equal(covered.instant, actualCloseInstant("2026-08-24"));
  assert.equal(covered.calendarRevisionId, "twse.regular-session.2001-01-01");
});

test("rows captured before the session settled are refused", () => {
  const date = "2026-08-25";
  markIngestDay("TPEx", date, "ok", 900, { platformReceivedAt: "2026-08-25T04:00:00Z" });
  const record = getIngestDayRecord("TPEx", date);
  assert.ok(record);
  assert.equal(record.worldPublishedAt, actualCloseInstant(date));
  assert.equal(record.publishable, false);
  assert.equal(record.blockedReason, "received-before-world-published");
});

test("pre-migration ledger rows are never grandfathered into publishable", () => {
  getMarketDb()
    .prepare(
      `INSERT INTO ingest_log (market, date, status, row_count, ingested_at) VALUES (?, ?, ?, ?, ?)`,
    )
    .run("TPEx", "2026-08-27", "ok", 900, "2026-08-27T09:00:00Z");
  const record = getIngestDayRecord("TPEx", "2026-08-27");
  assert.ok(record);
  assert.equal(record.worldPublishedAt, null);
  assert.equal(record.platformReceivedAt, null);
  assert.equal(record.publishable, false);
  assert.equal(record.blockedReason, "legacy-row-without-timestamps");
  assert.deepEqual(getPublishableIngestDates("TPEx", WEEK[0], WEEK[WEEK.length - 1]), []);
});

test("the column migration is idempotent and preserves legacy rows", () => {
  const legacyPath = join(databaseRoot, "legacy.db");
  const legacy = new DatabaseSync(legacyPath);
  legacy.exec(`
    CREATE TABLE ingest_log (
      market TEXT NOT NULL,
      date TEXT NOT NULL,
      status TEXT NOT NULL,
      row_count INTEGER NOT NULL DEFAULT 0,
      ingested_at TEXT NOT NULL,
      PRIMARY KEY (market, date)
    );
  `);
  legacy
    .prepare(`INSERT INTO ingest_log (market, date, status, row_count, ingested_at) VALUES (?, ?, ?, ?, ?)`)
    .run("TWSE", "2026-08-24", "ok", 1000, "2026-08-24T09:00:00Z");

  ensureIngestLogTimestampColumns(legacy);
  ensureIngestLogTimestampColumns(legacy);

  const columns = new Set(
    (legacy.prepare(`PRAGMA table_info(ingest_log)`).all() as Array<{ name: string }>).map((row) =>
      String(row.name),
    ),
  );
  assert.ok(columns.has("world_published_at"));
  assert.ok(columns.has("platform_received_at"));

  const row = legacy
    .prepare(`SELECT row_count, ingested_at, world_published_at, platform_received_at FROM ingest_log`)
    .get() as Record<string, unknown>;
  assert.equal(Number(row.row_count), 1000);
  assert.equal(row.ingested_at, "2026-08-24T09:00:00Z");
  assert.equal(row.world_published_at, null);
  assert.equal(row.platform_received_at, null);
  legacy.close();
});
