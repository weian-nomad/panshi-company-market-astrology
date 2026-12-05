import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { parseSymbolInput, priceCacheKey } from "../lib/markets.ts";
import { PriceFileError, parseOhlcvCsv, validateProvenance, type ParseOptions } from "../lib/price-import.ts";
import {
  buildUsRegistry,
  crossCheckWithListings,
  issuerNameMatches,
  parseSymbolDirectory,
  resolveInception,
  type WikidataRow,
} from "../lib/us-registry-build.ts";
import { findUsCompany, findUsListingAnchor } from "../lib/us-company-data.ts";
import usListingAnchors from "../data/us-listing-anchors.json" with { type: "json" };
import twIssuerMap from "../data/tw-issuer-map.json" with { type: "json" };

const NYSE = "http://www.wikidata.org/entity/Q13677";
const NASDAQ = "http://www.wikidata.org/entity/Q82059";
const item = (id: string) => ({ value: `http://www.wikidata.org/entity/${id}` });
const v = (value: string) => ({ value });

describe("market identification", () => {
  it("digits are Taiwan, letters are US, share classes normalise to a dot", () => {
    assert.deepEqual(parseSymbolInput("2330"), { ok: true, region: "TW", symbol: "2330" });
    assert.deepEqual(parseSymbolInput(" aapl "), { ok: true, region: "US", symbol: "AAPL" });
    assert.deepEqual(parseSymbolInput("brk-b"), { ok: true, region: "US", symbol: "BRK.B" });
  });
  it("rejects shapes that belong to neither market, and a contradicting region", () => {
    assert.equal(parseSymbolInput("23").ok, false);
    assert.equal(parseSymbolInput("TOOLONG").ok, false);
    assert.equal(parseSymbolInput("2330", "US").ok, false);
    assert.equal(parseSymbolInput("AAPL", "TW").ok, false);
  });
  it("US prices are cached under a namespaced key so they can never collide with Taiwan codes", () => {
    assert.equal(priceCacheKey("US", "AAPL"), "US:AAPL");
    assert.equal(priceCacheKey("TW", "2330"), "2330");
  });
});

describe("founding-date resolution", () => {
  const day = (date: string, preferred = false) => ({ date, precision: "day" as const, preferred });
  it("one real day-precision date with nothing contradicting it is usable", () => {
    assert.deepEqual(resolveInception([day("1976-04-01")]), { status: "ok", date: "1976-04-01", precision: "day" });
    assert.deepEqual(
      resolveInception([day("1976-04-01"), { date: "1976-01-01", precision: "year", preferred: false }]),
      { status: "ok", date: "1976-04-01", precision: "day" },
    );
  });
  it("different day values are disputed even when one has preferred rank", () => {
    assert.deepEqual(resolveInception([day("1886-05-08", true), day("1892-01-29")]), {
      status: "disputed",
      candidates: ["1886-05-08", "1892-01-29"],
    });
  });
  it("a coarser value from another year contradicts the day value", () => {
    assert.deepEqual(
      resolveInception([day("2002-01-01"), { date: "2005-01-01", precision: "year", preferred: false }]),
      { status: "disputed", candidates: ["2002-01-01", "2005"] },
    );
    assert.deepEqual(
      resolveInception([day("2002-01-01"), { date: "2002-03-01", precision: "month", preferred: false }]),
      { status: "disputed", candidates: ["2002-01-01", "2002-03"] },
    );
  });
  it("a date that does not exist is never charted", () => {
    assert.deepEqual(resolveInception([day("2001-02-30", true)]), { status: "invalid", values: ["2001-02-30"] });
  });
  it("year-only is insufficient; nothing is missing", () => {
    assert.deepEqual(resolveInception([{ date: "1955-01-01", precision: "year", preferred: false }]), {
      status: "insufficient-precision",
      best: { date: "1955-01-01", precision: "year" },
    });
    assert.deepEqual(resolveInception([]), { status: "missing" });
  });
});

