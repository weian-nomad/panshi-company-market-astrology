/**
 * Builds the US company registry snapshot (data/us-company-registry.json) from
 * Wikidata, then keeps only tickers that the exchanges' current symbol
 * directory lists on the same exchange under a matching issuer name.
 *
 * Everything here is a pure transform so it can be tested without network.
 * scripts/build-us-registry.ts does the fetching.
 */

export const WIKIDATA_SPARQL_ENDPOINT = "https://query.wikidata.org/sparql";
/** Nasdaq Trader symbol directory: every NASDAQ listing, and NYSE/other listings. Updated daily. */
export const NASDAQ_LISTED_ENDPOINT = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt";
export const OTHER_LISTED_ENDPOINT = "https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt";

const EXCHANGES = {
  Q13677: "NYSE",
  Q82059: "NASDAQ",
} as const;

export type UsExchange = (typeof EXCHANGES)[keyof typeof EXCHANGES];

/**
 * Current (no end time), non-deprecated NYSE/NASDAQ listings with a ticker,
 * excluding companies that Wikidata records as dissolved.
 * The listing statement's own start time is deliberately NOT read: it is the
 * date the ticker statement starts (e.g. a rename), not the first trading day.
 */
export const US_REGISTRY_SPARQL = `SELECT ?item ?ticker ?exchange ?inception ?ip ?irank ?en ?zhtw ?zhhant ?zh WHERE {
  VALUES ?exchange { wd:Q13677 wd:Q82059 }
  ?item p:P414 ?st .
  ?st ps:P414 ?exchange ; pq:P249 ?ticker ; wikibase:rank ?rk .
  FILTER(?rk != wikibase:DeprecatedRank)
  FILTER NOT EXISTS { ?st pq:P582 ?end }
  FILTER NOT EXISTS { ?item wdt:P576 ?dissolved }
  OPTIONAL {
    ?item p:P571 ?is .
    ?is psv:P571 ?iv ; wikibase:rank ?irank .
    FILTER(?irank != wikibase:DeprecatedRank)
    ?iv wikibase:timeValue ?inception ; wikibase:timePrecision ?ip .
  }
  OPTIONAL { ?item rdfs:label ?en FILTER(lang(?en) = "en") }
  OPTIONAL { ?item rdfs:label ?zhtw FILTER(lang(?zhtw) = "zh-tw") }
  OPTIONAL { ?item rdfs:label ?zhhant FILTER(lang(?zhhant) = "zh-hant") }
  OPTIONAL { ?item rdfs:label ?zh FILTER(lang(?zh) = "zh") }
}`;

type Binding = { value: string };
export type WikidataRow = Partial<Record<
  "item" | "ticker" | "exchange" | "inception" | "ip" | "irank" | "en" | "zhtw" | "zhhant" | "zh",
  Binding
>>;

export type InceptionPrecision = "day" | "month" | "year";

export type InceptionRecord =
  | { status: "ok"; date: string; precision: "day" }
  | { status: "disputed"; candidates: string[] }
  | { status: "invalid"; values: string[] }
  | { status: "insufficient-precision"; best: { date: string; precision: InceptionPrecision } }
  | { status: "missing" };

export type UsCompanyRecord = {
  symbol: string;
  exchange: UsExchange;
  name: string;
  nameZh: string | null;
  wikidataId: string;
  inception: InceptionRecord;
  listing: { verified: boolean; securityName: string | null; directoryDate: string | null };
};

export type BuildReport = {
  rows: number;
  companies: number;
  skipped: {
    malformedTicker: string[];
    ambiguousTicker: string[];
    multiExchange: string[];
  };
  inception: Record<InceptionRecord["status"], number>;
};

const US_SYMBOL = /^[A-Z]{1,5}(?:\.[A-Z]{1,2})?$/;

export function normalizeTicker(raw: string) {
  return raw.trim().toUpperCase().replace(/[-/]/g, ".");
}

function entityId(uri: string) {
  return uri.slice(uri.lastIndexOf("/") + 1);
}

function precisionOf(code: number): InceptionPrecision | null {
  if (code >= 11) return "day";
  if (code === 10) return "month";
  if (code === 9) return "year";
  return null;
}

type InceptionValue = { date: string; precision: InceptionPrecision; preferred: boolean };

function isRealCalendarDate(date: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return false;
  const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return parsed.toISOString().slice(0, 10) === date;
}

/**
 * A chart is drawn only from one real, day-precision date that nothing else
 * in the source contradicts. Ranks are not used to break ties: a preferred
 * value next to a different normal-rank value is still a disagreement the
 * reader should see. A coarser value contradicts the day value when its year
 * (or year-month) differs.
 */
