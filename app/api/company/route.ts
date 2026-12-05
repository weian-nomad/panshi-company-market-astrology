import { NextResponse } from "next/server";
import { CompanyNotFoundError, buildCompanyChart } from "@/lib/company-chart";
import { parseSymbolInput } from "@/lib/markets";
import { publicMessage } from "@/lib/public-error";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const parsed = parseSymbolInput(url.searchParams.get("symbol") || "2330", url.searchParams.get("region"));
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const requestedMonths = Number(url.searchParams.get("months") || 13);
    const months = Math.max(
      3,
      Math.min(18, Number.isFinite(requestedMonths) ? Math.floor(requestedMonths) : 13),
    );

    const payload = await buildCompanyChart(parsed.region, parsed.symbol, months);
    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "public, s-maxage=21600, stale-while-revalidate=86400",
      },
    });
  } catch (error) {
    if (error instanceof CompanyNotFoundError) {
      return NextResponse.json({ error: error.message }, { status: 404 });
    }
    return NextResponse.json({ error: publicMessage(error, "api/company") }, { status: 502 });
  }
}
