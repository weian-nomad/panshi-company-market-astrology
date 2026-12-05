// Success payload from app/api/company/route.ts at origin/main
// 959f8d6dc4a6f4b0173488e6d28ce9e670bbe78e. Keep legacy lib defaults.
import {
  buildNatalChart,
  buildTransitEvents,
  buildUpcomingTransitEvents,
} from "@/lib/astrology";
import {
  COMPANY_ENDPOINT,
  INDUSTRIES,
  PRICE_SOURCE_PAGE,
  compactDate,
  registryReportDate,
} from "@/lib/company-data";
import { TPEX_COMPANY_ENDPOINT, TPEX_PRICE_SOURCE_PAGE } from "@/lib/tpex-data";
import { findCompanyUnified, getPriceBarsUnified } from "@/lib/market-data";

export async function legacyCompanyPayload(symbol: string, months: number) {
  const row = findCompanyUnified(symbol);
  if (!row) {
    throw new Error(`找不到上市櫃公司 ${symbol}，請確認股票代號。`);
  }
  const establishedDate = compactDate(row.establishedDate);
  const listingDate = compactDate(row.listingDate);
  const bars = await getPriceBarsUnified(symbol, row.market, months, { notBefore: listingDate });
  if (bars.length === 0) {
    throw new Error("目前無法取得任何歷史價格，請稍後再試。");
  }
  const establishedNatal = buildNatalChart(establishedDate, 12)
    .filter((planet) => planet.body !== "Moon");
  const listingNatal = buildNatalChart(listingDate, 9);
  const latest = bars.at(-1)!;
  const previous = bars.at(-2) ?? latest;

  const payload = {
    company: {
      symbol,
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
      exchange: row.market,
      currency: "TWD",
      timeZone: "Asia/Taipei",
      latestDate: latest.date,
      latestClose: latest.close,
      change: Number((latest.close - previous.close).toFixed(2)),
      changePercent: Number((((latest.close / previous.close) - 1) * 100).toFixed(2)),
      basis: "原始收盤價（未還原除權息）",
    },
    bars,
    anchors: {
      established: {
        date: establishedDate,
        label: "公司成立日",
        precision: "date",
        precisionLabel: "僅日期",
        timeLabel: "時間未知・行星以當日中點估算・月亮與宮位不解讀",
        confidence: "日期高・時分未知",
        natal: establishedNatal,
        events: buildTransitEvents(establishedNatal, bars),
        upcoming: buildUpcomingTransitEvents(establishedNatal, latest.date),
      },
      listing: {
        date: listingDate,
        label: "首日上市交易",
        precision: "derived",
        precisionLabel: "推定時間",
        timeLabel: "09:00・以交易所開盤作為代理值",
        confidence: "中高",
        natal: listingNatal,
        events: buildTransitEvents(listingNatal, bars),
        upcoming: buildUpcomingTransitEvents(listingNatal, latest.date),
      },
    },
    sources: {
      company: row.market === "TWSE" ? COMPANY_ENDPOINT : TPEX_COMPANY_ENDPOINT,
      price: row.market === "TWSE" ? PRICE_SOURCE_PAGE : TPEX_PRICE_SOURCE_PAGE,
      fetchedAt: new Date().toISOString(),
    },
  };

  return payload;
}
