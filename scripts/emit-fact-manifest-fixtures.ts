/**
 * Publishes the `fact-manifest/v1` conformance fixtures for contract release
 * v0.1.0 (order 5).
 *
 * READ THIS BEFORE CITING ANYTHING THIS SCRIPT PRODUCES.
 *
 * Every input below is SYNTHETIC. This machine's `data/panshi-market.db` is an
 * empty database (`companies` / `daily_prices` / `ingest_log` row counts are all
 * zero) and the upstream quote host is unreachable from here, so no real trading
 * day can be sealed. The selections, the ingest-ledger rows and the producer
 * identity are all written by hand in this file; the ledger is INJECTED via
 * `ingestDayLookup`, so the real market database is never read.
 *
 * What that means, precisely:
 *
 *  - These fixtures are a CONFORMANCE artifact: they pin the shape, the
 *    canonicalisation and the digest arithmetic of `fact-manifest/v1` so a
 *    pinned consumer can prove its verifier agrees with the producer's emitter.
 *  - They are NOT evidence that a real trading day has been sealed end to end.
 *    The research note's third acceptance condition
 *    (`PANSHI-RESEARCH-x-GAME-CONNECTION-2026-07-23.md:230`) remains UNMET; see
 *    `contracts/fact-manifest/README.md`.
 *  - The `provenanceClass: "real_fact"` field inside each sealed bundle is a
 *    CONTRACT CONSTANT describing the class of datum the field is reserved for.
 *    In these fixtures the underlying datum is synthetic, so that field value
 *    must never be read as a provenance claim about these files.
 *
 * The output is deliberately immutable: `emitFactManifest()` writes with
 * `flag: "wx"` and mode `0444`, so re-running this script over an existing
 * release refuses rather than rewriting history. To cut a NEW release, add a new
 * `contracts/fact-manifest/fixtures/v<x.y.z>/` directory and a CHANGELOG entry —
 * do not edit a published one.
 *
 * Usage: npm run fixtures:fact-manifest
 */

import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { PriceHistory } from "@/lib/company-data";
import type { InquiryStudy } from "@/lib/inquiry-types";
import type { IngestDayRecord, Market } from "@/lib/market-db";
import {
  FactManifestSealRefusedError,
  emitFactManifest,
  type CompanyStaticLongitudeFact,
  type EmitFactManifestOptions,
  type IngestDayLookup,
  type ProducerIdentity,
} from "@/studio/fact-manifest";
import {
  EDITORIAL_CATEGORIES,
  EDITORIAL_CATEGORY_LABELS,
  type DailyFiveSelection,
  type DailySelectionItem,
  type DailyStockFacts,
  type EditorialCategory,
  type FiveItems,
  type SalienceMetric,
} from "@/studio/types";

/** The published fixture root for this contract release. */
export const FIXTURE_RELEASE = "v0.1.0";
export const FIXTURE_ROOT = fileURLToPath(
  new URL(`../contracts/fact-manifest/fixtures/${FIXTURE_RELEASE}`, import.meta.url),
);

/**
 * The producer identity used by every fixture. It carries `synthetic` in each
 * revision string so a grep over a consumer's mirror shows immediately that
 * these are not issued production identities. It deliberately avoids the
 * placeholder markers the emitter refuses (`unissued`, `placeholder`, `example`,
 * …): the point of a conformance fixture is to exercise the SEALING path, and a
 * placeholder identity is refused before any manifest exists.
 */
const PRODUCER: ProducerIdentity = {
  signatureKeyId: "panshi-conformance-synthetic-signing-2026-09",
  marketCalendarRevision: "twse.regular-session.synthetic-conformance.2026-09",
  finalityPolicyRevision: "panshi.finality-policy.synthetic-conformance.2026-09",
  clockAuthorityRevision: "panshi.clock-authority.synthetic-conformance.2026-09",
  rightsManifestId: "rights_panshi_conformance_synthetic_2026_09",
  licenseClass: "panshi.sealed-market-facts.tw.synthetic-conformance",
  rightsValidFrom: "2026-07-01T00:00:00Z",
  rightsValidUntil: "2027-07-01T00:00:00Z",
  permittedPurposes: ["sealed_world_state_ingest", "paper_outcome_settlement"],
  objectBaseUri: "https://panshi.nomadsustaintech.com/contracts/fact-manifest/fixtures/v0.1.0",
};

