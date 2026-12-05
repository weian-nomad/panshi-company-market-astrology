/**
 * Rebuilds data/us-company-registry.json.
 *
 *   npm run build:us-registry
 *
 * 1. Wikidata (CC0): NYSE/NASDAQ tickers, names and founding dates.
 * 2. Nasdaq Trader symbol directory (public, updated daily): only tickers
 *    currently listed on the same exchange, not ETFs or test issues, whose
 *    security name matches the Wikidata issuer, are kept.
 *
 * First-trade (IPO) dates are NOT taken from Wikidata: the ticker statement's
 * start time records renames and relistings, not the first trading day. Those
 * dates come only from data/us-listing-anchors.json, entry by entry, each
 * with its source.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  NASDAQ_LISTED_ENDPOINT,
  OTHER_LISTED_ENDPOINT,
  US_REGISTRY_SPARQL,
  WIKIDATA_SPARQL_ENDPOINT,
  buildUsRegistry,
  crossCheckWithListings,
  type WikidataRow,
} from "../lib/us-registry-build.ts";

const OUTPUT = "data/us-company-registry.json";
const USER_AGENT = "PanshiCompanyChart/0.1 (+https://github.com/weian-nomad/panshi-company-market-astrology)";
const TIMEOUT_MS = 120_000;

async function fetchText(url: URL | string, accept: string) {
  const response = await fetch(url, {
    headers: { Accept: accept, "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} HTTP ${response.status}`);
  return response.text();
}

async function main() {
  const url = new URL(WIKIDATA_SPARQL_ENDPOINT);
  url.searchParams.set("query", US_REGISTRY_SPARQL);
  const payload = JSON.parse(await fetchText(url, "application/sparql-results+json")) as {
    results?: { bindings?: WikidataRow[] };
  };
  const rows = payload.results?.bindings;
  if (!Array.isArray(rows) || rows.length < 1_000) {
    throw new Error(`Wikidata returned ${Array.isArray(rows) ? rows.length : "no"} rows; refusing to overwrite the snapshot`);
  }
  const built = buildUsRegistry(rows);

  const [nasdaqListed, otherListed] = await Promise.all([
    fetchText(NASDAQ_LISTED_ENDPOINT, "text/plain"),
    fetchText(OTHER_LISTED_ENDPOINT, "text/plain"),
  ]);
  const checked = crossCheckWithListings(built.companies, nasdaqListed, otherListed);

  const inception = { ok: 0, disputed: 0, invalid: 0, "insufficient-precision": 0, missing: 0 };
  for (const company of checked.companies) inception[company.inception.status] += 1;

  const snapshot = {
    schema: "panshi.us-company-registry/v2",
    generatedAt: new Date().toISOString(),
    source: {
      name: "Wikidata Query Service",
      licence: "CC0 1.0",
      endpoint: WIKIDATA_SPARQL_ENDPOINT,
      querySha256: createHash("sha256").update(US_REGISTRY_SPARQL).digest("hex"),
      entityUrlPrefix: "https://www.wikidata.org/wiki/",
    },
    listingCheck: {
      source: "Nasdaq Trader symbol directory",
      endpoints: [NASDAQ_LISTED_ENDPOINT, OTHER_LISTED_ENDPOINT],
      directoryDate: checked.report.directoryDate,
      kept: checked.report.kept,
      dropped: Object.fromEntries(Object.entries(checked.report.dropped).map(([reason, symbols]) => [reason, symbols.length])),
    },
    wikidataReport: built.report,
    inception,
    companies: checked.companies,
  };
  writeFileSync(OUTPUT, `${JSON.stringify(snapshot)}\n`);
  console.log(JSON.stringify({ output: OUTPUT, companies: checked.companies.length, inception, listingCheck: snapshot.listingCheck }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
