/**
 * Producer emit pipeline tests (order 4).
 *
 * The market database on this machine is EMPTY and the upstream data host is
 * unreachable, so no real trading day can be sealed here. Every test below runs
 * on a fixture `DailyFiveSelection` plus synthetic evidence and an injected
 * ingest ledger. That limitation is recorded in
 * `contracts/fact-manifest/README.md`; nothing here should be read as evidence
 * that a real trading day has been sealed end to end.
 *
 * Each of the five order-4 gates has at least one NEGATIVE test that pushes a
 * forbidden shape through the real gate function and asserts the refusal names
 * the offending field.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import type { PriceHistory } from "@/lib/company-data";
import type { InquiryStudy } from "@/lib/inquiry-types";
import type { IngestDayRecord, Market } from "@/lib/market-db";
import {
  DEFAULT_DAILY_FACTS_ROOT,
  EMPTY_SET_DIGEST,
  FactManifestSealRefusedError,
  assertBundleSurfaceIsFactOnly,
  buildFactManifest,
  canonicalizeJcs,
  computeManifestHash,
  computeSetDigest,
  emitFactManifest,
  factManifestSchema,
  jcsDigest,
  validateEnvelopeAgainstSchema,
  type EmitFactManifestOptions,
  type CompanyStaticLongitudeFact,
  type FactBundle,
  type JsonValue,
  type ProducerIdentity,
  type SealRefusalCode,
} from "@/studio/fact-manifest";
import type {
  DailyFiveSelection,
  DailySelectionItem,
  DailyStockFacts,
  EditorialCategory,
  FiveItems,
  SalienceMetric,
} from "@/studio/types";
import { EDITORIAL_CATEGORIES, EDITORIAL_CATEGORY_LABELS } from "@/studio/types";

const MARKET_DATE = "2026-07-24";
const SESSION_CLOSE = "2026-07-24T05:30:00Z"; // 13:30 Asia/Taipei
const PLATFORM_RECEIVED = "2026-07-24T06:05:00Z";
const EVIDENCE_CUTOFF = "2026-07-24T10:00:00Z";
const SEALED_AT = "2026-07-24T12:00:00Z";

/** Distinctive values that must never reach the sealed payload (gates 1 and 3). */
const FORBIDDEN_SALIENCE_VALUE = 7.321;
const FORBIDDEN_DAILY_MOVE = 4.9317;
const FORBIDDEN_VOLUME_RATIO = 6.1289;

const SOURCE_PATH = fileURLToPath(new URL("../fact-manifest.ts", import.meta.url));

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

function fixtureStudy(overrides: Partial<InquiryStudy> = {}): InquiryStudy {
  const statistics: InquiryStudy["statistics"] = {
    sampleSize: 7,
    positiveCount: 4,
    zeroCount: 0,
    medianReturn: 1.2,
    q1Return: -2.4,
    q3Return: 3.9,
    medianAdverseMove: -3.1,
    worstAdverseMove: -8.4,
    ...(overrides.statistics ?? {}),
  };
  return {
    matchMode: "exact",
    signature: "mars-square-saturn",
    configurationLabel: "火星四分土星",
    horizon: 20,
    status: "descriptive-only",
    statusLabel: "描述性樣本",
    minimumDescriptiveSample: 5,
    cases: [],
    ...overrides,
    statistics,
  };
}

function fixtureCoverage(overrides: Partial<PriceHistory["coverage"]> = {}): PriceHistory["coverage"] {
  return {
    requestedMonths: 84,
    receivedMonths: 84,
    missingMonths: [],
    from: "2019-07-24",
    to: MARKET_DATE,
    sessions: 1704,
    complete: true,
    basis: "raw-unadjusted-close",
    ...overrides,
  };
}

const SALIENCE_METRIC: Record<EditorialCategory, SalienceMetric> = {
  "market-move": "absolute-daily-change",
  "volume-anomaly": "volume-ratio-to-20-session-median",
  "dense-aspects": "active-aspect-count",
  "historical-divergence": "interquartile-spread",
  "today-history-contrast": "today-to-historical-median-gap",
};

function fixtureFacts(symbol: string, overrides: Partial<DailyStockFacts> = {}): DailyStockFacts {
  return {
    date: MARKET_DATE,
    symbol,
    shortName: `公司${symbol}`,
    industry: "半導體業",
    market: "TWSE",
    session: {
      date: MARKET_DATE,
      close: 101.5,
      // Deliberately present on the INPUT and deliberately absent from the
      // sealed payload: a daily move is a return ranking, not a sealed fact.
      dailyChangePercent: FORBIDDEN_DAILY_MOVE,
      volumeRatio20SessionMedian: FORBIDDEN_VOLUME_RATIO,
    },
    transits: [],
    study: fixtureStudy(),
    coverage: fixtureCoverage(),
    appUrl: `https://panshi.nomadsustaintech.com/company/${symbol}`,
    ...overrides,
  };
}