describe("US registry build (Wikidata)", () => {
  it("drops tickers claimed by two companies, entities on two exchanges, and malformed tickers", () => {
    const rows: WikidataRow[] = [
      { item: item("Q1"), ticker: v("good"), exchange: v(NASDAQ), inception: v("2001-02-03T00:00:00Z"), ip: v("11"), en: v("Good Co"), zhtw: v("好公司") },
      { item: item("Q2"), ticker: v("DUP"), exchange: v(NYSE), en: v("Old Dup") },
      { item: item("Q3"), ticker: v("DUP"), exchange: v(NYSE), en: v("New Dup") },
      { item: item("Q4"), ticker: v("TWO"), exchange: v(NYSE) },
      { item: item("Q4"), ticker: v("TWO"), exchange: v(NASDAQ) },
      { item: item("Q7"), ticker: v("ONE"), exchange: v(NYSE) },
      { item: item("Q7"), ticker: v("OTHR"), exchange: v(NASDAQ) },
      { item: item("Q5"), ticker: v("OTCPINK:X"), exchange: v(NYSE) },
      { item: item("Q6"), ticker: v("BRK-B"), exchange: v(NYSE), inception: v("1955-01-01T00:00:00Z"), ip: v("9") },
    ];
    const { companies, report } = buildUsRegistry(rows);
    assert.deepEqual(companies.map((company) => company.symbol), ["BRK.B", "GOOD"]);
    assert.deepEqual(report.skipped.ambiguousTicker, ["DUP"]);
    assert.deepEqual(report.skipped.multiExchange, ["ONE", "OTHR", "TWO"]);
    assert.deepEqual(report.skipped.malformedTicker, ["OTCPINK:X"]);
    const good = companies.find((company) => company.symbol === "GOOD")!;
    assert.equal(good.nameZh, "好公司");
    assert.deepEqual(good.inception, { status: "ok", date: "2001-02-03", precision: "day" });
  });
});

const NASDAQ_DIR_HEADER = "Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares";
const OTHER_DIR_HEADER = "ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol";
const FOOTER = "File Creation Time: 1204202606:00|||||||";

function directories(nasdaqRows: string[], otherRows: string[]) {
  const pad = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i));
  const nasdaq = [NASDAQ_DIR_HEADER, ...nasdaqRows, ...pad(1000, (i) => `ZQ${i}|Filler ${i} Inc. - Common Stock|Q|N|N|100|N|N`), FOOTER].join("\n");
  const other = [OTHER_DIR_HEADER, ...otherRows, ...pad(1000, (i) => `ZN${i}|Filler ${i} Corp Common Stock|N|ZN${i}|N|100|N|ZN${i}`), FOOTER].join("\n");
  return { nasdaq, other };
}

