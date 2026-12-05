import { NextResponse } from "next/server";
import { buildUpcomingTransitEvents } from "@/lib/astrology";
import {
  CompanyNotFoundError,
  buildCompanyChart,
  type AnchorKey,
  type CompanyChartPayload,
} from "@/lib/company-chart";
import { REGIONS, parseSymbolInput } from "@/lib/markets";
import { PublicError, publicMessage } from "@/lib/public-error";
import {
  SYNASTRY_ASSUMPTIONS,
  SYNASTRY_ORB_DEGREES,
  buildCrossAspects,
  dailyReturnCorrelation,
  sameIssuer,
  sharedTransitWindows,
  summarizeTones,
} from "@/lib/synastry";
import { marketLocalDate } from "@/lib/zoned-time";

export const runtime = "nodejs";

/** Company × company synastry — reversible candidate (see lib/synastry.ts). */

const WINDOW_DAYS = 120;

class SynastryInputError extends PublicError {}

function anchorKey(value: string | null): AnchorKey {
  if (value === null || value === "listing") return "listing";
  if (value === "established") return "established";
  throw new SynastryInputError("命盤基準只能是 listing（首次公開交易）或 established（成立／創立日）。");
}

function side(chart: CompanyChartPayload, key: AnchorKey, now: Date) {
  const anchor = chart.anchors[key];
  if (!anchor.available) {
    throw new SynastryInputError(`${chart.company.shortName}（${chart.company.symbol}）的${anchor.label}無法起盤：${anchor.reason}`);
  }
  const clock = REGIONS[chart.company.region].clock;
  // Every window list starts from the same instant (this request), each in its
  // own market's calendar, and keeps the whole 120 days — not the page's top five.
  const upcoming = buildUpcomingTransitEvents(
    anchor.natal,
    marketLocalDate(now, clock),
    WINDOW_DAYS,
    clock,
    Number.POSITIVE_INFINITY,
  );
  return {
    summary: {
      symbol: chart.company.symbol,
      name: chart.company.shortName,
      region: chart.company.region,
      exchange: chart.market.exchange,
      anchor: {
        key,
        label: anchor.label,
        date: anchor.date,
        precisionLabel: anchor.precisionLabel,
        timeLabel: anchor.timeLabel,
        timeZone: anchor.timeZone,
        source: anchor.source,
      },
      prices: {
        status: chart.market.priceStatus,
        basis: chart.market.basis,
        source: chart.sources.price,
        sourceLabel: chart.sources.priceLabel,
      },
      natal: anchor.natal,
    },
    anchor,
    upcoming,
  };
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const a = parseSymbolInput(url.searchParams.get("a") || "");
    const b = parseSymbolInput(url.searchParams.get("b") || "");
    if (!a.ok) return NextResponse.json({ error: `第一家公司：${a.error}` }, { status: 400 });
    if (!b.ok) return NextResponse.json({ error: `第二家公司：${b.error}` }, { status: 400 });
    if (a.symbol === b.symbol) {
      return NextResponse.json({ error: "請選兩家不同的公司。" }, { status: 400 });
    }
    const aKey = anchorKey(url.searchParams.get("aAnchor"));
    const bKey = anchorKey(url.searchParams.get("bAnchor"));

    const [aChart, bChart] = await Promise.all([
      buildCompanyChart(a.region, a.symbol, 13),
      buildCompanyChart(b.region, b.symbol, 13),
    ]);
    if (sameIssuer(aChart.company.issuerId, bChart.company.issuerId)) {
      return NextResponse.json(
        { error: `${a.symbol} 與 ${b.symbol} 是同一家公司的不同股類，請選兩家不同的公司。` },
        { status: 400 },
      );
    }
    const now = new Date();
    const left = side(aChart, aKey, now);
    const right = side(bChart, bKey, now);
    const crossAspects = buildCrossAspects(left.anchor.natal, right.anchor.natal);

    return NextResponse.json(
      {
        candidate: true,
        scope: "company-company",
        orbDegrees: SYNASTRY_ORB_DEGREES,
        windowDays: WINDOW_DAYS,
        assumptions: SYNASTRY_ASSUMPTIONS,
        a: left.summary,
        b: right.summary,
        crossAspects,
        toneSummary: summarizeTones(crossAspects),
        sharedWindows: sharedTransitWindows(left.upcoming, right.upcoming),
        correlation: dailyReturnCorrelation(
          { bars: aChart.bars, region: aChart.company.region, basisKey: aChart.market.basisKey },
          { bars: bChart.bars, region: bChart.company.region, basisKey: bChart.market.basisKey },
        ),
        generatedAt: now.toISOString(),
      },
      { headers: { "Cache-Control": "public, s-maxage=21600, stale-while-revalidate=86400" } },
    );
  } catch (error) {
    if (error instanceof SynastryInputError) {
      return NextResponse.json({ error: error.message }, { status: 422 });
    }
    if (error instanceof CompanyNotFoundError) {
      return NextResponse.json({ error: error.message }, { status: 404 });
    }
    return NextResponse.json({ error: publicMessage(error, "api/synastry") }, { status: 502 });
  }
}