function fixtureItem(category: EditorialCategory, symbol: string, facts?: Partial<DailyStockFacts>): DailySelectionItem {
  return {
    category,
    categoryLabel: EDITORIAL_CATEGORY_LABELS[category],
    facts: fixtureFacts(symbol, facts),
    salience: {
      metric: SALIENCE_METRIC[category],
      value: FORBIDDEN_SALIENCE_VALUE,
      summary: "固定測試用顯著度",
    },
  };
}

const FIXTURE_SYMBOLS = ["2330", "2317", "2454", "2603", "1301"] as const;

function fixtureSelection(mutate?: (items: DailySelectionItem[]) => void): DailyFiveSelection {
  const items = EDITORIAL_CATEGORIES.map((category, index) => fixtureItem(category, FIXTURE_SYMBOLS[index]));
  mutate?.(items);
  return {
    date: MARKET_DATE,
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

function fixtureLedger(overrides: Partial<IngestDayRecord> = {}) {
  return (market: Market, date: string): IngestDayRecord | null => ({
    market,
    date,
    status: "ok",
    rowCount: 947,
    worldPublishedAt: SESSION_CLOSE,
    platformReceivedAt: PLATFORM_RECEIVED,
    publishable: true,
    blockedReason: null,
    ...overrides,
  });
}

const PRODUCER: ProducerIdentity = {
  signatureKeyId: "panshi-producer-signing-2026-07",
  marketCalendarRevision: "twse.regular-session.2001-01-01",
  finalityPolicyRevision: "panshi.finality-policy.2026-07-24",
  clockAuthorityRevision: "panshi.clock-authority.2026-07-24",
  rightsManifestId: "rights_panshi_2026072401",
  licenseClass: "panshi.sealed-market-facts.tw",
  rightsValidFrom: "2026-07-24T00:00:00Z",
  rightsValidUntil: "2027-07-24T00:00:00Z",
  permittedPurposes: ["sealed_world_state_ingest", "paper_outcome_settlement"],
  objectBaseUri: "https://panshi.nomadsustaintech.com/contracts/daily-facts",
};

const SYMBOLIC_FACT: CompanyStaticLongitudeFact = {
  symbol: "2330",
  natalEpochDate: "1994-09-05",
  longitudesDegrees: { Sun: 162.41, Saturn: 350.02 },
  sourceRevision: "twse.company-registry.2026-07",
  rightsScope: "public-listing-record",
  worldPublishedAt: "1994-09-05T01:00:00Z",
  platformReceivedAt: "2026-07-20T00:00:00Z",
  observedAt: "2026-07-20T00:00:00Z",
};

function options(overrides: Partial<EmitFactManifestOptions> = {}): EmitFactManifestOptions {
  return {
    selection: fixtureSelection(),
    producer: PRODUCER,
    sealedAt: SEALED_AT,
    evidenceCutoffAt: EVIDENCE_CUTOFF,
    symbolicFacts: [SYMBOLIC_FACT],
    ingestDayLookup: fixtureLedger(),
    ...overrides,
  };
}

/** Runs a build that must be refused and returns the refusal for inspection. */
function refusalOf(overrides: Partial<EmitFactManifestOptions>): FactManifestSealRefusedError {
  try {
    buildFactManifest(options(overrides));
  } catch (error) {
    assert.ok(
      error instanceof FactManifestSealRefusedError,
      `expected a seal refusal, got ${(error as Error).message}`,
    );
    return error as FactManifestSealRefusedError;
  }
  throw new assert.AssertionError({ message: "expected the seal to be refused, but it succeeded" });
}

function refusalFrom(run: () => unknown): FactManifestSealRefusedError {
  try {
    run();
  } catch (error) {
    assert.ok(
      error instanceof FactManifestSealRefusedError,
      `expected a seal refusal, got ${(error as Error).message}`,
    );
    return error as FactManifestSealRefusedError;
  }
  throw new assert.AssertionError({ message: "expected a refusal, but the call succeeded" });
}

function assertRefusal(error: FactManifestSealRefusedError, code: SealRefusalCode, mentions: string) {
  assert.equal(error.code, code, `expected refusal code ${code}, got ${error.code} (${error.message})`);
  assert.ok(
    error.message.includes(mentions) || error.subject.includes(mentions),
    `refusal should name "${mentions}"; got: ${error.message}`,
  );
}

const cloneBundle = (bundle: FactBundle): FactBundle => JSON.parse(JSON.stringify(bundle)) as FactBundle;

/* ------------------------------------------------------------------ *
 * Happy path
 * ------------------------------------------------------------------ */

test("happy path: the sealed envelope conforms to contracts/fact-manifest/schema.json", () => {
  const { envelope } = buildFactManifest(options());
  assert.deepEqual(validateEnvelopeAgainstSchema(envelope), []);
  assert.equal(envelope.contractVersion, "fact-manifest/v1");
  assert.equal(envelope.modeDomain, "historical");
  assert.equal(envelope.jurisdiction, "TW");
  assert.equal(envelope.marketDateTaipei, MARKET_DATE);
  assert.equal(envelope.interactionCutoffAt, SESSION_CLOSE);
  assert.equal(envelope.evidenceCutoffAt, EVIDENCE_CUTOFF);
});

test("happy path: both allowlists are physically separate and carry the expected revisions", () => {
  const { envelope, bundle } = buildFactManifest(options());
  // 5 settlements + 5 category tags + 1 static longitude fact.
  assert.equal(envelope.interactionFactRevisionIds.length, 11);
  assert.equal(envelope.outcomeEvidenceRevisionIds.length, 5);
  const overlap = envelope.interactionFactRevisionIds.filter((id) =>
    envelope.outcomeEvidenceRevisionIds.includes(id),
  );
  assert.deepEqual(overlap, []);
  assert.equal(bundle.revisions.length, 16);
  for (const id of [...envelope.interactionFactRevisionIds, ...envelope.outcomeEvidenceRevisionIds]) {
    assert.ok(
      bundle.revisions.some((revision) => revision.factRevisionId === id),
      `${id} must resolve inside the sealed bundle`,
    );
  }
});

test("happy path: manifestHash recomputes, excluding only itself and covering objectHash", () => {
  const { envelope, bundle } = buildFactManifest(options());
  assert.equal(computeManifestHash(envelope as unknown as Record<string, JsonValue>), envelope.manifestHash);
  assert.equal(jcsDigest(bundle as unknown as JsonValue), envelope.objectHash);
  assert.equal(computeSetDigest(envelope.interactionFactRevisionIds), envelope.interactionFactSetDigest);
  assert.equal(computeSetDigest(envelope.outcomeEvidenceRevisionIds), envelope.outcomeEvidenceSetDigest);

  // objectHash is inside the hashed bytes: swapping the bundle AND its hash
  // together still breaks manifestHash.
  const substituted = { ...envelope, objectHash: `sha256:${"0".repeat(64)}` } as unknown as Record<string, JsonValue>;
  assert.notEqual(computeManifestHash(substituted), envelope.manifestHash);
});

test("changing one evidence timestamp changes objectHash and therefore manifestHash", () => {
  const baseline = buildFactManifest(options());
  const shifted = buildFactManifest(
    options({ ingestDayLookup: fixtureLedger({ platformReceivedAt: "2026-07-24T06:06:00Z" }) }),
  );
  // Only an evidence time inside the bundle moved; every envelope time is equal.
  assert.equal(shifted.envelope.sealedAt, baseline.envelope.sealedAt);
  assert.equal(shifted.envelope.evidenceCutoffAt, baseline.envelope.evidenceCutoffAt);
  assert.equal(shifted.envelope.interactionCutoffAt, baseline.envelope.interactionCutoffAt);
  assert.notEqual(shifted.envelope.objectHash, baseline.envelope.objectHash);
  assert.notEqual(shifted.envelope.manifestHash, baseline.envelope.manifestHash);
});

test("the build is deterministic: the same inputs seal to the same hashes", () => {
  const first = buildFactManifest(options());
  const second = buildFactManifest(options());
  assert.equal(first.envelope.manifestId, second.envelope.manifestId);
  assert.equal(first.envelope.manifestHash, second.envelope.manifestHash);
  assert.equal(first.envelope.objectHash, second.envelope.objectHash);
});

test("an interaction-only release seals the empty outcome allowlist to the empty-set digest", () => {
  const { envelope } = buildFactManifest(options({ releaseOutcomeEvidence: false }));
  assert.deepEqual(envelope.outcomeEvidenceRevisionIds, []);
  assert.equal(envelope.outcomeEvidenceSetDigest, EMPTY_SET_DIGEST);
  assert.equal(EMPTY_SET_DIGEST, `sha256:${createHash("sha256").update("").digest("hex")}`);
  assert.deepEqual(validateEnvelopeAgainstSchema(envelope), []);
});

/* ------------------------------------------------------------------ *
 * Gate 1 — no direction / target price / probability / ranking
 * ------------------------------------------------------------------ */

test("gate 1: a direction field injected into a settlement payload is refused BY NAME", () => {
  const { bundle } = buildFactManifest(options());
  const tampered = cloneBundle(bundle);
  const settlement = tampered.revisions.find((revision) => revision.factClass === "session_settlement");
  assert.ok(settlement);
  settlement.payload.direction = "up";
  assertRefusal(
    refusalFrom(() => assertBundleSurfaceIsFactOnly(tampered)),
    "forbidden-fact-surface",
    "direction",
  );
});

test("gate 1: a target price / probability field is refused BY NAME", () => {
  const { bundle } = buildFactManifest(options());
  for (const key of ["targetPrice", "upProbability", "winRate", "modelConfidence"]) {
    const tampered = cloneBundle(bundle);
    const settlement = tampered.revisions.find((revision) => revision.factClass === "session_settlement");
    assert.ok(settlement);
    settlement.payload[key] = 1;
    assertRefusal(refusalFrom(() => assertBundleSurfaceIsFactOnly(tampered)), "forbidden-fact-surface", key);
  }
});

test("gate 1: banned trading vocabulary in a string value is refused", () => {
  const { bundle } = buildFactManifest(options());
  const tampered = cloneBundle(bundle);
  const tag = tampered.revisions.find((revision) => revision.factClass === "editorial_category_tag");
  assert.ok(tag);
  tag.payload.editorialCategory = "目標價偏多";
  assertRefusal(refusalFrom(() => assertBundleSurfaceIsFactOnly(tampered)), "forbidden-fact-surface", "目標價");
});

test("gate 1: banned vocabulary in a revision's METADATA, not only its payload, is refused", () => {
  const { bundle } = buildFactManifest(options());
  // The bypass an order-4 review found: `sourceRevision` and `rightsScope` are
  // sealed bytes too, and a scan restricted to `payload` never reads them.
  for (const field of ["rightsScope", "sourceRevision"] as const) {
    const tampered = cloneBundle(bundle);
    const settlement = tampered.revisions.find((revision) => revision.factClass === "session_settlement");
    assert.ok(settlement);
    settlement[field] = "bullish-target-price-feed";
    const error = refusalFrom(() => assertBundleSurfaceIsFactOnly(tampered));
    assertRefusal(error, "forbidden-fact-surface", field);
    assert.ok(error.message.includes("bullish"), `the refusal names the banned vocabulary; got: ${error.message}`);
  }
});

test("gate 1: the securityDirectionWeight attestation is pinned to zero and tamper-proof", () => {
  const { bundle } = buildFactManifest(options());
  assert.equal(bundle.attestations.securityDirectionWeight, 0);
  const tampered = cloneBundle(bundle);
  (tampered.attestations as unknown as Record<string, unknown>).securityDirectionWeight = 1;
  assertRefusal(
    refusalFrom(() => assertBundleSurfaceIsFactOnly(tampered)),
    "attestation-tampered",
    "securityDirectionWeight",
  );
});

test("gate 1: no return / ranking field from DailyStockFacts reaches the sealed bytes", () => {
  const { bundle, envelope } = buildFactManifest(options());
  const sealedText = `${canonicalizeJcs(bundle as unknown as JsonValue)}${canonicalizeJcs(
    envelope as unknown as JsonValue,
  )}`;
  for (const banned of [
    "dailyChangePercent",
    "volumeRatio20SessionMedian",
    "categoryScore",
    "salience",
    "medianReturn",
    "q1Return",
    "q3Return",
    "worstAdverseMove",
    "direction",
    "targetPrice",
  ]) {
    assert.ok(!sealedText.includes(banned), `${banned} must never appear in a sealed release`);
  }
  for (const [label, value] of [
    ["salience value", FORBIDDEN_SALIENCE_VALUE],
    ["daily move", FORBIDDEN_DAILY_MOVE],
    ["volume ratio", FORBIDDEN_VOLUME_RATIO],
  ] as const) {
    assert.ok(!sealedText.includes(String(value)), `the ${label} must not be sealed`);
  }
});

/* ------------------------------------------------------------------ *
 * Gate 2 — chart data is company static longitude only
 * ------------------------------------------------------------------ */

test("gate 2: only the seven classical bodies' static longitudes cross", () => {
  const { bundle } = buildFactManifest(options());
  const natal = bundle.revisions.find((revision) => revision.factClass === "company_static_longitude");
  assert.ok(natal);
  assert.deepEqual(Object.keys(natal.payload).sort(), ["longitudesDegrees", "natalEpochDate", "symbol"]);
  assert.deepEqual(natal.payload.longitudesDegrees, { Sun: 162.41, Saturn: 350.02 });
});

test("gate 2: a non-classical body (or a smuggled direction key) in the longitudes is refused BY NAME", () => {
  const smuggled = refusalOf({
    symbolicFacts: [{ ...SYMBOLIC_FACT, longitudesDegrees: { Sun: 162.41, direction: 1 } }],
  });
  assertRefusal(smuggled, "symbolic-fact-invalid", "direction");

  const chiron = refusalOf({
    symbolicFacts: [{ ...SYMBOLIC_FACT, longitudesDegrees: { Sun: 162.41, Chiron: 12 } }],
  });
  assertRefusal(chiron, "symbolic-fact-invalid", "Chiron");
});

test("gate 2: a motif or aspect judgement can never be attached to a chart fact", () => {
  const { bundle } = buildFactManifest(options());
  for (const key of ["motif", "aspects", "orb", "tone"]) {
    const tampered = cloneBundle(bundle);
    const natal = tampered.revisions.find((revision) => revision.factClass === "company_static_longitude");
    assert.ok(natal);
    natal.payload[key] = "anything";
    assertRefusal(refusalFrom(() => assertBundleSurfaceIsFactOnly(tampered)), "forbidden-fact-surface", key);
  }
});

test("gate 2: an out-of-range longitude is refused rather than normalised", () => {
  const error = refusalOf({ symbolicFacts: [{ ...SYMBOLIC_FACT, longitudesDegrees: { Sun: 361 } }] });
  assertRefusal(error, "symbolic-fact-invalid", "Sun");
});

/* ------------------------------------------------------------------ *
 * Gate 3 — the five categories cross as a tag only
 * ------------------------------------------------------------------ */

test("gate 3: a category tag payload carries the tag and nothing else", () => {
  const { bundle } = buildFactManifest(options());
  const tags = bundle.revisions.filter((revision) => revision.factClass === "editorial_category_tag");
  assert.equal(tags.length, 5);
  assert.deepEqual(
    tags.map((tag) => tag.payload.editorialCategory).sort(),
    [...EDITORIAL_CATEGORIES].sort(),
  );
  for (const tag of tags) {
    assert.deepEqual(Object.keys(tag.payload).sort(), ["editorialCategory", "symbol"]);
    for (const value of Object.values(tag.payload)) {
      assert.equal(typeof value, "string", "a tag payload holds no numeric score");
    }
  }
});

test("gate 3: a categoryScore (or any salience number) attached to a tag is refused BY NAME", () => {
  const { bundle } = buildFactManifest(options());
  for (const key of ["categoryScore", "salienceValue", "rankScore"]) {
    const tampered = cloneBundle(bundle);
    const tag = tampered.revisions.find((revision) => revision.factClass === "editorial_category_tag");
    assert.ok(tag);
    tag.payload[key] = FORBIDDEN_SALIENCE_VALUE;
    assertRefusal(refusalFrom(() => assertBundleSurfaceIsFactOnly(tampered)), "forbidden-fact-surface", key);
  }
});

test("gate 3: a tag VALUE outside the five categories is refused even when it dodges the denylist", () => {
  const { bundle } = buildFactManifest(options());
  const tampered = cloneBundle(bundle);
  const tag = tampered.revisions.find((revision) => revision.factClass === "editorial_category_tag");
  assert.ok(tag);
  // The bypass an order-4 review found: an authored motif verdict that matches
  // no banned key fragment and no banned word, sitting in the tag slot. The key
  // allowlist passes it; only the value domain can refuse it.
  tag.payload.editorialCategory = "motif_saturn_square_verdict";
  const error = refusalFrom(() => assertBundleSurfaceIsFactOnly(tampered));
  assertRefusal(error, "forbidden-fact-surface", "motif_saturn_square_verdict");
  assert.ok(
    error.subject.endsWith(".payload.editorialCategory"),
    `the refusal names the offending field; got ${error.subject}`,
  );
});

/* ------------------------------------------------------------------ *
 * Gate 4 — evidence below threshold is never padded
 * ------------------------------------------------------------------ */

test("gate 4: a D+20 sample below five refuses the seal", () => {
  const selection = fixtureSelection((items) => {
    items[2].facts.study = fixtureStudy({ statistics: { ...fixtureStudy().statistics, sampleSize: 4 } });
  });
  const error = refusalOf({ selection });
  assertRefusal(error, "study-sample-below-minimum", "sampleSize");
  assert.ok(error.message.includes("4"), "the refusal states the sample it actually found");
});

test("gate 4: a missing study refuses the seal instead of sealing four slots", () => {
  const selection = fixtureSelection((items) => {
    items[0].facts.study = null;
  });
  assertRefusal(refusalOf({ selection }), "study-missing", "study");
});

test("gate 4: a study on the wrong horizon is refused", () => {
  const selection = fixtureSelection((items) => {
    items[1].facts.study = fixtureStudy({ horizon: 5 });
  });
  assertRefusal(refusalOf({ selection }), "study-horizon-mismatch", "horizon");
});

test("gate 4: insufficient price coverage refuses the seal", () => {
  const missingMonths = fixtureSelection((items) => {
    items[3].facts.coverage = fixtureCoverage({ missingMonths: ["2021-03"], complete: false });
  });
  assertRefusal(refusalOf({ selection: missingMonths }), "coverage-insufficient", "2021-03");

  const shortWindow = fixtureSelection((items) => {
    items[3].facts.coverage = fixtureCoverage({ receivedMonths: 12, complete: false });
  });
  assertRefusal(refusalOf({ selection: shortWindow }), "coverage-insufficient", "coverage");

  const wrongBasis = fixtureSelection((items) => {
    items[3].facts.coverage = fixtureCoverage({ basis: "adjusted-close" as "raw-unadjusted-close" });
  });
  assertRefusal(refusalOf({ selection: wrongBasis }), "coverage-insufficient", "adjusted-close");
});

test("gate 4: coverage the source marked incomplete is refused even with no missing months", () => {
  // The bypass an order-4 review found: every threshold above is satisfied and
  // `missingMonths` is empty, yet the coverage block declares itself incomplete.
  // lib/market-data.ts keeps the two in step today; a caller assembling its own
  // coverage block does not have to, so `complete` is read directly.
  const selection = fixtureSelection((items) => {
    items[3].facts.coverage = fixtureCoverage({ complete: false, missingMonths: [] });
  });
  const error = refusalOf({ selection });
  assertRefusal(error, "coverage-incomplete", "complete");
  assert.ok(
    error.subject.endsWith(".facts.coverage.complete"),
    `the refusal points at the completeness flag itself; got ${error.subject}`,
  );
});

test("gate 4: a missing world_published_at refuses the seal (fail closed, never inferred)", () => {
  const error = refusalOf({
    ingestDayLookup: fixtureLedger({
      worldPublishedAt: null,
      publishable: false,
      blockedReason: "missing-world-published-at",
    }),
  });
  assertRefusal(error, "ledger-day-not-publishable", "world_published_at");
  assert.ok(error.subject.includes("worldPublishedAt"), "the refusal points at the missing timestamp");
});

test("gate 4: an unrecorded ledger day refuses the seal", () => {
  assertRefusal(refusalOf({ ingestDayLookup: () => null }), "ledger-day-missing", "ingest ledger");
});

test("gate 4: a ledger day the policy blocked for any other reason refuses the seal", () => {
  const error = refusalOf({
    ingestDayLookup: fixtureLedger({ publishable: false, blockedReason: "received-before-world-published" }),
  });
  assertRefusal(error, "ledger-day-not-publishable", "received-before-world-published");
});

test("gate 4: evidence published after the cutoff is not knowable and is refused", () => {
  const error = refusalOf({
    symbolicFacts: [
      {
        ...SYMBOLIC_FACT,
        worldPublishedAt: "2026-07-24T11:00:00Z", // after evidenceCutoffAt
        platformReceivedAt: "2026-07-24T11:30:00Z",
      },
    ],
  });
  assertRefusal(error, "evidence-not-knowable", "worldPublishedAt");
});

test("gate 4: platform_received_at can never advance a fact past the evidence cutoff", () => {
  // world time inside the window, platform time far outside it: still sealable,
  // because historical knowability looks at world_published_at alone.
  const { envelope } = buildFactManifest(
    options({
      symbolicFacts: [{ ...SYMBOLIC_FACT, platformReceivedAt: "2026-07-23T00:00:00Z" }],
    }),
  );
  assert.ok(envelope.interactionFactRevisionIds.some((id) => id.includes("_natal_")));
});

/* ------------------------------------------------------------------ *
 * Gate 5 — an independent artifact layer, corrections never overwrite
 * ------------------------------------------------------------------ */

test("gate 5: the emit module borrows no video-integrity or store API", () => {
  const source = readFileSync(SOURCE_PATH, "utf8");
  // Comments are stripped first: the module's own header EXPLAINS why it must
  // not touch those layers, and a prose mention is not a dependency.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/[^\n]*/g, "$1");
  const imports = [...code.matchAll(/^import[\s\S]*?from\s+"([^"]+)";/gm)].map((match) => match[1]);
  for (const forbidden of ["@/studio/artifact-integrity", "@/studio/store"]) {
    assert.ok(!imports.includes(forbidden), `the fact-manifest layer must not import ${forbidden}`);
  }
  assert.ok(!/artifact-integrity|studio\/store/.test(code), "no reference to the video artifact layer in code");
  assert.ok(!code.includes("manifest_json"), "the video pipeline's manifest_json is not a cross-product API");
});

test("gate 5: sealed files are read-only, byte-identical to their canonical form, and never overwritten", () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "panshi-fact-manifest-"));
  const emitted = emitFactManifest(options({ outputRoot }));

  assert.equal(emitted.manifestPath, join(outputRoot, MARKET_DATE, "manifest.v1.json"));
  assert.equal(emitted.bundlePath, join(outputRoot, MARKET_DATE, "bundle.v1.json"));

  const bundleBytes = readFileSync(emitted.bundlePath);
  const manifestBytes = readFileSync(emitted.manifestPath);
  assert.equal(`sha256:${createHash("sha256").update(bundleBytes).digest("hex")}`, emitted.envelope.objectHash);
  assert.equal(manifestBytes.toString("utf8"), canonicalizeJcs(emitted.envelope as unknown as JsonValue));
  assert.equal(statSync(emitted.manifestPath).mode & 0o777, 0o444);
  assert.equal(statSync(emitted.bundlePath).mode & 0o777, 0o444);

  const refusal = refusalFrom(() => emitFactManifest(options({ outputRoot })));
  assertRefusal(refusal, "manifest-would-be-overwritten", "already exists");
  assert.deepEqual(readFileSync(emitted.bundlePath), bundleBytes, "the first release stays byte-identical");
});

