/**
 * Imports one operator-supplied daily price file for a US listing.
 *
 *   npm run import:us-prices -- --symbol AAPL --file ./aapl.csv \
 *     --source-name "<provider>" --source-url "https://..." \
 *     --licence "<terms that allow this use>" --basis raw
 *
 * CSV header must contain date,open,high,low,close,volume (any order).
 * The file's SHA-256, source, licence and price basis are stored next to the
 * bars in the same transaction, and the company page shows them. Rows after
 * the market's today, on weekends, or before a verified first-trade date are
 * refused. One series has one basis; the same file cannot be imported twice.
 * Nothing is fetched from the network.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PriceImportConflictError, importPriceFile } from "../lib/market-db.ts";
import { REGIONS, priceCacheKey } from "../lib/markets.ts";
import { PriceFileError, parseOhlcvCsv, validateProvenance } from "../lib/price-import.ts";
import { findUsCompany, findUsListingAnchor } from "../lib/us-company-data.ts";
import { marketLocalDate } from "../lib/zoned-time.ts";

function main() {
  const { values } = parseArgs({
    options: {
      symbol: { type: "string" },
      file: { type: "string" },
      "source-name": { type: "string" },
      "source-url": { type: "string" },
      licence: { type: "string" },
      basis: { type: "string" },
    },
  });
  const symbol = String(values.symbol || "").trim().toUpperCase().replace(/-/g, ".");
  const company = findUsCompany(symbol);
  if (!company) throw new PriceFileError(`美股名冊裡沒有 ${symbol}（先跑 npm run build:us-registry 或確認代號）`);
  if (!values.file) throw new PriceFileError("缺少 --file");

  const sourceName = String(values["source-name"] || "").trim();
  const licenceNote = String(values.licence || "").trim();
  let sourceUrl = String(values["source-url"] || "").trim();
  const source = URL.parse(sourceUrl);
  if (source?.hostname.endsWith(".")) {
    // DNS permits a final root dot. Check the same hostname with or without it.
    const hostname = source.hostname.slice(0, -1);
    if (!hostname || hostname.endsWith(".")) throw new PriceFileError("資料來源網址無效");
    source.hostname = hostname;
    sourceUrl = source.href;
  }
  const { basis } = validateProvenance({
    sourceName,
    sourceUrl,
    licenceNote,
    basis: String(values.basis || ""),
  });
  const bytes = readFileSync(values.file);
  const bars = parseOhlcvCsv(bytes.toString("utf8"), {
    notAfter: marketLocalDate(new Date(), REGIONS.US.clock),
    notBefore: findUsListingAnchor(company)?.date ?? null,
  });
  for (const { date, open, high, low, close, volume } of bars) {
    if (![open, high, low, close].every(Number.isFinite)) {
      throw new PriceFileError(`${date}：開高低收超出可表示的數值範圍`);
    }
    if (!Number.isSafeInteger(volume)) {
      throw new PriceFileError(`${date}：成交量超出可精確表示的整數範圍`);
    }
  }
  const priceKey = priceCacheKey("US", company.symbol);

  importPriceFile(bars, {
    priceKey,
    sourceName,
    sourceUrl,
    licenceNote,
    basis,
    fileSha256: createHash("sha256").update(bytes).digest("hex"),
    rowCount: bars.length,
    firstDate: bars[0].date,
    lastDate: bars.at(-1)!.date,
    importedAt: new Date().toISOString(),
  });
  console.log(JSON.stringify({ priceKey, rows: bars.length, from: bars[0].date, to: bars.at(-1)!.date, basis }));
}

try {
  main();
} catch (error) {
  const message = error instanceof PriceFileError || error instanceof PriceImportConflictError
    ? error.message
    : "無法匯入行情，請確認檔案可讀取且資料庫可寫入。";
  console.error(message);
  process.exitCode = 1;
}
