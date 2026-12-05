import {
  buildNatalChart,
  buildTransitEvents,
  buildUpcomingTransitEvents,
  type PlanetPosition,
  type PriceBar,
  type TransitEvent,
  type UpcomingTransitEvent,
} from "@/lib/astrology";
import {
  COMPANY_ENDPOINT,
  INDUSTRIES,
  PRICE_SOURCE_PAGE,
  compactDate,
  registryReportDate,
} from "@/lib/company-data";
import { findCompanyUnified, getPriceBarsUnified } from "@/lib/market-data";
import { getCachedPriceBars, getImportedPriceBars, priceImportSources } from "@/lib/market-db";
import { PublicError } from "@/lib/public-error";
import twIssuerMap from "@/data/tw-issuer-map.json";
import { REGIONS, priceCacheKey, type Exchange, type Region } from "@/lib/markets";
import { PRICE_BASIS_LABEL } from "@/lib/price-import";
import { TPEX_COMPANY_ENDPOINT, TPEX_PRICE_SOURCE_PAGE } from "@/lib/tpex-data";
import {
  US_REGISTRY_META,
  findUsCompany,
  findUsListingAnchor,
  inceptionUnavailableReason,
  wikidataUrl,
} from "@/lib/us-company-data";
import { marketLocalDate, sessionOpenLabel } from "@/lib/zoned-time";

export type AnchorKey = "listing" | "established";

export type AvailableAnchor = {
  available: true;
  date: string;
  label: string;
  precision: "date" | "derived";
  precisionLabel: string;
  timeLabel: string;
  timeZone: string;
  confidence: string;
  source: { label: string; url: string; quote?: string };
  natal: PlanetPosition[];
  events: TransitEvent[];
  upcoming: UpcomingTransitEvent[];
};

export type UnavailableAnchor = {
  available: false;
  label: string;
  reason: string;
};

export type ChartAnchor = AvailableAnchor | UnavailableAnchor;

export type CompanyChartPayload = {
  company: {
    symbol: string;
    region: Region;
    /** Stable issuer identity: share classes of one company share it. */
    issuerId: string;
    shortName: string;
    fullName: string;
    englishName: string;
    establishedDate: string | null;
    listingDate: string | null;
    industry: string;
    website: string;
    registryUpdatedAt: string;
  };
  market: {
    region: Region;
    exchange: Exchange;
    currency: string;
    currencyPrefix: string;
    timeZone: string;
    sessionOpen: string;
    priceStatus: "available" | "unavailable";
    priceStatusReason: string | null;
    latestDate: string | null;
    latestClose: number | null;
    change: number | null;
    changePercent: number | null;
    basis: string;
    /** Machine-readable basis, for comparing two series. */
    basisKey: "raw" | "split-adjusted" | "split-and-dividend-adjusted" | null;
  };
  bars: PriceBar[];
  anchors: Record<AnchorKey, ChartAnchor>;
  sources: {
    company: string;
    companyLabel: string;
    price: string | null;
    priceLabel: string | null;
    fetchedAt: string;
  };
};

export class CompanyNotFoundError extends PublicError {}

/** Taiwan codes whose issuer is also in the US registry share that issuer's identity. */
const TW_ISSUER_IDS = new Map(
  (twIssuerMap.issuers as Array<{ symbol: string; wikidataId: string }>).map((row) => [row.symbol, row.wikidataId]),
);

function taiwanIssuerId(symbol: string) {
  const wikidataId = TW_ISSUER_IDS.get(symbol);
  return wikidataId ? `wikidata:${wikidataId}` : `tw:${symbol}`;
}

function monthsAgoIso(months: number, notBefore?: string | null) {
  const now = new Date();
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, 1));
  const iso = from.toISOString().slice(0, 10);
  return notBefore && notBefore > iso ? notBefore : iso;
}

/**
 * With a single bar there is nothing to compare against, so the change stays
 * unknown — except for Taiwan, which keeps its original behaviour (0 / 0%).
 */
function latestQuote(bars: PriceBar[], singleBarAsZero = false) {
  const latest = bars.at(-1)!;
  const previous = bars.at(-2) ?? (singleBarAsZero ? latest : undefined);
  return {
    latestDate: latest.date,
    latestClose: latest.close,
    change: previous ? Number((latest.close - previous.close).toFixed(2)) : null,
    changePercent: previous ? Number((((latest.close / previous.close) - 1) * 100).toFixed(2)) : null,
  };
}