test("gate 5: a correction is a new revision that supersedes, never a rewrite", () => {
  const outputRoot = mkdtempSync(join(tmpdir(), "panshi-fact-manifest-"));
  const first = emitFactManifest(options({ outputRoot }));
  const firstBytes = readFileSync(first.manifestPath);

  assertRefusal(
    refusalFrom(() => buildFactManifest(options({ revision: 2 }))),
    "correction-requires-supersedes",
    "supersedes",
  );

  const corrected = emitFactManifest(
    options({
      outputRoot,
      revision: 2,
      supersedesManifestId: first.envelope.manifestId,
      ingestDayLookup: fixtureLedger({ platformReceivedAt: "2026-07-24T06:30:00Z" }),
    }),
  );

  assert.equal(corrected.manifestPath, join(outputRoot, MARKET_DATE, "manifest.v1.r2.json"));
  assert.notEqual(corrected.envelope.manifestId, first.envelope.manifestId);
  assert.equal(corrected.bundle.supersedesManifestId, first.envelope.manifestId);
  for (const revision of corrected.bundle.revisions) {
    assert.ok(revision.supersedesFactId?.endsWith("_r1"), `${revision.factRevisionId} must supersede its r1 form`);
    assert.ok(first.bundle.revisions.some((old) => old.factRevisionId === revision.supersedesFactId));
  }
  assert.deepEqual(readFileSync(first.manifestPath), firstBytes, "the superseded manifest is untouched");
  assert.deepEqual(
    readdirSync(join(outputRoot, MARKET_DATE)).sort(),
    ["bundle.v1.json", "bundle.v1.r2.json", "manifest.v1.json", "manifest.v1.r2.json"].sort(),
  );
});