/** Same identity, open-ended licence — exercises the `rightsValidUntil: null` branch. */
const PRODUCER_OPEN_ENDED: ProducerIdentity = { ...PRODUCER, rightsValidUntil: null };

const SALIENCE_METRIC: Record<EditorialCategory, SalienceMetric> = {
  "market-move": "absolute-daily-change",
  "volume-anomaly": "volume-ratio-to-20-session-median",
  "dense-aspects": "active-aspect-count",
  "historical-divergence": "interquartile-spread",
  "today-history-contrast": "today-to-historical-median-gap",
};

/**
 * Ranking quantities that are present on the INPUT and must be structurally
 * unable to reach any sealed payload (gates 1 and 3). Distinctive values so a
 * consumer-side scan can prove they never crossed.
 */
const RANKING_ONLY_DAILY_MOVE = 4.9317;
const RANKING_ONLY_VOLUME_RATIO = 6.1289;
const RANKING_ONLY_SALIENCE = 7.321;

function syntheticStudy(sampleSize: number): InquiryStudy {
  return {
    matchMode: "exact",
    signature: "mars-square-saturn",
    configurationLabel: "火星四分土星",
    horizon: 20,
    status: "descriptive-only",
    statusLabel: "描述性樣本",
    minimumDescriptiveSample: 5,
    statistics: {
      sampleSize,
      positiveCount: Math.max(1, Math.floor(sampleSize / 2)),
      zeroCount: 0,
      medianReturn: 1.2,
      q1Return: -2.4,
      q3Return: 3.9,
      medianAdverseMove: -3.1,
      worstAdverseMove: -8.4,
    },
    cases: [],
  };
}

function syntheticCoverage(marketDate: string, sessions: number): PriceHistory["coverage"] {
  return {
    requestedMonths: 84,
    receivedMonths: 84,
    missingMonths: [],
    from: "2019-07-24",
    to: marketDate,
    sessions,
    complete: true,
    basis: "raw-unadjusted-close",
  };
}

type SyntheticSlot = {
  symbol: string;
  market: Market;
  close: number;
  sampleSize: number;
  sessions: number;
};

function syntheticFacts(marketDate: string, slot: SyntheticSlot): DailyStockFacts {
  return {
    date: marketDate,
    symbol: slot.symbol,
    shortName: `合成公司${slot.symbol}`,
    industry: "半導體業",
    market: slot.market,
    session: {
      date: marketDate,
      close: slot.close,
      // Present on the input, absent from every sealed payload — on purpose.
      dailyChangePercent: RANKING_ONLY_DAILY_MOVE,
      volumeRatio20SessionMedian: RANKING_ONLY_VOLUME_RATIO,
    },
    transits: [],
    study: syntheticStudy(slot.sampleSize),
    coverage: syntheticCoverage(marketDate, slot.sessions),
    appUrl: `https://panshi.nomadsustaintech.com/company/${slot.symbol}`,
  };
}

function syntheticSelection(marketDate: string, slots: FiveItems<SyntheticSlot>): DailyFiveSelection {
  const items = EDITORIAL_CATEGORIES.map((category, index): DailySelectionItem => {
    const slot = slots[index];
    return {
      category,
      categoryLabel: EDITORIAL_CATEGORY_LABELS[category],
      facts: syntheticFacts(marketDate, slot),
      salience: {
        metric: SALIENCE_METRIC[category],
        value: RANKING_ONLY_SALIENCE,
        summary: "合成固定顯著度（永不進入封存 payload）",
      },
    };
  });
  return {
    date: marketDate,
    policy: "neutral-editorial-salience",
    evidencePolicy: {
      studyMatch: "exact-active-configuration",
      activeStudyPrecedence: ["publishable-completeness", "sample-size", "orb", "signature"],
      minimumSampleSize: 5,
      requiresUpAndDownCases: true,
    },
    items: items as FiveItems<DailySelectionItem>,
    diversification: {
      recentSymbolsConsidered: [],
      precedence: ["recent-symbol", "signature", "industry", "category-salience", "symbol"],
    },
  };
}