export function resolveInception(values: InceptionValue[]): InceptionRecord {
  if (!values.length) return { status: "missing" };
  const dayValues = values.filter((value) => value.precision === "day");
  const invalid = [...new Set(dayValues.filter((value) => !isRealCalendarDate(value.date)).map((value) => value.date))];
  if (invalid.length) return { status: "invalid", values: invalid.sort() };
  const dayDates = [...new Set(dayValues.map((value) => value.date))].sort();
  if (dayDates.length > 1) return { status: "disputed", candidates: dayDates };
  if (dayDates.length === 1) {
    const [date] = dayDates;
    const conflicts = values
      .filter((value) => value.precision !== "day")
      .filter((value) => (value.precision === "year" ? value.date.slice(0, 4) !== date.slice(0, 4) : value.date.slice(0, 7) !== date.slice(0, 7)));
    if (conflicts.length) {
      const shown = conflicts.map((value) => (value.precision === "year" ? value.date.slice(0, 4) : value.date.slice(0, 7)));
      return { status: "disputed", candidates: [date, ...new Set(shown)] };
    }
    return { status: "ok", date, precision: "day" };
  }
  const rank = { day: 3, month: 2, year: 1 } as const;
  const best = [...values].sort((a, b) => rank[b.precision] - rank[a.precision] || a.date.localeCompare(b.date))[0];
  return { status: "insufficient-precision", best: { date: best.date, precision: best.precision } };
}

export function buildUsRegistry(rows: WikidataRow[]): { companies: UsCompanyRecord[]; report: BuildReport } {
  type Draft = {
    exchange: UsExchange;
    name: string;
    nameZh: string | null;
    inceptions: Map<string, InceptionValue>;
  };
  const items = new Map<string, Draft>();
  const tickers = new Map<string, Set<string>>();
  const malformed = new Set<string>();

  for (const row of rows) {
    const itemUri = row.item?.value;
    const rawTicker = row.ticker?.value;
    const exchangeId = row.exchange ? entityId(row.exchange.value) : "";
    if (!itemUri || !rawTicker || !(exchangeId in EXCHANGES)) continue;
    const ticker = normalizeTicker(rawTicker);
    if (!US_SYMBOL.test(ticker)) {
      malformed.add(rawTicker);
      continue;
    }
    const wikidataId = entityId(itemUri);
    const exchange = EXCHANGES[exchangeId as keyof typeof EXCHANGES];
    const key = `${ticker}|${exchange}|${wikidataId}`;

    if (!tickers.has(ticker)) tickers.set(ticker, new Set());
    tickers.get(ticker)!.add(`${wikidataId}|${exchange}`);

    const draft = items.get(key) ?? {
      exchange,
      name: "",
      nameZh: null,
      inceptions: new Map<string, InceptionValue>(),
    };
    draft.name ||= row.en?.value?.trim() || "";
    draft.nameZh ||= row.zhtw?.value?.trim() || row.zhhant?.value?.trim() || row.zh?.value?.trim() || null;
    if (row.inception?.value && row.ip?.value) {
      const precision = precisionOf(Number(row.ip.value));
      const date = row.inception.value.slice(0, 10);
      if (precision && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
        const preferred = row.irank?.value?.endsWith("PreferredRank") ?? false;
        const valueKey = `${date}|${precision}|${preferred}`;
        draft.inceptions.set(valueKey, { date, precision, preferred });
      }
    }
    items.set(key, draft);
  }

  const ambiguousTicker: string[] = [];
  const multiExchange: string[] = [];
  const companies: UsCompanyRecord[] = [];

  // One entity quoted on two exchanges (under one ticker or several) is a
  // conflict we cannot settle from this source, so all of its tickers go.
  const entityExchanges = new Map<string, Set<string>>();
  for (const owners of tickers.values()) {
    for (const owner of owners) {
      const [id, exchange] = owner.split("|");
      if (!entityExchanges.has(id)) entityExchanges.set(id, new Set());
      entityExchanges.get(id)!.add(exchange);
    }
  }

  for (const [ticker, owners] of [...tickers].sort(([a], [b]) => a.localeCompare(b))) {
    const ids = new Set([...owners].map((owner) => owner.split("|")[0]));
    if (ids.size > 1) {
      ambiguousTicker.push(ticker);
      continue;
    }
    const [onlyId] = ids;
    if (entityExchanges.get(onlyId)!.size > 1) {
      multiExchange.push(ticker);
      continue;
    }
    const [owner] = owners;
    const [wikidataId, exchange] = owner.split("|");
    const draft = items.get(`${ticker}|${exchange}|${wikidataId}`)!;
    companies.push({
      symbol: ticker,
      exchange: draft.exchange,
      name: draft.name || ticker,
      nameZh: draft.nameZh,
      wikidataId,
      inception: resolveInception([...draft.inceptions.values()]),
      listing: { verified: false, securityName: null, directoryDate: null },
    });
  }

  const inception = { ok: 0, disputed: 0, invalid: 0, "insufficient-precision": 0, missing: 0 };
  for (const company of companies) inception[company.inception.status] += 1;

  return {
    companies,
    report: {
      rows: rows.length,
      companies: companies.length,
      skipped: {
        malformedTicker: [...malformed].sort(),
        ambiguousTicker,
        multiExchange,
      },
      inception,
    },
  };
}

type DirectoryRow = { symbol: string; exchange: UsExchange | "OTHER"; name: string; etf: boolean; test: boolean };

