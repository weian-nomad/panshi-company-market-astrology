/**
 * Company × company synastry — REVERSIBLE CANDIDATE (NOM-72).
 *
 * No product spec for 合盤 existed when this was written, so every choice
 * below is an explicit assumption (listed in SYNASTRY_ASSUMPTIONS and in
 * docs/synastry-candidate.md). Person × company is NOT implemented: it would
 * need a person's birth data, which AGENTS.md puts behind a privacy review.
 *
 * To remove the candidate: delete lib/synastry.ts, app/api/synastry,
 * app/synastry, app/components/SynastryWorkbench.tsx and its test.
 */
import {
  ASPECTS,
  type PlanetPosition,
  type PriceBar,
  type UpcomingTransitEvent,
} from "@/lib/astrology";

export const SYNASTRY_ORB_DEGREES = 5;
export const SHARED_WINDOW_TOLERANCE_DAYS = 3;
export const MIN_CORRELATION_SESSIONS = 60;
/** The Moon is left out: no chart here has a recorded time of day. */
export const SYNASTRY_BODIES = ["Sun", "Mercury", "Venus", "Mars", "Jupiter", "Saturn"] as const;

export const SYNASTRY_ASSUMPTIONS = [
  "合盤目前只做公司對公司；個人對公司需要個人出生資料，須先過隱私審查，這一版不做。",
  "兩家公司各自選一個命盤基準（成立日或首次公開交易），用各自交易所的時區起盤。",
  "比對太陽、水星、金星、火星、木星、土星之間的合相、四分相、三分相、對分相，容許度 5°。",
  "月亮不納入：兩邊都沒有確切的時分，月亮一天移動約 13°，位置不可靠。",
  "不計算相合分數或吉凶，只依「聚焦／張力／順流」分類列出相位與件數。",
  "共同觀察窗口：未來 120 天內，同一顆行運星在 3 天內先後與兩張盤形成精確相位的日子。",
  "驗證鏡只在兩家同一市場、價格基準相同、各自都有行情時計算日報酬相關係數；只採兩邊起訖日完全相同的單日報酬，至少 60 個；它描述同步程度，不代表因果或未來。",
  "同一發行人的不同股類（例如同公司的 A 股與 B 股）視為同一家公司，不能互相合盤。",
] as const;

export type CrossAspect = {
  aBody: string;
  aBodyZh: string;
  aGlyph: string;
  aLongitude: number;
  bBody: string;
  bBodyZh: string;
  bGlyph: string;
  bLongitude: number;
  aspect: (typeof ASPECTS)[number]["key"];
  aspectZh: string;
  aspectGlyph: string;
  tone: "flow" | "focus" | "tension";
  orb: number;
};

function separation(a: number, b: number) {
  return Math.abs(((a - b + 540) % 360) - 180);
}

export function buildCrossAspects(
  a: PlanetPosition[],
  b: PlanetPosition[],
  orbLimit = SYNASTRY_ORB_DEGREES,
): CrossAspect[] {
  const allowed = new Set<string>(SYNASTRY_BODIES);
  const left = a.filter((planet) => allowed.has(planet.body));
  const right = b.filter((planet) => allowed.has(planet.body));
  const aspects: CrossAspect[] = [];
  for (const p of left) {
    for (const q of right) {
      const gap = separation(p.longitude, q.longitude);
      for (const aspect of ASPECTS) {
        const orb = Math.abs(gap - aspect.angle);
        if (orb > orbLimit) continue;
        aspects.push({
          aBody: p.body,
          aBodyZh: p.bodyZh,
          aGlyph: p.glyph,
          aLongitude: p.longitude,
          bBody: q.body,
          bBodyZh: q.bodyZh,
          bGlyph: q.glyph,
          bLongitude: q.longitude,
          aspect: aspect.key,
          aspectZh: aspect.zh,
          aspectGlyph: aspect.glyph,
          tone: aspect.tone,
          orb: Number(orb.toFixed(2)),
        });
      }
    }
  }
  return aspects.sort((x, y) => x.orb - y.orb || x.aBody.localeCompare(y.aBody) || x.bBody.localeCompare(y.bBody));
}

export function summarizeTones(aspects: CrossAspect[]) {
  const summary = { focus: 0, tension: 0, flow: 0, total: aspects.length };
  for (const aspect of aspects) summary[aspect.tone] += 1;
  return summary;
}