test("gate 5: revision 1 supersedes nothing", () => {
  assertRefusal(
    refusalFrom(() => buildFactManifest(options({ supersedesManifestId: "fm_20260723_r1_000000000000" }))),
    "correction-requires-supersedes",
    "revision",
  );
});

/* ------------------------------------------------------------------ *
 * Producer identity, time ordering, and the "nothing published yet" posture
 * ------------------------------------------------------------------ */

test("an unissued / placeholder producer identity is refused, not substituted", () => {
  const error = refusalOf({
    producer: { ...PRODUCER, signatureKeyId: "placeholder-signing-key-unissued" },
  });
  assertRefusal(error, "producer-identity-placeholder", "signatureKeyId");
});

test("a non-public or credential-bearing bundle location is refused", () => {
  for (const objectBaseUri of [
    "http://panshi.nomadsustaintech.com/contracts",
    "https://user:pass@panshi.nomadsustaintech.com/contracts",
    "https://127.0.0.1/contracts",
    "https://panshi.internal/contracts",
  ]) {
    const error = refusalOf({ producer: { ...PRODUCER, objectBaseUri } });
    assert.ok(
      error.code === "identifier-invalid" || error.code === "schema-validation-failed",
      `${objectBaseUri} must be refused, got ${error.code}`,
    );
  }
});

