import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  buildHistoricalTransitEpisodes,
  buildNatalChart,
  buildTransitEvents,
  buildTransitSnapshot,
  buildUpcomingTransitEvents,
  type PriceBar,
} from "../lib/astrology.ts";
import { NEW_YORK_CLOCK, TAIPEI_CLOCK, marketLocalDate, marketMoment } from "../lib/zoned-time.ts";

type Golden = {
  syntheticBars: { first: string; last: string; count: number };
  companies: Record<string, Record<string, unknown> & { established: string; listing: string }>;
};

const golden = JSON.parse(readFileSync(new URL("./fixtures/tw-astrology-golden.json", import.meta.url), "utf8")) as Golden;

// Same synthetic bars the golden was generated with (not market data).
function syntheticBars(): PriceBar[] {
  const bars: PriceBar[] = [];
  for (let t = Date.UTC(2024, 0, 2); t <= Date.UTC(2025, 5, 30); t += 86_400_000) {
    const d = new Date(t);
    const weekday = d.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    const i = bars.length;
    const close = Number((100 + 10 * Math.sin(i / 17) + i * 0.05).toFixed(2));
    bars.push({ date: d.toISOString().slice(0, 10), open: close, high: close + 1, low: close - 1, close, volume: 1000 + i });
  }
  return bars;
}

describe("Taiwan charts are unchanged by the market-clock refactor", () => {
  const bars = syntheticBars();
  it("rebuilds the same synthetic bars as the golden", () => {
    assert.equal(bars.length, golden.syntheticBars.count);
    assert.equal(bars[0].date, golden.syntheticBars.first);
    assert.equal(bars.at(-1)!.date, golden.syntheticBars.last);
  });

  for (const [symbol, expected] of Object.entries(golden.companies)) {
    it(`${symbol}: natal, events, upcoming, snapshot and episodes match origin/main`, () => {
      const estNatal = buildNatalChart(expected.established, 12).filter((planet) => planet.body !== "Moon");
      const lstNatal = buildNatalChart(expected.listing, 9);
      assert.deepEqual(estNatal, expected.estNatal);
      assert.deepEqual(lstNatal, expected.lstNatal);
      assert.deepEqual(buildTransitEvents(estNatal, bars), expected.estEvents);
      assert.deepEqual(buildTransitEvents(lstNatal, bars), expected.lstEvents);
      assert.deepEqual(buildUpcomingTransitEvents(estNatal, "2025-06-30"), expected.estUpcoming);
      assert.deepEqual(buildUpcomingTransitEvents(lstNatal, "2025-06-30"), expected.lstUpcoming);
      assert.deepEqual(buildTransitSnapshot(lstNatal, "2025-03-14"), expected.lstSnapshot);
      assert.deepEqual(buildHistoricalTransitEpisodes(lstNatal, bars), expected.lstEpisodes);
    });
  }

  it("passing the Taipei clock explicitly gives the same answer as the default", () => {
    assert.deepEqual(buildNatalChart("1987-02-21", 12, TAIPEI_CLOCK), buildNatalChart("1987-02-21", 12));
  });
});

describe("New York clock follows daylight saving time", () => {
  it("09:30 in January is 14:30 UTC (EST)", () => {
    assert.equal(marketMoment("2025-01-15", 9, 30, NEW_YORK_CLOCK).toISOString(), "2025-01-15T14:30:00.000Z");
  });
  it("09:30 in July is 13:30 UTC (EDT)", () => {
    assert.equal(marketMoment("2025-07-15", 9, 30, NEW_YORK_CLOCK).toISOString(), "2025-07-15T13:30:00.000Z");
  });
  it("the day the clocks change resolves to the new offset", () => {
    assert.equal(marketMoment("2025-03-09", 9, 30, NEW_YORK_CLOCK).toISOString(), "2025-03-09T13:30:00.000Z");
    assert.equal(marketMoment("2025-11-02", 9, 30, NEW_YORK_CLOCK).toISOString(), "2025-11-02T14:30:00.000Z");
  });
  it("historical US rules apply (1980 DST ended 26 October)", () => {
    assert.equal(marketMoment("1980-12-12", 9, 30, NEW_YORK_CLOCK).toISOString(), "1980-12-12T14:30:00.000Z");
    assert.equal(marketMoment("1980-10-20", 9, 30, NEW_YORK_CLOCK).toISOString(), "1980-10-20T13:30:00.000Z");
  });
  it("local date of an instant is the market's calendar date", () => {
    assert.equal(marketLocalDate(new Date("2025-01-16T03:00:00Z"), NEW_YORK_CLOCK), "2025-01-15");
    assert.equal(marketLocalDate(new Date("2025-01-15T17:00:00Z"), TAIPEI_CLOCK), "2025-01-16");
  });
  it("rejects dates that do not exist", () => {
    assert.throws(() => marketMoment("2025-02-30", 9, 30, NEW_YORK_CLOCK), /日期不存在/);
    assert.throws(() => marketMoment("2025-02-30", 9, 0, TAIPEI_CLOCK), /日期不存在/);
  });
  it("upcoming windows across a daylight-saving change are sampled at each day's local 09:30", () => {
    const natal = buildNatalChart("1980-12-12", 9, NEW_YORK_CLOCK, 30);
    const events = buildUpcomingTransitEvents(natal, "2025-02-20", 120, NEW_YORK_CLOCK, Number.POSITIVE_INFINITY);
    const afterChange = events.filter((event) => event.date > "2025-03-09");
    assert.ok(afterChange.length > 0, "the window must cross the 2025-03-09 change");
    for (const event of events) {
      const sameDay = buildTransitSnapshot(natal, event.date, 1, NEW_YORK_CLOCK)
        .find((configuration) => configuration.signature === `${event.transitBody}-${event.aspect}-${event.natalBody}`);
      assert.ok(sameDay, `${event.id} must be visible at that day's session`);
      assert.equal(event.transitLongitude, sameDay.transitLongitude, `${event.id} sampled at the wrong instant`);
    }
  });
  it("a New York chart differs from a Taipei chart for the same wall time", () => {
    const ny = buildNatalChart("1980-12-12", 9, NEW_YORK_CLOCK, 30);
    const tw = buildNatalChart("1980-12-12", 9, TAIPEI_CLOCK, 30);
    const moonNy = ny.find((planet) => planet.body === "Moon")!.longitude;
    const moonTw = tw.find((planet) => planet.body === "Moon")!.longitude;
    assert.ok(Math.abs(moonNy - moonTw) > 5, "the Moon moves ~0.5°/h; 13 hours apart must show");
  });
});
