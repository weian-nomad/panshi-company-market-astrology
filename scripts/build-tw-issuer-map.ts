/**
 * Rebuilds data/tw-issuer-map.json: Taiwan stock codes whose Wikidata entity
 * is also in the US registry (the same issuer listed in both markets, e.g. an
 * ADR). Used only to stop a company being compared with itself in synastry.
 *
 *   npm run build:tw-issuer-map
 *
 * Coverage is whatever Wikidata records; a dual listing it does not know
 * about is not in the map.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { WIKIDATA_SPARQL_ENDPOINT } from "../lib/us-registry-build.ts";

const OUTPUT = "data/tw-issuer-map.json";
const USER_AGENT = "PanshiCompanyChart/0.1 (+https://github.com/weian-nomad/panshi-company-market-astrology)";
/** Current listings with a ticker on any exchange located in Taiwan (Q865). */
const SPARQL = `SELECT ?item ?ticker WHERE {
  ?item p:P414 ?st . ?st ps:P414 ?ex ; pq:P249 ?ticker . ?ex wdt:P17 wd:Q865 .
  FILTER NOT EXISTS { ?st pq:P582 ?end }
}`;

async function main() {
  const url = new URL(WIKIDATA_SPARQL_ENDPOINT);
  url.searchParams.set("query", SPARQL);
  const response = await fetch(url, {
    headers: { Accept: "application/sparql-results+json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Wikidata HTTP ${response.status}`);
  const rows = ((await response.json()) as { results?: { bindings?: Array<Record<string, { value: string }>> } })
    .results?.bindings;
  if (!Array.isArray(rows) || rows.length < 50) {
    throw new Error(`Wikidata returned ${Array.isArray(rows) ? rows.length : "no"} rows; refusing to overwrite the map`);
  }
  const usRegistry = JSON.parse(readFileSync("data/us-company-registry.json", "utf8")) as {
    companies: Array<{ wikidataId: string; symbol: string }>;
  };
  const usIds = new Map(usRegistry.companies.map((company) => [company.wikidataId, company.symbol]));
  const twRegistry = JSON.parse(readFileSync("data/twse-company-registry.json", "utf8")) as Array<{ symbol: string }>;
  const twSymbols = new Set(twRegistry.map((row) => row.symbol));

  const byCode = new Map<string, Set<string>>();
  for (const row of rows) {
    const code = row.ticker?.value.trim() ?? "";
    const id = row.item?.value.slice(row.item.value.lastIndexOf("/") + 1) ?? "";
    if (!/^\d{4,6}$/.test(code) || !usIds.has(id)) continue;
    if (!twSymbols.has(code) && !/^\d{4}$/.test(code)) continue;
    if (!byCode.has(code)) byCode.set(code, new Set());
    byCode.get(code)!.add(id);
  }
  const issuers = [...byCode]
    .filter(([, ids]) => ids.size === 1)
    .map(([symbol, ids]) => ({ symbol, wikidataId: [...ids][0], usSymbol: usIds.get([...ids][0])! }))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
  writeFileSync(
    OUTPUT,
    `${JSON.stringify({ schema: "panshi.tw-issuer-map/v1", generatedAt: new Date().toISOString(), source: "Wikidata Query Service (CC0 1.0)", issuers }, null, 2)}\n`,
  );
  console.log(JSON.stringify({ output: OUTPUT, issuers: issuers.length }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