test("time-ordering invariants the consumer MUST check are enforced before sealing", () => {
  assertRefusal(
    refusalOf({ evidenceCutoffAt: "2026-07-24T05:00:00Z" }),
    "time-ordering-violation",
    "interactionCutoffAt",
  );
  assertRefusal(
    refusalOf({ sealedAt: "2026-07-24T09:00:00Z" }),
    "time-ordering-violation",
    "evidenceCutoffAt",
  );
  assertRefusal(
    refusalOf({ producer: { ...PRODUCER, rightsValidUntil: "2026-07-24T00:00:01Z" } }),
    "rights-window-invalid",
    "rightsValidUntil",
  );
  assertRefusal(refusalOf({ sealedAt: "2026-02-30T12:00:00Z" }), "invalid-instant", "sealedAt");
});

test("nothing is written to the repository's contracts/daily-facts by these tests", () => {
  assert.ok(DEFAULT_DAILY_FACTS_ROOT.endsWith(join("contracts", "daily-facts")));
  if (existsSync(DEFAULT_DAILY_FACTS_ROOT)) {
    assert.deepEqual(
      readdirSync(DEFAULT_DAILY_FACTS_ROOT).filter((entry) => entry !== ".gitkeep"),
      [],
      "the tests seal into a temp directory; no real trading day has been sealed",
    );
  }
});