describe("current-listing check (Nasdaq Trader symbol directory)", () => {
  it("issuer names match on word boundaries and acronyms, not on loose prefixes", () => {
    assert.ok(issuerNameMatches("Apple Inc.", "Apple Inc. - Common Stock"));
    assert.ok(issuerNameMatches("IBM", "International Business Machines Corporation Common Stock"));
    assert.ok(issuerNameMatches("TSMC", "Taiwan Semiconductor Manufacturing Company Ltd."));
    assert.ok(issuerNameMatches("The Coca-Cola Company", "Coca-Cola Company (The) Common Stock"));
    assert.ok(issuerNameMatches("JPMorgan Chase", "JP Morgan Chase & Co. Common Stock"));
    assert.ok(!issuerNameMatches("Ares Management", "Ares Capital Corporation - Closed End Fund"));
    assert.ok(!issuerNameMatches("Meta Platforms", "Metal Sky Star Acquisition Corporation"));
    assert.ok(!issuerNameMatches("Apple Inc.", "Applied Materials, Inc. - Common Stock"));
  });

  it("keeps only current, same-exchange, non-ETF listings under a matching issuer name", () => {
    const { companies } = buildUsRegistry([
      { item: item("Q1"), ticker: v("AAPL"), exchange: v(NASDAQ), en: v("Apple Inc.") },
      { item: item("Q2"), ticker: v("ARCC"), exchange: v(NASDAQ), en: v("Ares Management") },
      { item: item("Q3"), ticker: v("SIVB"), exchange: v(NASDAQ), en: v("SVB Financial Group") },
      { item: item("Q4"), ticker: v("KO"), exchange: v(NASDAQ), en: v("The Coca-Cola Company") },
      { item: item("Q5"), ticker: v("SPYX"), exchange: v(NYSE), en: v("Spy Fund") },
    ]);
    const { nasdaq, other } = directories(
      ["AAPL|Apple Inc. - Common Stock|Q|N|N|100|N|N", "ARCC|Ares Capital Corporation - Closed End Fund|Q|N|N|100|N|N"],
      ["KO|Coca-Cola Company (The) Common Stock|N|KO|N|100|N|KO", "SPYX|Spy Fund ETF|N|SPYX|Y|100|N|SPYX"],
    );
    const checked = crossCheckWithListings(companies, nasdaq, other);
    assert.deepEqual(checked.companies.map((company) => company.symbol), ["AAPL"]);
    assert.equal(checked.companies[0].listing.verified, true);
    assert.equal(checked.report.directoryDate, "2026-12-04");
    assert.deepEqual(checked.report.dropped, {
      notListed: ["SIVB"],
      exchangeMismatch: ["KO"],
      etfOrTest: ["SPYX"],
      nameMismatch: ["ARCC"],
    });
  });

  it("refuses a truncated or tiny directory instead of filtering with it", () => {
    assert.throws(() => parseSymbolDirectory(`${NASDAQ_DIR_HEADER}\nAAPL|Apple Inc.|Q|N|N|100|N|N\n`, "nasdaq"), /no footer/);
    const tiny = `${NASDAQ_DIR_HEADER}\nAAPL|Apple Inc.|Q|N|N|100|N|N\n${FOOTER}`;
    const tinyOther = `${OTHER_DIR_HEADER}\nKO|Coca-Cola|N|KO|N|100|N|KO\n${FOOTER}`;
    assert.throws(() => crossCheckWithListings([], tiny, tinyOther), /unexpectedly small/);
  });
});