/**
 * An injected ingest ledger. The real `getIngestDayRecord()` is never called, so
 * this script cannot accidentally seal anything derived from the (empty) local
 * market database.
 */
function syntheticLedger(worldPublishedAt: string, platformReceivedAt: string): IngestDayLookup {
  return (market: Market, date: string): IngestDayRecord => ({
    market,
    date,
    status: "ok",
    rowCount: 947,
    worldPublishedAt,
    platformReceivedAt,
    publishable: true,
    blockedReason: null,
  });
}

const TWSE_SLOTS: FiveItems<SyntheticSlot> = [
  { symbol: "2330", market: "TWSE", close: 101.5, sampleSize: 7, sessions: 1704 },
  { symbol: "2317", market: "TWSE", close: 88.25, sampleSize: 9, sessions: 1704 },
  { symbol: "2454", market: "TWSE", close: 640, sampleSize: 5, sessions: 1704 },
  { symbol: "2603", market: "TWSE", close: 42.05, sampleSize: 6, sessions: 1704 },
  { symbol: "1301", market: "TWSE", close: 55.9, sampleSize: 11, sessions: 1704 },
];

/** One TPEx slot, so the multi-market ledger path is covered by a fixture too. */
const MIXED_SLOTS: FiveItems<SyntheticSlot> = [
  { symbol: "2330", market: "TWSE", close: 100.5, sampleSize: 8, sessions: 1703 },
  { symbol: "2317", market: "TWSE", close: 87.1, sampleSize: 5, sessions: 1703 },
  { symbol: "6488", market: "TPEx", close: 512, sampleSize: 6, sessions: 1703 },
  { symbol: "2603", market: "TWSE", close: 41.8, sampleSize: 7, sessions: 1703 },
  { symbol: "1301", market: "TWSE", close: 55.1, sampleSize: 12, sessions: 1703 },
];

const NATAL_2330: CompanyStaticLongitudeFact = {
  symbol: "2330",
  natalEpochDate: "1994-09-05",
  longitudesDegrees: { Sun: 162.41, Saturn: 350.02 },
  sourceRevision: "twse.company-registry.synthetic-conformance.2026-09",
  rightsScope: "public-listing-record",
  worldPublishedAt: "1994-09-05T01:00:00Z",
  platformReceivedAt: "2026-07-20T00:00:00Z",
  observedAt: "2026-07-20T00:00:00Z",
};

const NATAL_2317: CompanyStaticLongitudeFact = {
  ...NATAL_2330,
  symbol: "2317",
  natalEpochDate: "1991-06-18",
  longitudesDegrees: { Sun: 86.72, Moon: 12.4, Jupiter: 128.9 },
  worldPublishedAt: "1991-06-18T01:00:00Z",
};

export type FixtureCase = {
  /** Directory name under the release root (equals `marketDateTaipei`). */
  id: string;
  /** What this fixture exists to pin. Copied verbatim into the fixtures README. */
  covers: string;
  options: EmitFactManifestOptions;
};

/**
 * Four synthetic market days, five sealed manifests. Each case pins a distinct
 * branch of the contract rather than repeating the same shape.
 */