/**
 * Parses one Nasdaq Trader symbol-directory file. Refuses a file without its
 * header or its "File Creation Time" footer (a truncated download).
 */
export function parseSymbolDirectory(text: string, kind: "nasdaq" | "other") {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim().length > 0);
  const header = lines[0]?.split("|") ?? [];
  const footer = lines.at(-1) ?? "";
  const created = /^File Creation Time:\s*(\d{2})(\d{2})(\d{4})/.exec(footer);
  if (!created) throw new Error(`${kind} symbol directory has no footer; refusing a truncated file`);
  const column = (name: string) => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`${kind} symbol directory lacks column ${name}`);
    return index;
  };
  const symbolIndex = column(kind === "nasdaq" ? "Symbol" : "ACT Symbol");
  const nameIndex = column("Security Name");
  const etfIndex = column("ETF");
  const testIndex = column("Test Issue");
  const exchangeIndex = kind === "other" ? column("Exchange") : -1;
  const rows: DirectoryRow[] = [];
  for (const line of lines.slice(1, -1)) {
    const cells = line.split("|");
    const exchangeCode = kind === "nasdaq" ? "Q" : cells[exchangeIndex];
    rows.push({
      symbol: normalizeTicker(cells[symbolIndex] ?? ""),
      exchange: exchangeCode === "Q" ? "NASDAQ" : exchangeCode === "N" ? "NYSE" : "OTHER",
      name: (cells[nameIndex] ?? "").trim(),
      etf: cells[etfIndex] === "Y",
      test: cells[testIndex] === "Y",
    });
  }
  return { rows, createdOn: `${created[3]}-${created[1]}-${created[2]}` };
}

const LEGAL_WORDS = new Set(["the", "inc", "incorporated", "corp", "corporation", "co", "company", "ltd", "limited", "plc", "sa", "nv", "ag", "holdings", "group"]);

function words(text: string) {
  return text
    .toLowerCase()
    .replace(/\(the\)/g, " ")
    .split(/[^a-z0-9&]+/)
    .filter((word) => word.length > 0 && word !== "&");
}

/**
 * Whether a directory security name plausibly names the same issuer as the
 * Wikidata label: the label's significant words appear in order at the start
 * of the security name (punctuation and spacing ignored), or the label is an
 * acronym of the security name's leading words (IBM, TSMC). Deliberately
 * strict: a near miss drops the ticker rather than charting the wrong issuer.
 */
export function issuerNameMatches(label: string, securityName: string) {
  const labelWords = words(label).filter((word) => !LEGAL_WORDS.has(word));
  const nameWords = words(securityName.split(" - ")[0]).filter((word) => word !== "the");
  if (!labelWords.length || !nameWords.length) return false;
  const labelJoined = labelWords.join("");
  // Word-aligned prefix: "JPMorgan Chase" = "JP"+"Morgan"+"Chase", but "Meta" never matches "Metal".
  let prefix = "";
  for (const word of nameWords) {
    prefix += word;
    if (prefix === labelJoined) return true;
    if (prefix.length >= labelJoined.length) break;
  }
  if (labelWords.length === 1 && /^[a-z]{2,6}$/.test(labelJoined)) {
    const initials = nameWords.map((word) => word[0]).join("");
    if (initials.startsWith(labelJoined)) return true;
  }
  return false;
}

export type ListingCheckReport = {
  directoryDate: string;
  kept: number;
  dropped: { notListed: string[]; exchangeMismatch: string[]; etfOrTest: string[]; nameMismatch: string[] };
};

/** Keeps only tickers currently listed on the same exchange under a matching issuer name. */
export function crossCheckWithListings(
  companies: UsCompanyRecord[],
  nasdaqListed: string,
  otherListed: string,
): { companies: UsCompanyRecord[]; report: ListingCheckReport } {
  const nasdaq = parseSymbolDirectory(nasdaqListed, "nasdaq");
  const other = parseSymbolDirectory(otherListed, "other");
  if (nasdaq.rows.length < 1_000 || other.rows.length < 1_000) {
    throw new Error("symbol directory is unexpectedly small; refusing to filter the registry with it");
  }
  const directoryDate = [nasdaq.createdOn, other.createdOn].sort()[0];
  const bySymbol = new Map<string, DirectoryRow>();
  for (const row of [...nasdaq.rows, ...other.rows]) bySymbol.set(row.symbol, row);

  const dropped: ListingCheckReport["dropped"] = { notListed: [], exchangeMismatch: [], etfOrTest: [], nameMismatch: [] };
  const kept: UsCompanyRecord[] = [];
  for (const company of companies) {
    const row = bySymbol.get(company.symbol);
    if (!row) dropped.notListed.push(company.symbol);
    else if (row.exchange !== company.exchange) dropped.exchangeMismatch.push(company.symbol);
    else if (row.etf || row.test) dropped.etfOrTest.push(company.symbol);
    else if (!issuerNameMatches(company.name, row.name)) dropped.nameMismatch.push(company.symbol);
    else kept.push({ ...company, listing: { verified: true, securityName: row.name, directoryDate } });
  }
  return { companies: kept, report: { directoryDate, kept: kept.length, dropped } };
}
