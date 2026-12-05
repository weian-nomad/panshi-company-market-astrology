/**
 * End-to-end payload tests against a throwaway SQLite cache. No network:
 * Taiwan bars are seeded through today so the live gap-fill has nothing to do,
 * and US bars come only from the operator import path.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { PriceBar } from "../lib/astrology.ts";

const dir = mkdtempSync(join(tmpdir(), "panshi-chart-test-"));
process.env.MARKET_DB_PATH = join(dir, "market.db");

const { buildCompanyChart } = await import("../lib/company-chart.ts");
const { buildNatalChart } = await import("../lib/astrology.ts");
const { PriceImportConflictError, getCachedPriceBars, importPriceFile, latestPriceImport, upsertDailyPrices } =
  await import("../lib/market-db.ts");
const { marketLocalDate, NEW_YORK_CLOCK } = await import("../lib/zoned-time.ts");

function weekdayBars(from: string, to: string): PriceBar[] {
  const bars: PriceBar[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const day = new Date(t);
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    const i = bars.length;
    const close = Number((100 + 8 * Math.sin(i / 11)).toFixed(2));
    bars.push({ date: day.toISOString().slice(0, 10), open: close, high: close + 1, low: close - 1, close, volume: 1000 });
  }
  return bars;
}

function provenance(priceKey: string, bars: PriceBar[], sha: string, basis: "raw" | "split-adjusted" = "raw") {
  return {
    priceKey,
    sourceName: "Synthetic test fixture",
    sourceUrl: "https://fixtures.example.com/test",
    licenceNote: "test only",
    basis,
    fileSha256: sha.padEnd(64, "0"),
    rowCount: bars.length,
    firstDate: bars[0].date,
    lastDate: bars.at(-1)!.date,
    importedAt: "2026-12-04T00:00:00.000Z",
  };
}

const taipeiToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date());
const newYorkToday = marketLocalDate(new Date(), NEW_YORK_CLOCK);
const recentFrom = new Date(Date.parse(`${newYorkToday}T00:00:00Z`) - 200 * 86_400_000).toISOString().slice(0, 10);

before(() => {
  // Synthetic bars (not market data). Taiwan runs through today so no live fetch happens.
  const twBars = weekdayBars("2024-06-03", taipeiToday);
  if (twBars.at(-1)?.date !== taipeiToday) twBars.push({ ...twBars.at(-1)!, date: taipeiToday });
  upsertDailyPrices("2330", twBars);

  const nvda = weekdayBars(recentFrom, newYorkToday);
  importPriceFile(nvda, provenance("US:NVDA", nvda, "a"));

  const msft = weekdayBars(recentFrom, newYorkToday).slice(-1);
  importPriceFile(msft, provenance("US:MSFT", msft, "b"));

  // Prices without any provenance record, and stale imported history.
  upsertDailyPrices("US:META", weekdayBars(recentFrom, newYorkToday));
  const stale = weekdayBars("2020-01-02", "2020-03-31");
  importPriceFile(stale, provenance("US:AMZN", stale, "c"));
});

after(() => rmSync(dir, { recursive: true, force: true }));

describe("Taiwan payload", () => {
  it("keeps both anchors, Taipei clock and original labels", async () => {
    const payload = await buildCompanyChart("TW", "2330", 13);
    assert.equal(payload.market.priceStatus, "available");
    assert.equal(payload.market.timeZone, "Asia/Taipei");
    assert.equal(payload.market.sessionOpen, "09:00");
    assert.equal(payload.market.basis, "原始收盤價（未還原除權息）");
    assert.equal(payload.company.issuerId, "wikidata:Q713418", "2330 shares its issuer identity with the US listing TSM");
    const listing = payload.anchors.listing;
    const established = payload.anchors.established;
    assert.ok(listing.available && established.available);
    assert.equal(listing.label, "首日上市交易");
    assert.equal(established.label, "公司成立日");
    assert.deepEqual(listing.natal, buildNatalChart(listing.date, 9));
    assert.deepEqual(
      established.natal,
      buildNatalChart(established.date, 12).filter((planet) => planet.body !== "Moon"),
    );
  });
});

describe("US payload", () => {
  it("draws both charts for a company with a reviewed IPO date and imported prices", async () => {
    const payload = await buildCompanyChart("US", "NVDA", 6);
    assert.equal(payload.market.exchange, "NASDAQ");
    assert.equal(payload.market.timeZone, "America/New_York");
    assert.equal(payload.market.sessionOpen, "09:30");
    assert.equal(payload.market.priceStatus, "available");
    assert.equal(payload.market.basis, "原始收盤價（未還原）");
    assert.equal(payload.market.basisKey, "raw");
    assert.equal(payload.sources.price, "https://fixtures.example.com/test");
    assert.match(payload.company.issuerId, /^wikidata:Q\d+$/);
    const listing = payload.anchors.listing;
    assert.ok(listing.available);
    assert.equal(listing.date, "1999-01-22");
    assert.match(listing.timeLabel, /固定代理時間/);
    assert.match(listing.source.url, /^https:\/\/investor\.nvidia\.com\//);
    assert.ok(listing.natal.some((planet) => planet.body === "Moon"));
    assert.ok(payload.anchors.established.available);
  });

  it("a single imported bar shows a price but no invented change", async () => {
    const payload = await buildCompanyChart("US", "MSFT", 13);
    assert.equal(payload.market.priceStatus, "available");
    assert.equal(payload.bars.length, 1);
    assert.equal(payload.market.change, null);
    assert.equal(payload.market.changePercent, null);
  });

  it("states missing prices instead of inventing them, and never shows past days as upcoming", async () => {
    const payload = await buildCompanyChart("US", "AAPL", 13);
    assert.equal(payload.market.priceStatus, "unavailable");
    assert.equal(payload.market.latestClose, null);
    assert.equal(payload.bars.length, 0);
    assert.match(payload.market.priceStatusReason ?? "", /尚未接入/);
    const listing = payload.anchors.listing;
    assert.ok(listing.available);
    assert.equal(listing.events.length, 0, "no price history, no historical events");
    assert.ok(listing.upcoming.every((event) => event.date > newYorkToday));
  });

  it("prices without a provenance record are not shown", async () => {
    const payload = await buildCompanyChart("US", "META", 6);
    assert.equal(payload.market.priceStatus, "unavailable");
    assert.match(payload.market.priceStatusReason ?? "", /沒有匯入來源紀錄/);
    assert.equal(payload.sources.price, null);
  });

  it("stale imported history is reported as stale, and upcoming windows still start today", async () => {
    const payload = await buildCompanyChart("US", "AMZN", 13);
    assert.equal(payload.market.priceStatus, "unavailable");
    assert.match(payload.market.priceStatusReason ?? "", /2020-01-02 至 2020-03-31/);
    const established = payload.anchors.established;
    assert.ok(established.available);
    assert.ok(established.upcoming.every((event) => event.date > newYorkToday));
  });

  it("refuses to chart an unverified first-trade date or a contradicted inception", async () => {
    const tesla = await buildCompanyChart("US", "TSLA", 13);
    assert.equal(tesla.anchors.listing.available, false);
    const berkshire = await buildCompanyChart("US", "BRK.B", 13);
    assert.equal(berkshire.anchors.established.available, false);
    const alphabet = await buildCompanyChart("US", "GOOGL", 13);
    const established = alphabet.anchors.established;
    assert.equal(established.available, false);
    assert.match(established.available ? "" : established.reason, /2015-07-23.*2015-10-02/);
  });

  it("unknown tickers are a not-found error", async () => {
    await assert.rejects(() => buildCompanyChart("US", "ZZZZZ", 13), /美股名冊裡沒有 ZZZZZ/);
  });
});

describe("bars without a recorded source", () => {
  it("an orphan bar in the cache is never shown, even after other files are imported", async () => {
    const orphanDate = "2018-06-04";
    upsertDailyPrices("US:NVDA", [{ date: orphanDate, open: 1, high: 1, low: 1, close: 1, volume: 1 }]);
    const payload = await buildCompanyChart("US", "NVDA", 18);
    assert.equal(payload.market.priceStatus, "available");
    assert.ok(payload.bars.length > 0);
    assert.ok(payload.bars.every((bar) => bar.date !== orphanDate));
    assert.equal(getCachedPriceBars("US:NVDA", orphanDate, orphanDate).length, 1, "the orphan is still in the cache");
  });
});

describe("price import transaction", () => {
  it("refuses a second basis for the same series and a duplicate file, leaving the cache untouched", () => {
    const extra = weekdayBars("2019-01-02", "2019-01-10");
    assert.throws(() => importPriceFile(extra, provenance("US:NVDA", extra, "d", "split-adjusted")), PriceImportConflictError);
    const nvda = weekdayBars(recentFrom, newYorkToday);
    assert.throws(() => importPriceFile(nvda, provenance("US:NVDA", nvda, "a")), /已經匯入過/);
    assert.equal(getCachedPriceBars("US:NVDA", "2019-01-01", "2019-12-31").length, 0);
    assert.equal(latestPriceImport("US:NVDA")?.basis, "raw");
  });
});