export type SharedWindow = {
  transitBody: string;
  transitBodyZh: string;
  transitGlyph: string;
  a: UpcomingTransitEvent;
  b: UpcomingTransitEvent;
  gapDays: number;
};

function dayNumber(date: string) {
  return Date.parse(`${date}T00:00:00Z`) / 86_400_000;
}

/** Pairs of upcoming windows where the same transiting planet reaches both charts within a few days. */
export function sharedTransitWindows(
  aUpcoming: UpcomingTransitEvent[],
  bUpcoming: UpcomingTransitEvent[],
  toleranceDays = SHARED_WINDOW_TOLERANCE_DAYS,
): SharedWindow[] {
  const windows: SharedWindow[] = [];
  for (const a of aUpcoming) {
    for (const b of bUpcoming) {
      if (a.transitBody !== b.transitBody) continue;
      const gapDays = Math.abs(dayNumber(a.date) - dayNumber(b.date));
      if (gapDays > toleranceDays) continue;
      windows.push({
        transitBody: a.transitBody,
        transitBodyZh: a.transitBodyZh,
        transitGlyph: a.transitGlyph,
        a,
        b,
        gapDays,
      });
    }
  }
  return windows.sort((x, y) => (x.a.date < y.a.date ? -1 : x.a.date > y.a.date ? 1 : x.gapDays - y.gapDays));
}

export type CorrelationResult =
  | { status: "ok"; sessions: number; coefficient: number; from: string; to: string }
  | { status: "unavailable"; reason: string };

/** Daily returns keyed by end date, remembering the start date of each return. */
function dailyReturns(bars: PriceBar[]) {
  const returns = new Map<string, { from: string; value: number }>();
  for (let index = 1; index < bars.length; index += 1) {
    const previous = bars[index - 1];
    if (previous.close > 0) {
      returns.set(bars[index].date, { from: previous.date, value: bars[index].close / previous.close - 1 });
    }
  }
  return returns;
}

export type CorrelationSide = { bars: PriceBar[]; region: string; basisKey: string | null };

/**
 * Pearson correlation of daily returns, using only days where both returns
 * span exactly the same interval (same start and end date). A gap, a halt or
 * a missing row on one side drops that day instead of pairing a one-day
 * return with a multi-day one.
 */
export function dailyReturnCorrelation(
  a: CorrelationSide,
  b: CorrelationSide,
  minSessions = MIN_CORRELATION_SESSIONS,
): CorrelationResult {
  if (a.region !== b.region) {
    return { status: "unavailable", reason: "兩家不在同一市場，交易時段與休市日不同，同日報酬無法直接比較。" };
  }
  if (!a.basisKey || !b.basisKey) {
    return { status: "unavailable", reason: "至少一家沒有行情，不計算。" };
  }
  if (a.basisKey !== b.basisKey) {
    return { status: "unavailable", reason: "兩家的價格基準不同（例如一邊未還原、一邊已還原分割），報酬不可直接比較。" };
  }
  const left = dailyReturns(a.bars);
  const right = dailyReturns(b.bars);
  const dates = [...left.keys()].filter((date) => right.get(date)?.from === left.get(date)!.from).sort();
  if (dates.length < minSessions) {
    return {
      status: "unavailable",
      reason: `兩家起訖日相同的單日報酬只有 ${dates.length} 個，少於 ${minSessions} 個，不計算。`,
    };
  }
  const xs = dates.map((date) => left.get(date)!.value);
  const ys = dates.map((date) => right.get(date)!.value);
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let index = 0; index < xs.length; index += 1) {
    const dx = xs[index] - mx;
    const dy = ys[index] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) {
    return { status: "unavailable", reason: "其中一家在這段期間價格沒有變動，相關係數沒有意義。" };
  }
  return {
    status: "ok",
    sessions: dates.length,
    coefficient: Number((sxy / Math.sqrt(sxx * syy)).toFixed(2)),
    from: dates[0],
    to: dates.at(-1)!,
  };
}

/** Same issuer (including different share classes of one company) cannot be compared with itself. */
export function sameIssuer(aIssuerId: string, bIssuerId: string) {
  return aIssuerId === bIssuerId;
}