/* ------------------------------------------------------------------ *
 * Cross-check against a real 2020-12 validator, when one is resolvable
 * ------------------------------------------------------------------ */

type AjvCtor = new (opts: { strict: boolean; validateFormats: boolean }) => {
  compile: (candidate: unknown) => (value: unknown) => boolean;
};

/**
 * Mirrors the opportunistic oracle in tests/fact-manifest-contract.test.ts: ajv
 * 8+ is an UNDECLARED transitive dependency here, so its absence must skip and
 * never fail. It is a bonus cross-check on the hand-rolled subset validator that
 * the emit path uses, never a precondition.
 */
function loadAjv2020(): { ctor: AjvCtor; entry: string } | null {
  const root = fileURLToPath(new URL("../../node_modules/", import.meta.url));
  const requireFromHere = createRequire(import.meta.url);
  const candidates: string[] = [];
  const consider = (relative: string) => {
    const entry = `${root}${relative}/dist/2020.js`;
    if (existsSync(entry)) candidates.push(entry);
  };
  consider("ajv");
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (name.startsWith(".") || name === "ajv") continue;
    if (name.startsWith("@")) continue;
    consider(`${name}/node_modules/ajv`);
  }
  for (const entry of candidates) {
    try {
      const loaded = requireFromHere(entry) as { default?: unknown };
      const ctor = (loaded.default ?? loaded) as AjvCtor;
      const version = String(
        (requireFromHere(entry.replace(/dist[/\\]2020\.js$/, "package.json")) as { version?: unknown }).version ?? "",
      );
      if (!/^(?:[89]|[1-9]\d)\./.test(version)) continue;
      new ctor({ strict: false, validateFormats: false });
      return { ctor, entry };
    } catch {
      continue;
    }
  }
  return null;
}

test("oracle (opportunistic): a real ajv 2020-12 accepts the emitted manifest", (t) => {
  const resolved = loadAjv2020();
  if (!resolved) {
    t.skip("no ajv 8+ resolvable on disk; the undeclared transitive oracle must skip, never fail");
    return;
  }
  const validate = new resolved.ctor({ strict: false, validateFormats: false }).compile(factManifestSchema());
  const { envelope } = buildFactManifest(options());
  assert.equal(validate(envelope), true, "ajv 2020-12 must accept what the emit path sealed");
  assert.equal(validate({ ...envelope, modeDomain: "current" }), false, "a current-mode release must be rejected");
  assert.equal(
    validate({ ...envelope, outcomeEvidenceSetDigest: EMPTY_SET_DIGEST }),
    false,
    "a non-empty outcome allowlist may never carry the empty-set digest",
  );
});
