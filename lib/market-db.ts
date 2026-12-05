import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { PriceBar } from "@/lib/astrology";

export type Market = "TWSE" | "TPEx";

export type CompanyRow = {
  symbol: string;
  market: Market;
  shortName: string;
  fullName: string;
  englishName: string;
  establishedDate: string;
  listingDate: string;
  industryCode: string;
  website: string;
  reportDate: string;
};

export type IngestStatus = "ok" | "no-trading" | "error";

const DEFAULT_DB_PATH = "data/panshi-market.db";

let db: DatabaseSync | null = null;

export function getMarketDb(): DatabaseSync {
  if (db) return db;
  const path = process.env.MARKET_DB_PATH || DEFAULT_DB_PATH;
  const dir = dirname(path);
  if (dir && dir !== "." && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS companies (
      symbol TEXT PRIMARY KEY,
      market TEXT NOT NULL,
      short_name TEXT NOT NULL,
      full_name TEXT NOT NULL,
      english_name TEXT NOT NULL DEFAULT '',
      established_date TEXT NOT NULL,
      listing_date TEXT NOT NULL,
      industry_code TEXT NOT NULL DEFAULT '',
      website TEXT NOT NULL DEFAULT '',
      report_date TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS daily_prices (
      symbol TEXT NOT NULL,
      date TEXT NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume INTEGER NOT NULL,
      PRIMARY KEY (symbol, date)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_prices_symbol_date ON daily_prices(symbol, date);
    CREATE TABLE IF NOT EXISTS ingest_log (
      market TEXT NOT NULL,
      date TEXT NOT NULL,
      status TEXT NOT NULL,
      row_count INTEGER NOT NULL DEFAULT 0,
      ingested_at TEXT NOT NULL,
      PRIMARY KEY (market, date)
    );
    -- Provenance of operator-imported price files (US markets). Additive:
    -- existing Taiwan tables and rows are untouched.
    CREATE TABLE IF NOT EXISTS price_imports (
      price_key TEXT NOT NULL,
      source_name TEXT NOT NULL,
      source_url TEXT NOT NULL,
      licence_note TEXT NOT NULL,
      basis TEXT NOT NULL,
      file_sha256 TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      first_date TEXT NOT NULL,
      last_date TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY (price_key, file_sha256)
    );
    -- Which import each imported bar came from. Only bars listed here are
    -- shown for operator-imported series; a bar without a row has no source.
    CREATE TABLE IF NOT EXISTS price_import_rows (
      price_key TEXT NOT NULL,
      date TEXT NOT NULL,
      file_sha256 TEXT NOT NULL,
      PRIMARY KEY (price_key, date)
    );
  `);
  return db;
}

export function upsertCompanies(rows: CompanyRow[]) {
  const conn = getMarketDb();
  const stmt = conn.prepare(`
    INSERT INTO companies (symbol, market, short_name, full_name, english_name, established_date, listing_date, industry_code, website, report_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET
      market = excluded.market,
      short_name = excluded.short_name,
      full_name = excluded.full_name,
      english_name = excluded.english_name,
      established_date = excluded.established_date,
      listing_date = excluded.listing_date,
      industry_code = excluded.industry_code,
      website = excluded.website,
      report_date = excluded.report_date
  `);
  for (const row of rows) {
    stmt.run(
      row.symbol,
      row.market,
      row.shortName,
      row.fullName,
      row.englishName,
      row.establishedDate,
      row.listingDate,
      row.industryCode,
      row.website,
      row.reportDate,
    );
  }
  return rows.length;
}

export function findCompanyInDb(symbol: string): CompanyRow | null {
  const conn = getMarketDb();
  const row = conn
    .prepare(
      `SELECT symbol, market, short_name, full_name, english_name, established_date, listing_date, industry_code, website, report_date
       FROM companies WHERE symbol = ?`,
    )
    .get(symbol) as Record<string, string> | undefined;
  if (!row) return null;
  return {
    symbol: row.symbol,
    market: row.market as Market,
    shortName: row.short_name,
    fullName: row.full_name,
    englishName: row.english_name,
    establishedDate: row.established_date,
    listingDate: row.listing_date,
    industryCode: row.industry_code,
    website: row.website,
    reportDate: row.report_date,
  };
}

export function upsertDailyPrices(symbol: string, bars: PriceBar[]) {
  if (bars.length === 0) return 0;
  const conn = getMarketDb();
  const stmt = conn.prepare(`
    INSERT INTO daily_prices (symbol, date, open, high, low, close, volume)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, date) DO UPDATE SET
      open = excluded.open, high = excluded.high, low = excluded.low,
      close = excluded.close, volume = excluded.volume
  `);
  for (const bar of bars) {
    stmt.run(symbol, bar.date, bar.open, bar.high, bar.low, bar.close, bar.volume);
  }
  return bars.length;
}

export function getCachedPriceBars(symbol: string, fromDate: string, toDate?: string): PriceBar[] {
  const conn = getMarketDb();
  const rows = toDate
    ? conn
        .prepare(
          `SELECT date, open, high, low, close, volume FROM daily_prices
           WHERE symbol = ? AND date >= ? AND date <= ? ORDER BY date ASC`,
        )
        .all(symbol, fromDate, toDate)
    : conn
        .prepare(
          `SELECT date, open, high, low, close, volume FROM daily_prices
           WHERE symbol = ? AND date >= ? ORDER BY date ASC`,
        )
        .all(symbol, fromDate);
  return (rows as Array<Record<string, number | string>>).map((row) => ({
    date: String(row.date),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume),
  }));
}

export function getLatestCachedDate(symbol: string): string | null {
  const conn = getMarketDb();
  const row = conn
    .prepare(`SELECT MAX(date) as latest FROM daily_prices WHERE symbol = ?`)
    .get(symbol) as { latest: string | null } | undefined;
  return row?.latest ?? null;
}

export function markIngestDay(market: Market, date: string, status: IngestStatus, rowCount: number) {
  const conn = getMarketDb();
  conn
    .prepare(
      `INSERT INTO ingest_log (market, date, status, row_count, ingested_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(market, date) DO UPDATE SET status = excluded.status, row_count = excluded.row_count, ingested_at = excluded.ingested_at`,
    )
    .run(market, date, status, rowCount, new Date().toISOString());
}

/** "error" is deliberately NOT considered done — a failed day should be
 * retried on the next run, not silently skipped forever. `retryNoTrading`
 * lets the daily updater recover an old same-day `no-trading` marker. */
export function isIngestDayDone(
  market: Market,
  date: string,
  options: { retryNoTrading?: boolean } = {},
): boolean {
  const conn = getMarketDb();
  const row = conn
    .prepare(`SELECT status FROM ingest_log WHERE market = ? AND date = ?`)
    .get(market, date) as { status: string } | undefined;
  if (row === undefined || row.status === "error") return false;
  if (row.status === "no-trading" && options.retryNoTrading) return false;
  return true;
}

export function getIngestCoverage(
  market: Market,
  throughDate: string,
): { firstLoggedDate: string | null; latestCompletedDate: string | null } {
  const conn = getMarketDb();
  const row = conn
    .prepare(
      `SELECT
         MIN(date) AS first_logged_date,
         MAX(CASE WHEN status IN ('ok', 'no-trading') THEN date END) AS latest_completed_date
       FROM ingest_log
       WHERE market = ? AND date <= ?`,
    )
    .get(market, throughDate) as
    | { first_logged_date: string | null; latest_completed_date: string | null }
    | undefined;
  return {
    firstLoggedDate: row?.first_logged_date ?? null,
    latestCompletedDate: row?.latest_completed_date ?? null,
  };
}

export function getIngestStatuses(
  market: Market,
  fromDate: string,
  throughDate: string,
): Map<string, IngestStatus> {
  const conn = getMarketDb();
  const rows = conn
    .prepare(
      `SELECT date, status FROM ingest_log
       WHERE market = ? AND date >= ? AND date <= ?
       ORDER BY date ASC`,
    )
    .all(market, fromDate, throughDate) as Array<{ date: string; status: IngestStatus }>;
  return new Map(rows.map((row) => [row.date, row.status]));
}

export function getIngestStats() {
  const conn = getMarketDb();
  const companies = conn.prepare(`SELECT market, COUNT(*) as n FROM companies GROUP BY market`).all() as Array<{
    market: string;
    n: number;
  }>;
  const priceDays = conn
    .prepare(`SELECT COUNT(DISTINCT date) as n, MIN(date) as from_date, MAX(date) as to_date FROM daily_prices`)
    .get() as { n: number; from_date: string | null; to_date: string | null };
  const priceRows = conn.prepare(`SELECT COUNT(*) as n FROM daily_prices`).get() as { n: number };
  return { companies, priceDays, priceRows };
}

export type PriceBasis = "raw" | "split-adjusted" | "split-and-dividend-adjusted";

export type PriceImportRecord = {
  priceKey: string;
  sourceName: string;
  sourceUrl: string;
  licenceNote: string;
  basis: PriceBasis;
  fileSha256: string;
  rowCount: number;
  firstDate: string;
  lastDate: string;
  importedAt: string;
};

export class PriceImportConflictError extends Error {}

/**
 * Writes an operator price file and its provenance in one transaction.
 * One price series has one basis: a file with a different basis than earlier
 * imports for the same key is refused. The same file (by SHA-256) cannot be
 * imported twice; to correct its provenance, remove the earlier import first.
 */
export function importPriceFile(bars: PriceBar[], record: PriceImportRecord) {
  const conn = getMarketDb();
  // Take the write lock first, then check: two concurrent imports cannot both
  // pass the basis / duplicate checks.
  conn.exec("PRAGMA busy_timeout = 10000");
  conn.exec("BEGIN IMMEDIATE");
  try {
    const existing = conn
      .prepare(`SELECT DISTINCT basis FROM price_imports WHERE price_key = ?`)
      .all(record.priceKey) as Array<{ basis: string }>;
    if (existing.some((row) => row.basis !== record.basis)) {
      throw new PriceImportConflictError(
        `${record.priceKey} 已有其他價格基準（${existing.map((row) => row.basis).join(", ")}）的匯入；同一系列只能有一種基準`,
      );
    }
    const duplicate = conn
      .prepare(`SELECT 1 FROM price_imports WHERE price_key = ? AND file_sha256 = ?`)
      .get(record.priceKey, record.fileSha256);
    if (duplicate) throw new PriceImportConflictError("這個檔案已經匯入過");

    upsertDailyPrices(record.priceKey, bars);
    const rowStmt = conn.prepare(
      `INSERT INTO price_import_rows (price_key, date, file_sha256) VALUES (?, ?, ?)
       ON CONFLICT(price_key, date) DO UPDATE SET file_sha256 = excluded.file_sha256`,
    );
    for (const bar of bars) rowStmt.run(record.priceKey, bar.date, record.fileSha256);
    conn
      .prepare(
        `INSERT INTO price_imports (price_key, source_name, source_url, licence_note, basis, file_sha256, row_count, first_date, last_date, imported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.priceKey,
        record.sourceName,
        record.sourceUrl,
        record.licenceNote,
        record.basis,
        record.fileSha256,
        record.rowCount,
        record.firstDate,
        record.lastDate,
        record.importedAt,
      );
    conn.exec("COMMIT");
  } catch (error) {
    conn.exec("ROLLBACK");
    throw error;
  }
}

/** The most recent import that covers `priceKey`, or null when none exists. */
export function latestPriceImport(priceKey: string): PriceImportRecord | null {
  const conn = getMarketDb();
  const row = conn
    .prepare(
      `SELECT price_key, source_name, source_url, licence_note, basis, file_sha256, row_count, first_date, last_date, imported_at
       FROM price_imports WHERE price_key = ? ORDER BY imported_at DESC LIMIT 1`,
    )
    .get(priceKey) as Record<string, string | number> | undefined;
  if (!row) return null;
  return {
    priceKey: String(row.price_key),
    sourceName: String(row.source_name),
    sourceUrl: String(row.source_url),
    licenceNote: String(row.licence_note),
    basis: String(row.basis) as PriceBasis,
    fileSha256: String(row.file_sha256),
    rowCount: Number(row.row_count),
    firstDate: String(row.first_date),
    lastDate: String(row.last_date),
    importedAt: String(row.imported_at),
  };
}

/** Imported bars only: every returned bar has a recorded source file. */
export function getImportedPriceBars(priceKey: string, fromDate: string, toDate: string): PriceBar[] {
  const conn = getMarketDb();
  const rows = conn
    .prepare(
      `SELECT p.date, p.open, p.high, p.low, p.close, p.volume
       FROM daily_prices p JOIN price_import_rows r ON r.price_key = p.symbol AND r.date = p.date
       WHERE p.symbol = ? AND p.date >= ? AND p.date <= ? ORDER BY p.date ASC`,
    )
    .all(priceKey, fromDate, toDate) as Array<Record<string, number | string>>;
  return rows.map((row) => ({
    date: String(row.date),
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume),
  }));
}

/** Distinct sources behind a series, newest import first. */
export function priceImportSources(priceKey: string): PriceImportRecord[] {
  const conn = getMarketDb();
  const rows = conn
    .prepare(
      `SELECT price_key, source_name, source_url, licence_note, basis, file_sha256, row_count, first_date, last_date, imported_at
       FROM price_imports WHERE price_key = ? ORDER BY imported_at DESC`,
    )
    .all(priceKey) as Array<Record<string, string | number>>;
  return rows.map((row) => ({
    priceKey: String(row.price_key),
    sourceName: String(row.source_name),
    sourceUrl: String(row.source_url),
    licenceNote: String(row.licence_note),
    basis: String(row.basis) as PriceBasis,
    fileSha256: String(row.file_sha256),
    rowCount: Number(row.row_count),
    firstDate: String(row.first_date),
    lastDate: String(row.last_date),
    importedAt: String(row.imported_at),
  }));
}
