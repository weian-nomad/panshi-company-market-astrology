import usRegistry from "@/data/us-company-registry.json";
import usListingAnchors from "@/data/us-listing-anchors.json";
import type { InceptionRecord, UsCompanyRecord } from "@/lib/us-registry-build";

export type UsListingAnchor = {
  symbol: string;
  wikidataId: string;
  date: string;
  kind: "ipo-date-stated-by-company";
  sourceUrl: string;
  sourceQuote: string;
  retrievedAt: string;
};

type RegistrySnapshot = {
  schema: string;
  generatedAt: string;
  source: { name: string; licence: string; entityUrlPrefix: string };
  listingCheck: { source: string; directoryDate: string; kept: number; dropped: Record<string, number> };
  companies: UsCompanyRecord[];
};

const registry = usRegistry as unknown as RegistrySnapshot;
const bySymbol = new Map(registry.companies.map((company) => [company.symbol, company]));
const anchors = new Map(
  (usListingAnchors.anchors as UsListingAnchor[]).map((anchor) => [anchor.symbol, anchor]),
);

export const US_REGISTRY_META = {
  generatedAt: registry.generatedAt,
  sourceName: registry.source.name,
  licence: registry.source.licence,
  listingCheck: registry.listingCheck,
  companies: registry.companies.length,
};

export function findUsCompany(symbol: string): UsCompanyRecord | null {
  return bySymbol.get(symbol) ?? null;
}

export function wikidataUrl(company: UsCompanyRecord) {
  return `${registry.source.entityUrlPrefix}${company.wikidataId}`;
}

/** A first-trade date is used only when a reviewed entry exists for the same entity. */
export function findUsListingAnchor(company: UsCompanyRecord): UsListingAnchor | null {
  const anchor = anchors.get(company.symbol);
  if (!anchor || anchor.wikidataId !== company.wikidataId) return null;
  return anchor;
}

export function inceptionUnavailableReason(inception: InceptionRecord): string | null {
  switch (inception.status) {
    case "ok":
      return null;
    case "disputed":
      return `來源記載的創立日彼此矛盾（${inception.candidates.join("、")}），無法判定，不起盤。`;
    case "invalid":
      return `來源記載的創立日不是存在的日期（${inception.values.join("、")}），不起盤。`;
    case "insufficient-precision":
      return `來源只記到${inception.best.precision === "year" ? "年份" : "月份"}（${inception.best.date.slice(0, inception.best.precision === "year" ? 4 : 7)}），不足以起盤。`;
    case "missing":
      return "來源沒有記載創立日。";
  }
}
