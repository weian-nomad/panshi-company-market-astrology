import { NEW_YORK_CLOCK, TAIPEI_CLOCK, type MarketClock } from "@/lib/zoned-time";

export type Region = "TW" | "US";
export type Exchange = "TWSE" | "TPEx" | "NYSE" | "NASDAQ";

export type RegionProfile = {
  region: Region;
  clock: MarketClock;
  currency: "TWD" | "USD";
  currencyPrefix: string;
  label: string;
};

export const REGIONS: Record<Region, RegionProfile> = {
  TW: { region: "TW", clock: TAIPEI_CLOCK, currency: "TWD", currencyPrefix: "NT$", label: "臺股（上市、上櫃）" },
  US: { region: "US", clock: NEW_YORK_CLOCK, currency: "USD", currencyPrefix: "US$", label: "美股（NYSE、NASDAQ）" },
};

export const EXCHANGE_REGION: Record<Exchange, Region> = {
  TWSE: "TW",
  TPEx: "TW",
  NYSE: "US",
  NASDAQ: "US",
};

const TW_SYMBOL = /^\d{4,6}$/;
/** Plain tickers plus share classes such as BRK.B / BRK-B (normalised to a dot). */
const US_SYMBOL = /^[A-Z]{1,5}(?:\.[A-Z]{1,2})?$/;

export type ParsedSymbol =
  | { ok: true; region: Region; symbol: string }
  | { ok: false; error: string };

/**
 * Decides the market from the code's shape: Taiwan codes are digits, US
 * tickers are letters. The two shapes never overlap, so a code alone is
 * enough to pick the market; an explicit `region` only has to agree.
 */
export function parseSymbolInput(raw: string, region?: string | null): ParsedSymbol {
  const cleaned = String(raw || "").trim().toUpperCase().replace(/-/g, ".");
  const inferred: Region | null = TW_SYMBOL.test(cleaned) ? "TW" : US_SYMBOL.test(cleaned) ? "US" : null;
  if (!inferred) {
    return { ok: false, error: "請輸入 4 至 6 碼臺股代號，或 1 至 5 個英文字母的美股代號（例如 2330、AAPL、BRK.B）。" };
  }
  if (region && region !== inferred) {
    return { ok: false, error: `代號 ${cleaned} 的格式屬於${REGIONS[inferred].label}，與指定的市場不符。` };
  }
  return { ok: true, region: inferred, symbol: cleaned };
}

/** Key under which a symbol's daily bars are cached. US keys are namespaced. */
export function priceCacheKey(region: Region, symbol: string) {
  return region === "US" ? `US:${symbol}` : symbol;
}