async function buildTaiwanChart(symbol: string, months: number): Promise<CompanyChartPayload> {
  const row = findCompanyUnified(symbol);
  if (!row) throw new CompanyNotFoundError(`找不到上市櫃公司 ${symbol}，請確認股票代號。`);
  const profile = REGIONS.TW;
  const clock = profile.clock;
  const establishedDate = compactDate(row.establishedDate);
  const listingDate = compactDate(row.listingDate);
  const bars = await getPriceBarsUnified(symbol, row.market, months, { notBefore: listingDate });
  if (bars.length === 0) {
    throw new PublicError("目前無法取得任何歷史價格，請稍後再試。");
  }
  const establishedNatal = buildNatalChart(establishedDate, clock.dateOnlyHour, clock)
    .filter((planet) => planet.body !== "Moon");
  const listingNatal = buildNatalChart(listingDate, clock.sessionOpen.hour, clock, clock.sessionOpen.minute);
  const quote = latestQuote(bars, true);
  const registrySource = row.market === "TWSE"
    ? { url: COMPANY_ENDPOINT, label: "臺灣證券交易所公司基本資料" }
    : { url: TPEX_COMPANY_ENDPOINT, label: "證券櫃檯買賣中心公司基本資料" };

  return {
    company: {
      symbol,
      region: "TW",
      issuerId: taiwanIssuerId(symbol),
      shortName: row.shortName.trim(),
      fullName: row.fullName.trim(),
      englishName: row.englishName.trim(),
      establishedDate,
      listingDate,
      industry: INDUSTRIES[row.industryCode.trim()] || `產業代碼 ${row.industryCode.trim()}`,
      website: row.website.trim(),
      registryUpdatedAt: registryReportDate(row.reportDate),
    },
    market: {
      region: "TW",
      exchange: row.market,
      currency: profile.currency,
      currencyPrefix: profile.currencyPrefix,
      timeZone: clock.timeZone,
      sessionOpen: sessionOpenLabel(clock),
      priceStatus: "available",
      priceStatusReason: null,
      ...quote,
      basis: "原始收盤價（未還原除權息）",
      basisKey: "raw",
    },
    bars,
    anchors: {
      established: {
        available: true,
        date: establishedDate,
        label: "公司成立日",
        precision: "date",
        precisionLabel: "僅日期",
        timeLabel: "時間未知・行星以當日中點估算・月亮與宮位不解讀",
        timeZone: clock.timeZone,
        confidence: "日期高・時分未知",
        source: registrySource,
        natal: establishedNatal,
        events: buildTransitEvents(establishedNatal, bars, clock),
        upcoming: buildUpcomingTransitEvents(establishedNatal, quote.latestDate, 120, clock),
      },
      listing: {
        available: true,
        date: listingDate,
        label: row.market === "TPEx" ? "首日上櫃交易" : "首日上市交易",
        precision: "derived",
        precisionLabel: "推定時間",
        timeLabel: `${sessionOpenLabel(clock)}・以交易所開盤作為代理值`,
        timeZone: clock.timeZone,
        confidence: "中高",
        source: registrySource,
        natal: listingNatal,
        events: buildTransitEvents(listingNatal, bars, clock),
        upcoming: buildUpcomingTransitEvents(listingNatal, quote.latestDate, 120, clock),
      },
    },
    sources: {
      company: registrySource.url,
      companyLabel: registrySource.label,
      price: row.market === "TWSE" ? PRICE_SOURCE_PAGE : TPEX_PRICE_SOURCE_PAGE,
      priceLabel: "個股日成交資訊",
      fetchedAt: new Date().toISOString(),
    },
  };
}

const US_NO_PRICE_REASON =
  "尚未接入美股行情。這一版不從未授權的來源抓價；營運者匯入有授權的日線檔後，這裡才會顯示價格與歷史相位結果。";
const US_NO_PROVENANCE_REASON = "快取裡有價格，但沒有匯入來源紀錄，所以不顯示。";

