import type { PriceBar } from "@/lib/astrology";
import type { PriceBasis } from "@/lib/market-db";

/**
 * Operator-supplied daily price files (used for US listings until a licensed
 * feed is chosen). The whole file is rejected on the first invalid row: a
 * partially imported history would silently bias every backtest.
 */

const REQUIRED = ["date", "open", "high", "low", "close", "volume"] as const;
export const PRICE_BASES: readonly PriceBasis[] = ["raw", "split-adjusted", "split-and-dividend-adjusted"];

export const PRICE_BASIS_LABEL: Record<PriceBasis, string> = {
  raw: "原始收盤價（未還原）",
  "split-adjusted": "已還原分割，未還原股利",
  "split-and-dividend-adjusted": "已還原分割與股利",
};

export class PriceFileError extends Error {}

function splitCsvLine(line: string) {
  return line.split(",").map((cell) => cell.trim().replace(/^"(.*)"$/, "$1"));
}

const DECIMAL = /^\d+(?:\.\d+)?$/;
const INTEGER = /^\d+$/;

function isRealCalendarDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export type ParseOptions = {
  /** Latest acceptable trading date (the market's today). Rows after it are rejected. */
  notAfter: string;
  /** Earliest acceptable date, e.g. a verified first-trade date. */
  notBefore?: string | null;
};

export function parseOhlcvCsv(text: string, options: ParseOptions): PriceBar[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) throw new PriceFileError("價格檔沒有資料列");

  const header = splitCsvLine(lines[0]).map((cell) => cell.toLowerCase());
  const columns = Object.fromEntries(REQUIRED.map((name) => [name, header.indexOf(name)])) as Record<
    (typeof REQUIRED)[number],
    number
  >;
  const missing = REQUIRED.filter((name) => columns[name] < 0);
  if (missing.length) throw new PriceFileError(`價格檔缺少欄位：${missing.join(", ")}`);

  const bars: PriceBar[] = [];
  const seen = new Set<string>();
  for (let index = 1; index < lines.length; index += 1) {
    const cells = splitCsvLine(lines[index]);
    const where = `第 ${index + 1} 行`;
    const date = cells[columns.date] ?? "";
    if (!isRealCalendarDate(date)) throw new PriceFileError(`${where}：日期必須是存在的 YYYY-MM-DD`);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) throw new PriceFileError(`${where}：${date} 是週末，交易所沒有交易`);
    if (date > options.notAfter) throw new PriceFileError(`${where}：${date} 晚於市場今天 ${options.notAfter}`);
    if (options.notBefore && date < options.notBefore) {
      throw new PriceFileError(`${where}：${date} 早於已查證的首日交易日 ${options.notBefore}`);
    }
    if (seen.has(date)) throw new PriceFileError(`${where}：日期 ${date} 重複`);
    seen.add(date);
    const raw = (["open", "high", "low", "close"] as const).map((name) => cells[columns[name]] ?? "");
    if (!raw.every((value) => DECIMAL.test(value))) throw new PriceFileError(`${where}：開高低收必須是十進位數字`);
    const rawVolume = cells[columns.volume] ?? "";
    if (!INTEGER.test(rawVolume)) throw new PriceFileError(`${where}：成交量必須是整數`);
    const [open, high, low, close] = raw.map(Number);
    const volume = Number(rawVolume);
    if (![open, high, low, close].every((value) => value > 0)) throw new PriceFileError(`${where}：開高低收必須大於 0`);
    const epsilon = 1e-9;
    if (high + epsilon < Math.max(open, close, low) || low - epsilon > Math.min(open, close, high)) {
      throw new PriceFileError(`${where}：最高價、最低價與開收盤不一致`);
    }
    bars.push({ date, open, high, low, close, volume });
  }
  return bars.sort((a, b) => a.date.localeCompare(b.date));
}

export type ImportProvenanceInput = {
  sourceName: string;
  sourceUrl: string;
  licenceNote: string;
  basis: string;
};

const PLACEHOLDER = /^(?:unknown|n\/?a|none|null|tbd|todo|test|-+|\?+|未知|無|不詳|待補)$/i;

function isPublicHost(hostname: string) {
  const host = hostname.toLowerCase();
  if (!host.includes(".")) return false;
  if (/^\d+(?:\.\d+){3}$/.test(host) || host.startsWith("[")) return false;
  if (host === "localhost" || /\.(?:localhost|local|internal|lan|home|corp|test|invalid|example)$/.test(host)) return false;
  return true;
}

export function validateProvenance(input: ImportProvenanceInput): { basis: PriceBasis } {
  const name = input.sourceName.trim();
  const licence = input.licenceNote.trim();
  if (!name || PLACEHOLDER.test(name)) throw new PriceFileError("必須寫明實際的資料來源名稱");
  if (!licence || PLACEHOLDER.test(licence)) throw new PriceFileError("必須寫明允許這個用途的授權或使用條件");
  let url: URL;
  try {
    url = new URL(input.sourceUrl);
  } catch {
    throw new PriceFileError("資料來源網址無效");
  }
  if (url.protocol !== "https:") throw new PriceFileError("資料來源網址必須是 https");
  if (url.username || url.password) throw new PriceFileError("資料來源網址不可含帳號或密碼");
  if (!isPublicHost(url.hostname)) throw new PriceFileError("資料來源網址必須是公開網域（不可為本機、內網或 IP）");
  if (!PRICE_BASES.includes(input.basis as PriceBasis)) {
    throw new PriceFileError(`價格基準必須是 ${PRICE_BASES.join(" / ")}`);
  }
  return { basis: input.basis as PriceBasis };
}
