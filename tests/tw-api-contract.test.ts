import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it, mock } from "node:test";
import { GET } from "../app/api/company/route.ts";
import { getMarketDb, upsertCompanies, upsertDailyPrices } from "../lib/market-db.ts";
import { legacyCompanyPayload } from "./fixtures/legacy-company-payload.ts";

const ADDED_FIELDS = [
  "company.region",
  "company.issuerId",
  "market.region",
  "market.currencyPrefix",
  "market.sessionOpen",
  "market.priceStatus",
  "market.priceStatusReason",
  "market.basisKey",
  "anchors.established.available",
  "anchors.established.timeZone",
  "anchors.established.source",
  "anchors.listing.available",
  "anchors.listing.timeZone",
  "anchors.listing.source",
  "sources.companyLabel",
  "sources.priceLabel",
] as const;

const SYNTHETIC_TPEX_SYMBOL = "9999";
const daysInMilliseconds = 86_400_000;
const dir = mkdtempSync(join(tmpdir(), "panshi-tw-contract-"));
process.env.MARKET_DB_PATH = join(dir, "market.db");

const fetchMock = mock.method(globalThis, "fetch", async () => {
  throw new Error("The Taiwan API contract test must never fetch prices");
});

before(() => {
  mock.timers.enable({ apis: ["Date"], now: new Date() });
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei" }).format(new Date());
  const end = Date.parse(`${today}T00:00:00Z`);
  // All OHLCV is synthetic, including the final bar if today is a holiday.
  // Seeding through today keeps both payload paths entirely cache-only.
  const bars = Array.from({ length: 125 }, (_, index) => {
    const date = new Date(end - (124 - index) * daysInMilliseconds).toISOString().slice(0, 10);
    const close = 100 + index / 4;
    return { date, open: close, high: close + 1, low: close - 1, close, volume: 1000 };
  });
  upsertCompanies([{
    symbol: SYNTHETIC_TPEX_SYMBOL,
    market: "TPEx",
    shortName: "合成上櫃測試公司",
    fullName: "合成上櫃測試公司（非實際發行人）",
    englishName: "Synthetic TPEx Contract Fixture",
    establishedDate: "20010301",
    listingDate: "20051001",
    industryCode: "24",
    website: "https://example.com",
    reportDate: "20250102",
  }]);
  upsertDailyPrices("2330", bars);
  upsertDailyPrices(SYNTHETIC_TPEX_SYMBOL, bars);
});

after(() => {
  mock.restoreAll();
  mock.timers.reset();
  getMarketDb().close();
  rmSync(dir, { recursive: true, force: true });
});

for (const [symbol, exchange] of [["2330", "TWSE"], [SYNTHETIC_TPEX_SYMBOL, "TPEx"]] as const) {
  it(`${exchange} ${symbol} preserves the legacy payload and only adds the allowed fields`, async () => {
    const legacy = await legacyCompanyPayload(symbol, 13);
    const response = await GET(new Request(`http://localhost/api/company?symbol=${symbol}`));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, s-maxage=21600, stale-while-revalidate=86400");
    const actual: typeof legacy = await response.json();
    assert.equal(actual.market.exchange, exchange);
    assert.ok(actual.bars.length > 1);
    assert.ok(actual.anchors.listing.events.length > 0);
    assert.ok(actual.anchors.listing.upcoming.length > 0);

    assert.equal(typeof actual.sources.fetchedAt, "string");
    actual.sources.fetchedAt = legacy.sources.fetchedAt;
    if (exchange === "TPEx") {
      assert.equal(actual.anchors.listing.label, "首日上櫃交易");
      actual.anchors.listing.label = legacy.anchors.listing.label;
    }

    for (const field of ADDED_FIELDS) {
      const segments = field.split(".");
      const key = segments.pop()!;
      let parent = actual as Record<string, unknown>;
      for (const segment of segments) {
        parent = parent[segment] as Record<string, unknown>;
      }
      assert.ok(Object.hasOwn(parent, key), `Expected an additive field at ${field}`);
      delete parent[key];
    }
    // This also rejects unexpected additions inside any nested object or array.
    assert.deepEqual(actual, legacy);
    assert.equal(fetchMock.mock.callCount(), 0);
  });
}