function buildUsChart(symbol: string, months: number): CompanyChartPayload {
  const company = findUsCompany(symbol);
  if (!company) {
    throw new CompanyNotFoundError(
      `美股名冊裡沒有 ${symbol}。名冊只收 NYSE、NASDAQ 上、代號只對應一家公司的資料；若代號在來源中有爭議，暫不收錄。`,
    );
  }
  const profile = REGIONS.US;
  const clock = profile.clock;
  const listing = findUsListingAnchor(company);
  const priceKey = priceCacheKey("US", company.symbol);
  const today = marketLocalDate(new Date(), clock);
  const sources = priceImportSources(priceKey);
  const provenance = sources[0] ?? null;
  const fromDate = monthsAgoIso(months, listing?.date);
  // Only bars that an import recorded are shown; anything else in the cache has no source.
  const bars = getImportedPriceBars(priceKey, fromDate, today);
  const cached = bars.length ? bars : getCachedPriceBars(priceKey, "0000-01-01", today);
  const hasPrices = bars.length > 0;
  const priceStatusReason = hasPrices
    ? null
    : !provenance
      ? (cached.length ? US_NO_PROVENANCE_REASON : US_NO_PRICE_REASON)
      : `已匯入的行情（${provenance.firstDate} 至 ${provenance.lastDate}）不涵蓋最近 ${months} 個月。`;
  const quote = hasPrices
    ? latestQuote(bars)
    : { latestDate: null, latestClose: null, change: null, changePercent: null };
  // Upcoming windows always start from the market's today, even when the
  // imported history stops earlier: past days must never be shown as upcoming.
  const upcomingFrom = today;
  const entityUrl = wikidataUrl(company);

  const established: ChartAnchor = company.inception.status === "ok"
    ? (() => {
        const date = company.inception.date;
        const natal = buildNatalChart(date, clock.dateOnlyHour, clock).filter((planet) => planet.body !== "Moon");
        return {
          available: true,
          date,
          label: "創立日",
          precision: "date",
          precisionLabel: "僅日期",
          timeLabel: "時間未知・以美東當日中午估算・月亮與宮位不解讀",
          timeZone: clock.timeZone,
          confidence: "日期中・社群維護資料，不一定是法人登記日",
          source: { label: "Wikidata（CC0）", url: entityUrl },
          natal,
          events: hasPrices ? buildTransitEvents(natal, bars, clock) : [],
          upcoming: buildUpcomingTransitEvents(natal, upcomingFrom, 120, clock),
        };
      })()
    : { available: false, label: "創立日", reason: inceptionUnavailableReason(company.inception)! };

  const listingAnchor: ChartAnchor = listing
    ? (() => {
        const natal = buildNatalChart(listing.date, clock.sessionOpen.hour, clock, clock.sessionOpen.minute);
        return {
          available: true,
          date: listing.date,
          label: "首次公開交易",
          precision: "derived",
          precisionLabel: "推定時間",
          timeLabel: `${sessionOpenLabel(clock)}・固定代理時間（採現行美股開盤時間；早年交易所開盤時間可能不同，新股首筆成交通常更晚）`,
          timeZone: clock.timeZone,
          confidence: "日期高（公司官網）・時分為代理值",
          source: { label: new URL(listing.sourceUrl).hostname, url: listing.sourceUrl, quote: listing.sourceQuote },
          natal,
          events: hasPrices ? buildTransitEvents(natal, bars, clock) : [],
          upcoming: buildUpcomingTransitEvents(natal, upcomingFrom, 120, clock),
        };
      })()
    : {
        available: false,
        label: "首次公開交易",
        reason: "尚無已查證的首次公開交易日。名冊不採用代號起始日，因為那常是改名或轉板的日期，不是首日交易。",
      };

  return {
    company: {
      symbol: company.symbol,
      region: "US",
      issuerId: `wikidata:${company.wikidataId}`,
      shortName: company.nameZh || company.name,
      fullName: company.name,
      englishName: company.name,
      establishedDate: company.inception.status === "ok" ? company.inception.date : null,
      listingDate: listing?.date ?? null,
      industry: company.exchange === "NYSE" ? "紐約證券交易所上市" : "那斯達克上市",
      website: "",
      registryUpdatedAt: US_REGISTRY_META.generatedAt.slice(0, 10),
    },
    market: {
      region: "US",
      exchange: company.exchange,
      currency: profile.currency,
      currencyPrefix: profile.currencyPrefix,
      timeZone: clock.timeZone,
      sessionOpen: sessionOpenLabel(clock),
      priceStatus: hasPrices ? "available" : "unavailable",
      priceStatusReason,
      ...quote,
      basis: hasPrices && provenance ? PRICE_BASIS_LABEL[provenance.basis] : "尚無行情",
      basisKey: hasPrices && provenance ? provenance.basis : null,
    },
    bars,
    anchors: { established, listing: listingAnchor },
    sources: {
      company: entityUrl,
      companyLabel: "Wikidata 公司資料",
      price: hasPrices && provenance ? provenance.sourceUrl : null,
      priceLabel: hasPrices && provenance
        ? (new Set(sources.map((source) => source.sourceName)).size > 1
            ? `${sources.length} 份匯入、多個來源；最新：${provenance.sourceName}（${provenance.importedAt.slice(0, 10)}）`
            : `${provenance.sourceName}（匯入 ${provenance.importedAt.slice(0, 10)}）`)
        : null,
      fetchedAt: new Date().toISOString(),
    },
  };
}

export async function buildCompanyChart(region: Region, symbol: string, months: number) {
  return region === "TW" ? buildTaiwanChart(symbol, months) : buildUsChart(symbol, months);
}
