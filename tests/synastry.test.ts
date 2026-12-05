import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { PlanetPosition, PriceBar, UpcomingTransitEvent } from "../lib/astrology.ts";
import {
  buildCrossAspects,
  dailyReturnCorrelation,
  sameIssuer,
  sharedTransitWindows,
  summarizeTones,
} from "../lib/synastry.ts";

function planet(body: string, longitude: number): PlanetPosition {
  return { body, bodyZh: body, glyph: body[0], longitude, signZh: "", degree: longitude % 30, retrograde: false };
}

function upcoming(date: string, transitBody: string): UpcomingTransitEvent {
  return {
    id: `${date}-${transitBody}`,
    date,
    transitBody,
    transitBodyZh: transitBody,
    transitGlyph: transitBody[0],
    natalBody: "Sun",
    natalBodyZh: "太陽",
    natalGlyph: "☉",
    aspect: "conjunction",
    aspectZh: "合相",
    aspectGlyph: "☌",
    tone: "focus",
    orb: 0.2,
    transitLongitude: 0,
    natalLongitude: 0,
  };
}

describe("cross aspects", () => {
  it("finds aspects within the orb, wraps around 0°/360°, and sorts by tightness", () => {
    const aspects = buildCrossAspects([planet("Sun", 358), planet("Saturn", 100)], [planet("Sun", 2), planet("Venus", 190)]);
    assert.deepEqual(
      aspects.map((aspect) => `${aspect.aBody}-${aspect.aspect}-${aspect.bBody}-${aspect.orb}`),
      ["Saturn-square-Venus-0", "Sun-conjunction-Sun-4"],
    );
  });
  it("leaves out the Moon and anything beyond the orb", () => {
    const aspects = buildCrossAspects([planet("Moon", 10), planet("Sun", 10)], [planet("Sun", 16), planet("Moon", 10)]);
    assert.equal(aspects.length, 0);
  });
  it("summarises tones by count only", () => {
    const aspects = buildCrossAspects([planet("Sun", 0)], [planet("Mars", 0), planet("Venus", 120), planet("Saturn", 90)]);
    assert.deepEqual(summarizeTones(aspects), { focus: 1, tension: 1, flow: 1, total: 3 });
  });
});

describe("shared windows", () => {
  it("pairs the same transiting planet within the tolerance only", () => {
    const windows = sharedTransitWindows(
      [upcoming("2026-01-10", "Jupiter"), upcoming("2026-02-01", "Mars")],
      [upcoming("2026-01-12", "Jupiter"), upcoming("2026-01-11", "Saturn"), upcoming("2026-02-09", "Mars")],
    );
    assert.equal(windows.length, 1);
    assert.equal(windows[0].transitBody, "Jupiter");
    assert.equal(windows[0].gapDays, 2);
  });
});

describe("return correlation", () => {
  const series = (dates: string[], f: (i: number) => number): PriceBar[] =>
    dates.map((date, i) => ({ date, open: f(i), high: f(i), low: f(i), close: f(i), volume: 1 }));
  const days = (n: number, skip: number[] = []) =>
    Array.from({ length: n }, (_, i) => new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString().slice(0, 10))
      .filter((_, i) => !skip.includes(i));
  const wave = (i: number) => 100 + 5 * Math.sin(i / 3);
  const side = (bars: PriceBar[], region = "TW", basisKey: string | null = "raw") => ({ bars, region, basisKey });

  it("is 1 for identical return series", () => {
    const a = series(days(80), wave);
    const result = dailyReturnCorrelation(side(a), side(series(days(80), wave)));
    assert.equal(result.status === "ok" && result.coefficient, 1);
  });
  it("only pairs returns that span the same interval", () => {
    const a = series(days(5), (i) => [100, 110, 99, 120, 108][i]);
    // b has no bar on day 2, so its day-3 return spans days 1→3 and must not be paired.
    const bDates = days(5, [2]);
    const b = series(bDates, (i) => [50, 55, 60, 54][i]);
    const result = dailyReturnCorrelation(side(a), side(b), 1);
    assert.equal(result.status, "ok");
    assert.equal(result.status === "ok" && result.sessions, 2, "days 1 and 4 only (day 3 spans different intervals)");
  });
  it("refuses cross-market pairs, different bases, missing prices and short overlaps", () => {
    const a = series(days(80), wave);
    assert.equal(dailyReturnCorrelation(side(a, "TW"), side(a, "US")).status, "unavailable");
    assert.equal(dailyReturnCorrelation(side(a, "US", "raw"), side(a, "US", "split-adjusted")).status, "unavailable");
    assert.equal(dailyReturnCorrelation(side(a, "US", null), side(a, "US", "raw")).status, "unavailable");
    assert.equal(dailyReturnCorrelation(side(series(days(30), wave)), side(series(days(30), wave))).status, "unavailable");
  });
  it("refuses a flat series", () => {
    const result = dailyReturnCorrelation(side(series(days(80), wave)), side(series(days(80), () => 50)));
    assert.equal(result.status, "unavailable");
  });
});

describe("issuer identity", () => {
  it("share classes of one company are the same issuer", () => {
    assert.ok(sameIssuer("wikidata:Q14289857", "wikidata:Q14289857"));
    assert.ok(!sameIssuer("tw:2330", "wikidata:Q713418"));
  });
});