export function fixtureCases(outputRoot: string = FIXTURE_ROOT): FixtureCase[] {
  const full: EmitFactManifestOptions = {
    outputRoot,
    selection: syntheticSelection("2026-07-24", TWSE_SLOTS),
    producer: PRODUCER,
    sealedAt: "2026-07-24T12:00:00Z",
    evidenceCutoffAt: "2026-07-24T10:00:00Z",
    symbolicFacts: [NATAL_2330, NATAL_2317],
    ingestDayLookup: syntheticLedger("2026-07-24T05:30:00Z", "2026-07-24T06:05:00Z"),
  };

  const interactionOnly: EmitFactManifestOptions = {
    outputRoot,
    selection: syntheticSelection("2026-07-23", TWSE_SLOTS),
    producer: PRODUCER,
    sealedAt: "2026-07-23T12:00:00Z",
    evidenceCutoffAt: "2026-07-23T10:00:00Z",
    symbolicFacts: [NATAL_2330],
    releaseOutcomeEvidence: false,
    ingestDayLookup: syntheticLedger("2026-07-23T05:30:00Z", "2026-07-23T06:05:00Z"),
  };

  const correctionBase: EmitFactManifestOptions = {
    outputRoot,
    selection: syntheticSelection("2026-07-22", MIXED_SLOTS),
    producer: PRODUCER,
    sealedAt: "2026-07-22T12:00:00Z",
    evidenceCutoffAt: "2026-07-22T10:00:00Z",
    symbolicFacts: [NATAL_2330],
    ingestDayLookup: syntheticLedger("2026-07-22T05:30:00Z", "2026-07-22T06:05:00Z"),
  };

  const openEndedRights: EmitFactManifestOptions = {
    outputRoot,
    selection: syntheticSelection("2026-07-21", TWSE_SLOTS),
    producer: PRODUCER_OPEN_ENDED,
    sealedAt: "2026-07-21T12:00:00Z",
    evidenceCutoffAt: "2026-07-21T10:00:00Z",
    // No symbolic facts at all: the chart contributes nothing to this release.
    ingestDayLookup: syntheticLedger("2026-07-21T05:30:00Z", "2026-07-21T06:05:00Z"),
  };

  return [
    {
      id: "2026-07-24",
      covers:
        "full release — interaction + outcome allowlists, two company static-longitude facts, bounded rights window",
      options: full,
    },
    {
      id: "2026-07-23",
      covers:
        "interaction-only release — outcomeEvidenceRevisionIds is [] and outcomeEvidenceSetDigest is the empty-set digest",
      options: interactionOnly,
    },
    {
      id: "2026-07-22",
      covers: "multi-market day (TWSE + TPEx) sealed as revision 1, then superseded by a revision 2 correction",
      options: correctionBase,
    },
    {
      id: "2026-07-21",
      covers: "no symbolic facts at all, and an open-ended licence (rightsValidUntil: null)",
      options: openEndedRights,
    },
  ];
}

/** Emits every fixture. Returns the written paths in emission order. */
export function emitFixtures(outputRoot: string = FIXTURE_ROOT): string[] {
  mkdirSync(outputRoot, { recursive: true });
  const written: string[] = [];
  let correctionTarget: string | null = null;

  for (const fixture of fixtureCases(outputRoot)) {
    const emitted = emitFactManifest(fixture.options);
    written.push(emitted.bundlePath, emitted.manifestPath);
    if (fixture.id === "2026-07-22") {
      correctionTarget = emitted.envelope.manifestId;
      const correction = emitFactManifest({
        ...fixture.options,
        revision: 2,
        supersedesManifestId: correctionTarget,
        // A correction is a NEW seal at a later instant; the evidence cutoff is
        // unchanged, so the same facts stay knowable.
        sealedAt: "2026-07-22T18:00:00Z",
      });
      written.push(correction.bundlePath, correction.manifestPath);
    }
  }
  return written;
}

const invokedDirectly =
  process.argv[1] !== undefined && process.argv[1].endsWith("emit-fact-manifest-fixtures.ts");

if (invokedDirectly) {
  try {
    for (const path of emitFixtures()) {
      process.stdout.write(`${path}\n`);
    }
  } catch (error) {
    if (error instanceof FactManifestSealRefusedError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    } else {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exitCode = 1;
    }
  }
}