describe("committed US data", () => {
  it("every reviewed first-trade anchor points at the same Wikidata entity as the registry, with a short quote", () => {
    for (const anchor of usListingAnchors.anchors) {
      const company = findUsCompany(anchor.symbol);
      assert.ok(company, `${anchor.symbol} must be in the registry`);
      assert.equal(company.wikidataId, anchor.wikidataId);
      assert.equal(company.listing.verified, true);
      assert.ok(findUsListingAnchor(company));
      assert.match(anchor.sourceUrl, /^https:\/\//);
      assert.ok(anchor.sourceQuote.split(/\s+/).length <= 15, `${anchor.symbol} quote must stay short`);
      assert.match(anchor.date, /^\d{4}-\d{2}-\d{2}$/);
    }
  });
  it("companies without a reviewed entry get no first-trade date", () => {
    const tesla = findUsCompany("TSLA");
    assert.ok(tesla);
    assert.equal(findUsListingAnchor(tesla), null);
  });
  it("delisted tickers and issuer mismatches found in review are not in the registry", () => {
    for (const symbol of ["SIVB", "DWAC", "DALN", "AHC", "ARCC"]) {
      assert.equal(findUsCompany(symbol), null, `${symbol} must be excluded`);
    }
  });
});

describe("operator price files", () => {
  const bounds: ParseOptions = { notAfter: "2026-12-04" };
  const header = "Date,Open,High,Low,Close,Volume\n";
  const good = `${header}2025-01-03,10,11,9.5,10.5,100\n2025-01-02,9,10,8.5,9.5,90\n`;
  it("parses and sorts a valid file", () => {
    assert.deepEqual(parseOhlcvCsv(good, bounds).map((bar) => bar.date), ["2025-01-02", "2025-01-03"]);
  });
  it("rejects the whole file on any bad row", () => {
    const one = (row: string, options: ParseOptions = bounds) => () => parseOhlcvCsv(`${header}${row}\n`, options);
    assert.throws(() => parseOhlcvCsv("date,open,high,low,close\n2025-01-02,1,1,1,1\n", bounds), /缺少欄位：volume/);
    assert.throws(() => parseOhlcvCsv(`${good}2025-01-03,1,1,1,1,1\n`, bounds), /重複/);
    assert.throws(one("2025-01-02,10,9,8,10,1"), /不一致/);
    assert.throws(one("2025/01/02,1,1,1,1,1"), /存在的 YYYY-MM-DD/);
    assert.throws(one("2025-02-30,1,1,1,1,1"), /存在的 YYYY-MM-DD/);
    assert.throws(one("2025-01-04,1,1,1,1,1"), /週末/);
    assert.throws(one("2026-12-07,1,1,1,1,1"), /晚於市場今天/);
    assert.throws(one("1980-12-11,1,1,1,1,1", { notAfter: "2026-12-04", notBefore: "1980-12-12" }), /早於已查證的首日交易日/);
    assert.throws(one("2025-01-02,0x10,16,16,16,1"), /十進位數字/);
    assert.throws(one("2025-01-02,0,1,0,1,1"), /大於 0/);
    assert.throws(one("2025-01-02,1,1,1,1,"), /成交量必須是整數/);
    assert.throws(one("2025-01-02,1,1,1,1,1.5"), /成交量必須是整數/);
  });
  it("requires a real source, a public https URL, a licence and a known basis", () => {
    const ok = { sourceName: "Vendor Data", sourceUrl: "https://vendor.example.com/terms", licenceNote: "licensed for display", basis: "raw" };
    assert.deepEqual(validateProvenance(ok), { basis: "raw" });
    assert.throws(() => validateProvenance({ ...ok, sourceUrl: "http://vendor.example.com" }), PriceFileError);
    assert.throws(() => validateProvenance({ ...ok, sourceUrl: "https://user:pass@vendor.example.com" }), /帳號或密碼/);
    assert.throws(() => validateProvenance({ ...ok, sourceUrl: "https://localhost/x" }), /公開網域/);
    assert.throws(() => validateProvenance({ ...ok, sourceUrl: "https://10.0.0.5/x" }), /公開網域/);
    assert.throws(() => validateProvenance({ ...ok, sourceUrl: "https://feed.internal/x" }), /公開網域/);
    assert.throws(() => validateProvenance({ ...ok, sourceName: "unknown" }), /來源名稱/);
    assert.throws(() => validateProvenance({ ...ok, licenceNote: "N/A" }), /授權/);
    assert.throws(() => validateProvenance({ ...ok, basis: "adjusted" }), /價格基準/);
  });
});

describe("Taiwan–US issuer map", () => {
  it("every mapped Taiwan code points at an entity that is in the US registry under the stated ticker", () => {
    assert.ok(twIssuerMap.issuers.length >= 1);
    for (const row of twIssuerMap.issuers) {
      assert.match(row.symbol, /^\d{4,6}$/);
      const us = findUsCompany(row.usSymbol);
      assert.ok(us, `${row.usSymbol} must be in the US registry`);
      assert.equal(us.wikidataId, row.wikidataId);
    }
  });
  it("2330 and TSM resolve to the same issuer", () => {
    const tsmc = twIssuerMap.issuers.find((row) => row.symbol === "2330");
    assert.equal(tsmc?.usSymbol, "TSM");
  });
});
