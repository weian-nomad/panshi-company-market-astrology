/**
 * Producer-side emit pipeline for `fact-manifest/v1` (research → game, order 4).
 *
 * This is a DELIBERATELY SEPARATE artifact layer. It does not import
 * `studio/artifact-integrity.ts` (whose SHA-256/JCS hashing binds *video bytes*
 * for the daily-five upload) and it does not import `studio/store.ts` (whose
 * `manifest_json` is a runtime row of the video pipeline). Reusing either as the
 * cross-product API would couple the consumer to runtime files and bypass the
 * semver read window — explicitly forbidden by the order-4 gate list and by
 * ADR-0001. Only the *convention* (RFC 8785 JCS canonicalisation + SHA-256,
 * hash excludes only itself) is reused, and it is reimplemented here so the two
 * layers can evolve independently.
 *
 * What it does: turns one day's `DailyFiveSelection` plus its evidence
 * revisions into (a) a sealed read-only fact revision bundle and (b) a
 * `modeDomain: "historical"` `FactManifestEnvelope` that conforms to
 * `contracts/fact-manifest/schema.json`, written to
 * `contracts/daily-facts/{date}/` and never overwritten.
 *
 * Five hard gates, all enforced in code (not in comments):
 *
 *  1. The payload never carries a per-security direction, target price, upside
 *     probability or an astrological direction signal. Enforced by a per-fact-
 *     class key allowlist, a key/value denylist scan, and a fixed
 *     `securityDirectionWeight: 0` attestation that must be exactly zero.
 *  2. The chart contribution is limited to the company's STATIC natal
 *     longitudes (a REAL_FACT derived from a public listing date). Aspects,
 *     orbs, tones, motifs and any interpretation are refused — motif
 *     determination and its versioning stay on the game side, permanently.
 *  3. The five editorial categories cross only as a TAG. `categoryScore` and
 *     the salience values behind it (|dailyChangePercent|, log(volumeRatio)) are
 *     return/volume rankings and are structurally unable to reach the payload.
 *  4. Evidence below threshold is never padded: a D+20 study sample under five,
 *     insufficient price coverage, or a missing `world_published_at` refuses the
 *     seal (a day with no sealable evidence is a legal outcome, not a failure).
 *  5. Corrections are published as a new revision that supersedes the previous
 *     one; an existing manifest file is never rewritten.
 *
 * Knowability is historical-only: `world_published_at <= evidenceCutoffAt`.
 * `platform_received_at` never advances a fact into a release.
 */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { getIngestDayRecord, type IngestDayRecord, type Market } from "@/lib/market-db";
import {
  EDITORIAL_CATEGORIES,
  type DailyFiveSelection,
  type DailySelectionItem,
} from "@/studio/types";

/* ------------------------------------------------------------------ *
 * Refusals
 * ------------------------------------------------------------------ */

export type SealRefusalCode =
  | "attestation-tampered"
  | "correction-requires-supersedes"
  | "coverage-incomplete"
  | "coverage-insufficient"
  | "digest-mismatch"
  | "evidence-not-knowable"
  | "forbidden-fact-surface"
  | "identifier-invalid"
  | "invalid-instant"
  | "invalid-market-date"
  | "ledger-day-missing"
  | "ledger-day-not-publishable"
  | "manifest-would-be-overwritten"
  | "non-canonicalizable-value"
  | "producer-identity-missing"
  | "producer-identity-placeholder"
  | "rights-window-invalid"
  | "schema-validation-failed"
  | "selection-shape-invalid"
  | "study-horizon-mismatch"
  | "study-missing"
  | "study-not-descriptive"
  | "study-sample-below-minimum"
  | "symbolic-fact-invalid"
  | "time-ordering-violation"
  | "unsupported-schema-keyword";

/**
 * The single refusal type. Every gate fails closed by throwing this: there is no
 * "seal anyway with a warning" path, and `subject` always names the offending
 * field, id or market/date so the refusal is actionable without a debugger.
 */
export class FactManifestSealRefusedError extends Error {
  override name = "FactManifestSealRefusedError";
  readonly code: SealRefusalCode;
  readonly subject: string;

  constructor(code: SealRefusalCode, subject: string, detail: string) {
    super(`fact-manifest seal refused [${code}] at ${subject}: ${detail}`);
    this.code = code;
    this.subject = subject;
  }
}

function refuse(code: SealRefusalCode, subject: string, detail: string): never {
  throw new FactManifestSealRefusedError(code, subject, detail);
}

/* ------------------------------------------------------------------ *
 * Contract constants
 * ------------------------------------------------------------------ */

const CONTRACT_VERSION = "fact-manifest/v1";
const MODE_DOMAIN = "historical";
const JURISDICTION = "TW";
const BUNDLE_VERSION = "fact-manifest/v1.bundle";

/** SHA-256 of the empty string — the set digest of an empty allowlist. */
export const EMPTY_SET_DIGEST =
  "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Gate 4: the daily-five evidence policy is a D+20 study with >= 5 samples. */
const REQUIRED_STUDY_HORIZON = 20;
const MINIMUM_STUDY_SAMPLE = 5;
const REQUIRED_PRICE_BASIS = "raw-unadjusted-close";

/**
 * Gate 1/2: the fixed attestation block. `securityDirectionWeight` is pinned to
 * zero — the chart contributes no per-security direction, ever. It is asserted
 * against this literal before sealing, so tampering with it in a hand-built
 * bundle is a refusal rather than a silently different release.
 */
export const FACT_BUNDLE_ATTESTATIONS = {
  editorialCategoryUse: "tag-only",
  outcomeEvidenceUse: "paper-outcome-and-correction-only",
  securityDirectionWeight: 0,
  symbolicScope: "company-static-natal-longitude-only",
} as const;

/** Gate 2: the seven bodies `lib/astrology.ts` computes; nothing else is accepted. */
const ALLOWED_SYMBOLIC_BODIES = new Set([
  "Sun",
  "Moon",
  "Mercury",
  "Venus",
  "Mars",
  "Jupiter",
  "Saturn",
]);

const UTC_INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MANIFEST_ID_PATTERN = /^fm_[a-z0-9][a-z0-9._-]{7,127}$/;
const FACT_REVISION_ID_PATTERN = /^sf_[a-z0-9][a-z0-9._-]{7,127}$/;
const MARKET_SESSION_ID_PATTERN = /^mkts_[a-z0-9][a-z0-9._-]{7,127}$/;
const RIGHTS_MANIFEST_ID_PATTERN = /^rights_[a-z0-9][a-z0-9._-]{7,127}$/;
const REVISION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,127}$/;
const SIGNATURE_KEY_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{3,127}$/;
const PURPOSE_PATTERN = /^[a-z][a-z0-9_]{2,63}$/;
const HTTPS_BASE_PATTERN = /^https:\/\/[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}(?::[0-9]{2,5})?(?:\/[A-Za-z0-9._~/-]*)?$/;
const SYMBOL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,31}$/;

/**
 * Identity values the producer has not really issued yet. Sealing with one of
 * these would publish a manifest that looks authoritative and is not, so they
 * are refused by name rather than being allowed as "obvious placeholders".
 */
const PLACEHOLDER_MARKERS = [
  "unissued",
  "placeholder",
  "todo",
  "tbd",
  "example",
  "dummy",
  "sample-value",
  "fixme",
  "changeme",
  "xxx",
];

/* ------------------------------------------------------------------ *
 * Gate 1/3: forbidden surface
 * ------------------------------------------------------------------ */

/**
 * Key fragments that would mean a direction, a price target, a probability, a
 * ranking score or a symbolic verdict crossed the boundary. Compared against
 * each key normalised to lowercase alphanumerics, so `category_score`,
 * `categoryScore` and `CATEGORY-SCORE` are all caught.
 */
const FORBIDDEN_KEY_FRAGMENTS = [
  "advice",
  "bearish",
  "bullish",
  "changepercent",
  "confidence",
  "direction",
  "downside",
  "entry",
  "exit",
  "forecast",
  "momentum",
  "motif",
  "odds",
  "outlook",
  "position",
  "predict",
  "probab",
  "rank",
  "rating",
  "recommend",
  "return",
  "salience",
  "score",
  "sentiment",
  "signal",
  "suggest",
  "target",
  "trend",
  "upside",
  "winrate",
];

/** Marketing/verdict vocabulary the shared disclosure standard bans outright. */
const FORBIDDEN_VALUE_SUBSTRINGS = [
  "買進",
  "買入",
  "賣出",
  "進場",
  "出場",
  "加碼",
  "減碼",
  "布局",
  "跟單",
  "目標價",
  "勝率",
  "必漲",
  "必跌",
  "看好",
  "看壞",
  "翻多",
  "翻空",
  "值得關注",
  "神準",
  "命定",
];

const FORBIDDEN_VALUE_WORDS =
  /\b(buy|sell|bullish|bearish|target[_ -]?price|win[_ -]?rate|forecast|prediction|recommendation|trade[_ -]?signal)\b/i;

const normalizeKey = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");

/* ------------------------------------------------------------------ *
 * JSON / JCS
 * ------------------------------------------------------------------ */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * RFC 8785 JCS: object keys sorted by UTF-16 code unit (JS default sort),
 * compact separators, ES6 number serialisation. Non-finite numbers are refused
 * rather than silently becoming `null` the way `JSON.stringify` would.
 */
export function canonicalizeJcs(value: JsonValue, path = "$"): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      refuse("non-canonicalizable-value", path, `${String(value)} has no JCS serialisation`);
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonicalizeJcs(item, `${path}[${index}]`)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalizeJcs(value[key], `${path}.${key}`)}`)
      .join(",")}}`;
  }
  return refuse("non-canonicalizable-value", path, `unsupported value type ${typeof value}`);
}

const sha256Prefixed = (bytes: Buffer | string) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** SHA-256 over the JCS bytes of any contract object. */
export function jcsDigest(value: JsonValue): string {
  return sha256Prefixed(Buffer.from(canonicalizeJcs(value), "utf8"));
}

/**
 * Set digest: dedupe, sort by UTF-8 byte order, join with a single `\n` (no
 * trailing newline), SHA-256. A function of the SET, independent of array order.
 */
export function computeSetDigest(ids: readonly string[]): string {
  const joined = [...new Set(ids)]
    .sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")))
    .join("\n");
  return sha256Prefixed(Buffer.from(joined, "utf8"));
}

/**
 * `manifestHash` covers the whole envelope with ONLY `manifestHash` itself
 * removed. `objectHash` stays inside the hashed bytes on purpose: the envelope
 * has no signature value field yet, so this is the only thing that stops a
 * mirror from swapping the bundle, rewriting `objectHash` to match, and still
 * producing a self-consistent hash.
 */
export function computeManifestHash(envelope: Record<string, JsonValue>): string {
  const hashed: Record<string, JsonValue> = { ...envelope };
  delete hashed.manifestHash;
  return jcsDigest(hashed);
}

/* ------------------------------------------------------------------ *
 * Time helpers
 * ------------------------------------------------------------------ */

/** True only for an RFC 3339 UTC instant that is also a real calendar reading. */
export function isRealUtcInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = UTC_INSTANT_PATTERN.exec(value);
  if (!parts) return false;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return false;
  const parsed = new Date(ms);
  return (
    parsed.getUTCFullYear() === Number(parts[1]) &&
    parsed.getUTCMonth() + 1 === Number(parts[2]) &&
    parsed.getUTCDate() === Number(parts[3]) &&
    parsed.getUTCHours() === Number(parts[4]) &&
    parsed.getUTCMinutes() === Number(parts[5]) &&
    parsed.getUTCSeconds() === Number(parts[6])
  );
}

export function isRealIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_PATTERN.test(value)) return false;
  return isRealUtcInstant(`${value}T00:00:00Z`);
}

function requireInstant(value: unknown, subject: string): string {
  if (!isRealUtcInstant(value)) {
    refuse("invalid-instant", subject, `${JSON.stringify(value)} is not an RFC 3339 UTC instant`);
  }
  return value;
}

const instantMs = (value: string) => Date.parse(value);

/** Asia/Taipei calendar date of a UTC instant, without hardcoding an offset. */
export function taipeiCalendarDate(instant: string): string {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(instantMs(instant)));
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get("year")}-${values.get("month")}-${values.get("day")}`;
}

/* ------------------------------------------------------------------ *
 * Bundle shape
 * ------------------------------------------------------------------ */

export type FactClass =
  | "session_settlement"
  | "company_static_longitude"
  | "editorial_category_tag"
  | "evidence_coverage";

export type FactRole = "interaction" | "outcome";

export type SealedFactRevision = {
  factRevisionId: string;
  factClass: FactClass;
  role: FactRole;
  provenanceClass: "real_fact";
  /** When the fact became true in the market world. Never inferred. */
  worldPublishedAt: string;
  /** When this platform captured it. Never advances knowability. */
  platformReceivedAt: string;
  observedAt: string;
  sourceRevision: string;
  rightsScope: string;
  supersedesFactId: string | null;
  payload: Record<string, JsonValue>;
};

export type FactBundle = {
  bundleVersion: typeof BUNDLE_VERSION;
  marketDateTaipei: string;
  manifestRevision: number;
  supersedesManifestId: string | null;
  attestations: typeof FACT_BUNDLE_ATTESTATIONS;
  revisions: SealedFactRevision[];
};

export type FactManifestEnvelope = {
  contractVersion: typeof CONTRACT_VERSION;
  modeDomain: typeof MODE_DOMAIN;
  jurisdiction: typeof JURISDICTION;
  manifestId: string;
  manifestHash: string;
  signatureKeyId: string;
  sealedAt: string;
  marketSessionId: string;
  marketDateTaipei: string;
  marketCalendarRevision: string;
  interactionCutoffAt: string;
  evidenceCutoffAt: string;
  finalityPolicyRevision: string;
  clockAuthorityRevision: string;
  rightsManifestId: string;
  licenseClass: string;
  rightsValidFrom: string;
  rightsValidUntil: string | null;
  permittedPurposes: string[];
  interactionFactRevisionIds: string[];
  interactionFactSetDigest: string;
  outcomeEvidenceRevisionIds: string[];
  outcomeEvidenceSetDigest: string;
  objectUri: string;
  objectHash: string;
};

/**
 * Gate 1/2/3: the exhaustive per-fact-class payload key allowlist. A key that is
 * not on the list is refused by name — the list, not a denylist, is what makes
 * a leak structurally impossible; the denylist scan below is defence in depth.
 */
const PAYLOAD_KEYS: Record<FactClass, { required: readonly string[]; optional: readonly string[] }> = {
  session_settlement: {
    required: ["symbol", "market", "marketDateTaipei", "priceBasis", "closePrice", "sessionStatus"],
    optional: [],
  },
  company_static_longitude: {
    required: ["symbol", "natalEpochDate", "longitudesDegrees"],
    optional: [],
  },
  editorial_category_tag: {
    required: ["symbol", "editorialCategory"],
    optional: [],
  },
  evidence_coverage: {
    required: [
      "symbol",
      "priceBasis",
      "coverageFrom",
      "coverageTo",
      "sessions",
      "requestedMonths",
      "receivedMonths",
      "studyHorizonSessions",
      "studySampleSize",
    ],
    optional: [],
  },
};

const ROLE_OF_CLASS: Record<FactClass, FactRole> = {
  session_settlement: "interaction",
  company_static_longitude: "interaction",
  editorial_category_tag: "interaction",
  evidence_coverage: "outcome",
};

/* ------------------------------------------------------------------ *
 * Gate 1/2/3 enforcement
 * ------------------------------------------------------------------ */

function scanForForbiddenSurface(value: JsonValue, path: string): void {
  if (typeof value === "string") {
    for (const banned of FORBIDDEN_VALUE_SUBSTRINGS) {
      if (value.includes(banned)) {
        refuse("forbidden-fact-surface", path, `value contains banned vocabulary "${banned}"`);
      }
    }
    const word = FORBIDDEN_VALUE_WORDS.exec(value);
    if (word) {
      refuse("forbidden-fact-surface", path, `value contains banned vocabulary "${word[0]}"`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanForForbiddenSurface(item, `${path}[${index}]`));
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const normalized = normalizeKey(key);
      const hit = FORBIDDEN_KEY_FRAGMENTS.find((fragment) => normalized.includes(fragment));
      if (hit) {
        refuse(
          "forbidden-fact-surface",
          `${path}.${key}`,
          `key matches the banned fragment "${hit}" (direction / target / probability / ranking data must never cross)`,
        );
      }
      scanForForbiddenSurface(child, `${path}.${key}`);
    }
  }
}

function assertPayloadShape(revision: SealedFactRevision, path: string): void {
  const spec = PAYLOAD_KEYS[revision.factClass];
  if (!spec) {
    refuse("forbidden-fact-surface", `${path}.factClass`, `unknown fact class ${String(revision.factClass)}`);
  }
  const allowed = new Set<string>([...spec.required, ...spec.optional]);
  for (const key of Object.keys(revision.payload)) {
    if (!allowed.has(key)) {
      refuse(
        "forbidden-fact-surface",
        `${path}.payload.${key}`,
        `key is not on the ${revision.factClass} payload allowlist`,
      );
    }
  }
  for (const key of spec.required) {
    if (!Object.prototype.hasOwnProperty.call(revision.payload, key)) {
      refuse("forbidden-fact-surface", `${path}.payload.${key}`, "required payload key is missing");
    }
  }
  if (ROLE_OF_CLASS[revision.factClass] !== revision.role) {
    refuse(
      "forbidden-fact-surface",
      `${path}.role`,
      `${revision.factClass} belongs to the ${ROLE_OF_CLASS[revision.factClass]} allowlist, not ${revision.role}`,
    );
  }
}

function assertSymbolicPayload(revision: SealedFactRevision, path: string): void {
  if (revision.factClass !== "company_static_longitude") return;
  const longitudes = revision.payload.longitudesDegrees;
  if (longitudes === null || typeof longitudes !== "object" || Array.isArray(longitudes)) {
    refuse("symbolic-fact-invalid", `${path}.payload.longitudesDegrees`, "must be an object of body -> degrees");
    return;
  }
  const entries = Object.entries(longitudes);
  if (entries.length === 0) {
    refuse("symbolic-fact-invalid", `${path}.payload.longitudesDegrees`, "must carry at least one body");
  }
  for (const [body, degrees] of entries) {
    if (!ALLOWED_SYMBOLIC_BODIES.has(body)) {
      refuse(
        "symbolic-fact-invalid",
        `${path}.payload.longitudesDegrees.${body}`,
        "only the seven classical bodies may cross; aspects, orbs, tones and motifs stay on the game side",
      );
    }
    if (typeof degrees !== "number" || !Number.isFinite(degrees) || degrees < 0 || degrees >= 360) {
      refuse(
        "symbolic-fact-invalid",
        `${path}.payload.longitudesDegrees.${body}`,
        "static ecliptic longitude must be a finite number in [0, 360)",
      );
    }
  }
}

/**
 * Gate 3: the tag's VALUE domain, not only its key. `EDITORIAL_CATEGORIES` is
 * checked while a selection is walked in `buildFactManifest`, which leaves a
 * bundle handed straight to this gate free to carry a motif, a verdict or any
 * other authored string in the tag slot. The value domain is therefore pinned
 * here too, against the same constant — never against a second copy of it.
 */
function assertEditorialCategoryPayload(revision: SealedFactRevision, path: string): void {
  if (revision.factClass !== "editorial_category_tag") return;
  const category = revision.payload.editorialCategory;
  if (typeof category !== "string" || !(EDITORIAL_CATEGORIES as readonly string[]).includes(category)) {
    refuse(
      "forbidden-fact-surface",
      `${path}.payload.editorialCategory`,
      `${JSON.stringify(category)} is not one of the five editorial categories (${EDITORIAL_CATEGORIES.join(", ")})`,
    );
  }
}

/**
 * Every non-payload field of a revision. `sourceRevision`, `rightsScope` and any
 * metadata added later are sealed bytes just like the payload is, so the same
 * denylist has to run over them; scanning only `payload` left that surface open.
 */
function revisionMetadataSurface(revision: SealedFactRevision): JsonValue {
  const metadata: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(revision)) {
    if (key !== "payload") metadata[key] = value as JsonValue;
  }
  return metadata;
}

/**
 * Gates 1, 2 and 3 over a fully assembled bundle. Exported so a tampered bundle
 * can be pushed through the real gate in tests rather than through a copy of it.
 */
export function assertBundleSurfaceIsFactOnly(bundle: FactBundle): void {
  const attestations = bundle.attestations as unknown as Record<string, JsonValue>;
  const expected = FACT_BUNDLE_ATTESTATIONS as unknown as Record<string, JsonValue>;
  for (const [key, value] of Object.entries(expected)) {
    if (attestations?.[key] !== value) {
      refuse(
        "attestation-tampered",
        `$.attestations.${key}`,
        `must be ${JSON.stringify(value)}, found ${JSON.stringify(attestations?.[key])}`,
      );
    }
  }
  for (const key of Object.keys(attestations ?? {})) {
    if (!Object.prototype.hasOwnProperty.call(expected, key)) {
      refuse("attestation-tampered", `$.attestations.${key}`, "unexpected attestation key");
    }
  }

  bundle.revisions.forEach((revision, index) => {
    const path = `$.revisions[${index}]`;
    if (!FACT_REVISION_ID_PATTERN.test(revision.factRevisionId)) {
      refuse("identifier-invalid", `${path}.factRevisionId`, `${revision.factRevisionId} is not a sealed-fact id`);
    }
    if (revision.provenanceClass !== "real_fact") {
      refuse("forbidden-fact-surface", `${path}.provenanceClass`, "a sealed release carries real facts only");
    }
    assertPayloadShape(revision, path);
    assertSymbolicPayload(revision, path);
    // The attestation block is exempt from the key scan on purpose: it exists
    // precisely to state `securityDirectionWeight: 0`, and it is checked above
    // against the pinned literal instead.
    scanForForbiddenSurface(revision.payload, `${path}.payload`);
    scanForForbiddenSurface(revisionMetadataSurface(revision), path);
    // Runs after the vocabulary scan on purpose: a banned word keeps its own,
    // more specific refusal, and this catches what the denylist cannot know.
    assertEditorialCategoryPayload(revision, path);
  });
}

/* ------------------------------------------------------------------ *
 * Producer identity
 * ------------------------------------------------------------------ */

export type ProducerIdentity = {
  signatureKeyId: string;
  marketCalendarRevision: string;
  finalityPolicyRevision: string;
  clockAuthorityRevision: string;
  rightsManifestId: string;
  licenseClass: string;
  rightsValidFrom: string;
  rightsValidUntil: string | null;
  permittedPurposes: string[];
  /** Public HTTPS base under which the sealed bundle is published. */
  objectBaseUri: string;
};

function assertNoPlaceholder(value: string, subject: string): void {
  const lowered = value.toLowerCase();
  const hit = PLACEHOLDER_MARKERS.find((marker) => lowered.includes(marker));
  if (hit) {
    refuse(
      "producer-identity-placeholder",
      subject,
      `"${value}" contains the placeholder marker "${hit}"; a release must not claim an unissued identity`,
    );
  }
}

function requirePatternedString(
  value: unknown,
  pattern: RegExp,
  code: SealRefusalCode,
  subject: string,
): string {
  if (typeof value !== "string" || value.length === 0) {
    refuse("producer-identity-missing", subject, "value is required and must be a non-empty string");
  }
  if (!pattern.test(value as string)) {
    refuse(code, subject, `${JSON.stringify(value)} does not match ${pattern.source}`);
  }
  return value as string;
}

function assertProducerIdentity(identity: ProducerIdentity): void {
  if (!identity || typeof identity !== "object") {
    refuse("producer-identity-missing", "$.producer", "a producer identity block is required");
  }
  requirePatternedString(identity.signatureKeyId, SIGNATURE_KEY_ID_PATTERN, "identifier-invalid", "$.signatureKeyId");
  requirePatternedString(
    identity.marketCalendarRevision,
    REVISION_ID_PATTERN,
    "identifier-invalid",
    "$.marketCalendarRevision",
  );
  requirePatternedString(
    identity.finalityPolicyRevision,
    REVISION_ID_PATTERN,
    "identifier-invalid",
    "$.finalityPolicyRevision",
  );
  requirePatternedString(
    identity.clockAuthorityRevision,
    REVISION_ID_PATTERN,
    "identifier-invalid",
    "$.clockAuthorityRevision",
  );
  requirePatternedString(identity.rightsManifestId, RIGHTS_MANIFEST_ID_PATTERN, "identifier-invalid", "$.rightsManifestId");
  requirePatternedString(identity.licenseClass, REVISION_ID_PATTERN, "identifier-invalid", "$.licenseClass");
  requirePatternedString(identity.objectBaseUri, HTTPS_BASE_PATTERN, "identifier-invalid", "$.objectBaseUri");

  for (const [key, value] of Object.entries({
    signatureKeyId: identity.signatureKeyId,
    marketCalendarRevision: identity.marketCalendarRevision,
    finalityPolicyRevision: identity.finalityPolicyRevision,
    clockAuthorityRevision: identity.clockAuthorityRevision,
    rightsManifestId: identity.rightsManifestId,
    licenseClass: identity.licenseClass,
    objectBaseUri: identity.objectBaseUri,
  })) {
    assertNoPlaceholder(String(value), `$.${key}`);
  }

  if (!Array.isArray(identity.permittedPurposes) || identity.permittedPurposes.length === 0) {
    refuse("producer-identity-missing", "$.permittedPurposes", "at least one permitted purpose is required");
  }
  identity.permittedPurposes.forEach((purpose, index) => {
    requirePatternedString(purpose, PURPOSE_PATTERN, "identifier-invalid", `$.permittedPurposes[${index}]`);
    assertNoPlaceholder(purpose, `$.permittedPurposes[${index}]`);
    scanForForbiddenSurface(purpose, `$.permittedPurposes[${index}]`);
  });
  if (new Set(identity.permittedPurposes).size !== identity.permittedPurposes.length) {
    refuse("identifier-invalid", "$.permittedPurposes", "purposes must be unique");
  }
}

/* ------------------------------------------------------------------ *
 * Gate 4: evidence thresholds
 * ------------------------------------------------------------------ */

type EvidenceFacts = {
  coverageFrom: string;
  coverageTo: string;
  sessions: number;
  requestedMonths: number;
  receivedMonths: number;
  studyHorizonSessions: number;
  studySampleSize: number;
};

/**
 * Fail closed on every evidence weakness the order-4 gate list names. A day that
 * cannot clear these is simply not sealed — an empty release is legal, padding
 * is not.
 */
function requireSealableEvidence(item: DailySelectionItem, index: number): EvidenceFacts {
  const path = `$.selection.items[${index}]`;
  const study = item.facts.study;
  if (!study) {
    refuse("study-missing", `${path}.facts.study`, "no event study; nothing sealable for this symbol");
  }
  if (study.status !== "descriptive-only") {
    refuse(
      "study-not-descriptive",
      `${path}.facts.study.status`,
      `status is "${study.status}"; only a descriptive-only study may be sealed`,
    );
  }
  if (study.horizon !== REQUIRED_STUDY_HORIZON) {
    refuse(
      "study-horizon-mismatch",
      `${path}.facts.study.horizon`,
      `horizon is ${study.horizon}; the sealed evidence policy is D+${REQUIRED_STUDY_HORIZON}`,
    );
  }
  const minimum = Math.max(MINIMUM_STUDY_SAMPLE, study.minimumDescriptiveSample);
  if (study.statistics.sampleSize < minimum) {
    refuse(
      "study-sample-below-minimum",
      `${path}.facts.study.statistics.sampleSize`,
      `D+${REQUIRED_STUDY_HORIZON} sample is ${study.statistics.sampleSize}, below the required ${minimum}`,
    );
  }

  const coverage = item.facts.coverage;
  const coverageProblem =
    coverage.basis !== REQUIRED_PRICE_BASIS
      ? `price basis is "${coverage.basis}", expected "${REQUIRED_PRICE_BASIS}"`
      : coverage.from === null || coverage.to === null
        ? "coverage window has no start or end date"
        : coverage.sessions <= 0
          ? "coverage contains no sessions"
          : coverage.requestedMonths <= 0
            ? "coverage requested zero months"
            : coverage.receivedMonths < coverage.requestedMonths
              ? `received ${coverage.receivedMonths} of ${coverage.requestedMonths} requested months`
              : coverage.missingMonths.length > 0
                ? `missing months: ${coverage.missingMonths.join(", ")}`
                : null;
  if (coverageProblem) {
    refuse("coverage-insufficient", `${path}.facts.coverage`, coverageProblem);
  }
  // `complete` is the coverage authority's own verdict and is checked directly,
  // never inferred from an empty `missingMonths`: today the two happen to move
  // together in lib/market-data.ts, but a caller that assembles its own coverage
  // block must not be able to seal a window it has itself declared incomplete.
  if (coverage.complete !== true) {
    refuse("coverage-incomplete", `${path}.facts.coverage.complete`, `coverage is not marked complete (complete=${JSON.stringify(coverage.complete)})`);
  }
  if (!isRealIsoDate(coverage.from) || !isRealIsoDate(coverage.to)) {
    refuse("coverage-insufficient", `${path}.facts.coverage`, "coverage boundary dates are not real calendar days");
  }

  return {
    coverageFrom: coverage.from as string,
    coverageTo: coverage.to as string,
    sessions: coverage.sessions,
    requestedMonths: coverage.requestedMonths,
    receivedMonths: coverage.receivedMonths,
    studyHorizonSessions: study.horizon,
    studySampleSize: study.statistics.sampleSize,
  };
}

/* ------------------------------------------------------------------ *
 * Build
 * ------------------------------------------------------------------ */

/** One company's static natal longitudes — the ONLY chart data allowed to cross. */
export type CompanyStaticLongitudeFact = {
  symbol: string;
  /** Public listing date used as the natal moment. */
  natalEpochDate: string;
  longitudesDegrees: Record<string, number>;
  sourceRevision: string;
  rightsScope: string;
  /** When the listing became a public fact. Required; never inferred. */
  worldPublishedAt: string;
  platformReceivedAt: string;
  observedAt: string;
};

export type IngestDayLookup = (market: Market, date: string) => IngestDayRecord | null;

export type BuildFactManifestOptions = {
  selection: DailyFiveSelection;
  producer: ProducerIdentity;
  /** Instant from the declared clock authority. */
  sealedAt: string;
  evidenceCutoffAt: string;
  /** Defaults to the market session close recorded in the ingest ledger. */
  interactionCutoffAt?: string;
  symbolicFacts?: readonly CompanyStaticLongitudeFact[];
  /** False seals an interaction-only release (legal: consumer runs no outcome pipeline). */
  releaseOutcomeEvidence?: boolean;
  /** 1 for an original release; >= 2 for a correction, which must supersede. */
  revision?: number;
  supersedesManifestId?: string | null;
  ingestDayLookup?: IngestDayLookup;
  sourceRevision?: string;
  rightsScope?: string;
};

export type BuiltFactManifest = {
  envelope: FactManifestEnvelope;
  bundle: FactBundle;
  manifestFileName: string;
  bundleFileName: string;
};

const compactDate = (date: string) => date.replace(/-/g, "");

function sealedSymbolSlug(symbol: string, subject: string): string {
  if (!SYMBOL_PATTERN.test(symbol)) {
    refuse("identifier-invalid", subject, `symbol ${JSON.stringify(symbol)} is not an emittable identifier`);
  }
  return symbol.toLowerCase().replace(/\./g, "-");
}

function factRevisionId(
  date: string,
  kind: string,
  symbol: string,
  revision: number,
  subject: string,
): string {
  const id = `sf_${compactDate(date)}_${kind}_${sealedSymbolSlug(symbol, subject)}_r${revision}`;
  if (!FACT_REVISION_ID_PATTERN.test(id)) {
    refuse("identifier-invalid", subject, `derived fact revision id ${id} does not match the contract pattern`);
  }
  return id;
}

function assertSelectionShape(selection: DailyFiveSelection): void {
  if (!selection || typeof selection !== "object") {
    refuse("selection-shape-invalid", "$.selection", "a DailyFiveSelection is required");
  }
  if (!isRealIsoDate(selection.date)) {
    refuse("invalid-market-date", "$.selection.date", `${JSON.stringify(selection.date)} is not a real calendar day`);
  }
  if (!Array.isArray(selection.items) || selection.items.length !== 5) {
    refuse("selection-shape-invalid", "$.selection.items", "a sealed release covers exactly the five editorial slots");
  }
  const categories = selection.items.map((item) => item.category);
  for (const category of EDITORIAL_CATEGORIES) {
    if (!categories.includes(category)) {
      refuse("selection-shape-invalid", "$.selection.items", `editorial category ${category} is missing`);
    }
  }
  const symbols = selection.items.map((item) => item.facts.symbol);
  if (new Set(symbols).size !== symbols.length) {
    refuse("selection-shape-invalid", "$.selection.items", "the five slots must hold five distinct symbols");
  }
  selection.items.forEach((item, index) => {
    if (item.facts.date !== selection.date || item.facts.session.date !== selection.date) {
      refuse(
        "selection-shape-invalid",
        `$.selection.items[${index}].facts.date`,
        "every item must belong to the sealed market date",
      );
    }
    if (!Number.isFinite(item.facts.session.close) || item.facts.session.close <= 0) {
      refuse(
        "selection-shape-invalid",
        `$.selection.items[${index}].facts.session.close`,
        "settled close must be a positive number",
      );
    }
  });
}

/**
 * Builds the sealed bundle and envelope in memory. Pure apart from the injected
 * ledger lookup, so every gate can be exercised without touching the filesystem.
 */
export function buildFactManifest(options: BuildFactManifestOptions): BuiltFactManifest {
  const {
    selection,
    producer,
    symbolicFacts = [],
    releaseOutcomeEvidence = true,
    revision = 1,
    supersedesManifestId = null,
    ingestDayLookup = getIngestDayRecord,
    sourceRevision = "panshi-studio.daily-five.v1",
    rightsScope = "panshi-sealed-market-facts",
  } = options;

  if (!Number.isInteger(revision) || revision < 1) {
    refuse("identifier-invalid", "$.revision", `revision must be a positive integer, got ${String(revision)}`);
  }
  if (revision > 1 && !supersedesManifestId) {
    refuse(
      "correction-requires-supersedes",
      "$.supersedesManifestId",
      "a correction must name the manifest it supersedes; an existing manifest is never overwritten",
    );
  }
  if (supersedesManifestId !== null && !MANIFEST_ID_PATTERN.test(supersedesManifestId)) {
    refuse("identifier-invalid", "$.supersedesManifestId", `${supersedesManifestId} is not a manifest id`);
  }
  if (revision === 1 && supersedesManifestId !== null) {
    refuse("correction-requires-supersedes", "$.revision", "an original release (revision 1) supersedes nothing");
  }

  assertProducerIdentity(producer);
  assertSelectionShape(selection);

  const marketDateTaipei = selection.date;
  const sealedAt = requireInstant(options.sealedAt, "$.sealedAt");
  const evidenceCutoffAt = requireInstant(options.evidenceCutoffAt, "$.evidenceCutoffAt");
  const rightsValidFrom = requireInstant(producer.rightsValidFrom, "$.rightsValidFrom");
  const rightsValidUntil =
    producer.rightsValidUntil === null
      ? null
      : requireInstant(producer.rightsValidUntil, "$.rightsValidUntil");

  // ---- Gate 4a: the ingest ledger must positively clear every market ------
  const markets: Market[] = [...new Set(selection.items.map((item) => item.facts.market))];
  const ledgerRecords = new Map<Market, IngestDayRecord>();
  for (const market of markets) {
    const record = ingestDayLookup(market, marketDateTaipei);
    if (!record) {
      refuse(
        "ledger-day-missing",
        `$.ingestLog.${market}.${marketDateTaipei}`,
        "no ingest ledger row; an unrecorded day is never sealed",
      );
    }
    if (!record.publishable || record.worldPublishedAt === null) {
      refuse(
        "ledger-day-not-publishable",
        `$.ingestLog.${market}.${marketDateTaipei}.worldPublishedAt`,
        record.worldPublishedAt === null
          ? "world_published_at is missing, so historical knowability cannot be decided (fail closed)"
          : `ledger refuses this day: ${String(record.blockedReason)}`,
      );
    }
    requireInstant(record.worldPublishedAt, `$.ingestLog.${market}.${marketDateTaipei}.worldPublishedAt`);
    requireInstant(record.platformReceivedAt, `$.ingestLog.${market}.${marketDateTaipei}.platformReceivedAt`);
    ledgerRecords.set(market, record);
  }

  const sessionCloseInstants = [...ledgerRecords.values()].map((record) => record.worldPublishedAt as string);
  const latestSessionClose = sessionCloseInstants.reduce((latest, candidate) =>
    instantMs(candidate) > instantMs(latest) ? candidate : latest,
  );
  const interactionCutoffAt = options.interactionCutoffAt
    ? requireInstant(options.interactionCutoffAt, "$.interactionCutoffAt")
    : latestSessionClose;

  // ---- Producer-side form of the consumer's cross-field MUST list ---------
  if (instantMs(interactionCutoffAt) > instantMs(evidenceCutoffAt)) {
    refuse("time-ordering-violation", "$.interactionCutoffAt", "interactionCutoffAt must not be later than evidenceCutoffAt");
  }
  if (instantMs(evidenceCutoffAt) > instantMs(sealedAt)) {
    refuse("time-ordering-violation", "$.evidenceCutoffAt", "a release is never sealed before its evidence cutoff");
  }
  if (instantMs(rightsValidFrom) > instantMs(sealedAt)) {
    refuse("rights-window-invalid", "$.rightsValidFrom", "rights must already be in force at sealing time");
  }
  if (rightsValidUntil !== null && instantMs(rightsValidFrom) >= instantMs(rightsValidUntil)) {
    refuse("rights-window-invalid", "$.rightsValidUntil", "the rights window must be non-empty");
  }
  if (rightsValidUntil !== null && instantMs(sealedAt) > instantMs(rightsValidUntil)) {
    refuse("rights-window-invalid", "$.rightsValidUntil", "rights have expired at sealing time");
  }
  for (const [field, value] of [
    ["interactionCutoffAt", interactionCutoffAt],
    ["evidenceCutoffAt", evidenceCutoffAt],
  ] as const) {
    if (taipeiCalendarDate(value) < marketDateTaipei) {
      refuse(
        "time-ordering-violation",
        `$.${field}`,
        `Asia/Taipei date ${taipeiCalendarDate(value)} is earlier than the sealed market date ${marketDateTaipei}`,
      );
    }
  }

  // ---- Facts ------------------------------------------------------------
  const revisions: SealedFactRevision[] = [];
  const supersedesFor = (id: string) => (revision > 1 ? id.replace(/_r\d+$/, `_r${revision - 1}`) : null);

  const pushRevision = (
    input: Omit<SealedFactRevision, "provenanceClass" | "role" | "supersedesFactId"> & { factClass: FactClass },
  ) => {
    revisions.push({
      ...input,
      role: ROLE_OF_CLASS[input.factClass],
      provenanceClass: "real_fact",
      supersedesFactId: supersedesFor(input.factRevisionId),
    });
  };

  selection.items.forEach((item, index) => {
    const subject = `$.selection.items[${index}].facts.symbol`;
    const market: Market = item.facts.market;
    const ledger = ledgerRecords.get(market);
    if (!ledger) {
      refuse("ledger-day-missing", subject, `no ledger record resolved for market ${market}`);
    }
    const worldPublishedAt = ledger.worldPublishedAt as string;
    const platformReceivedAt = ledger.platformReceivedAt as string;

    pushRevision({
      factRevisionId: factRevisionId(marketDateTaipei, "settle", item.facts.symbol, revision, subject),
      factClass: "session_settlement",
      worldPublishedAt,
      platformReceivedAt,
      observedAt: platformReceivedAt,
      sourceRevision,
      rightsScope,
      payload: {
        symbol: item.facts.symbol,
        market,
        marketDateTaipei,
        priceBasis: REQUIRED_PRICE_BASIS,
        // The settled close is a real, already-public market fact. Everything
        // derived from it that expresses a ranking or a move (dailyChangePercent,
        // volumeRatio20SessionMedian, salience.value) is deliberately absent.
        closePrice: item.facts.session.close,
        sessionStatus: "settled",
      },
    });

    // Gate 3: the editorial category crosses as a TAG only. No categoryScore,
    // no salience metric, no value — those are return/volume rankings.
    if (!EDITORIAL_CATEGORIES.includes(item.category)) {
      refuse(
        "selection-shape-invalid",
        `$.selection.items[${index}].category`,
        `${String(item.category)} is not one of the five editorial categories`,
      );
    }
    pushRevision({
      factRevisionId: factRevisionId(marketDateTaipei, "tag", item.facts.symbol, revision, subject),
      factClass: "editorial_category_tag",
      worldPublishedAt,
      platformReceivedAt,
      observedAt: platformReceivedAt,
      sourceRevision,
      rightsScope,
      payload: {
        symbol: item.facts.symbol,
        editorialCategory: item.category,
      },
    });
  });

  // Gate 4b: evidence adequacy is checked for EVERY slot, whether or not the
  // outcome allowlist is released — a weak day is not sealable either way.
  const evidenceBySymbol = new Map<string, EvidenceFacts>();
  selection.items.forEach((item, index) => {
    evidenceBySymbol.set(item.facts.symbol, requireSealableEvidence(item, index));
  });

  if (releaseOutcomeEvidence) {
    selection.items.forEach((item, index) => {
      const subject = `$.selection.items[${index}].facts.symbol`;
      const ledger = ledgerRecords.get(item.facts.market) as IngestDayRecord;
      const evidence = evidenceBySymbol.get(item.facts.symbol) as EvidenceFacts;
      pushRevision({
        factRevisionId: factRevisionId(marketDateTaipei, "evidence", item.facts.symbol, revision, subject),
        factClass: "evidence_coverage",
        worldPublishedAt: ledger.worldPublishedAt as string,
        platformReceivedAt: ledger.platformReceivedAt as string,
        observedAt: ledger.platformReceivedAt as string,
        sourceRevision,
        rightsScope,
        payload: { symbol: item.facts.symbol, priceBasis: REQUIRED_PRICE_BASIS, ...evidence },
      });
    });
  }

  const sealedSymbols = new Set(selection.items.map((item) => item.facts.symbol));
  symbolicFacts.forEach((fact, index) => {
    const subject = `$.symbolicFacts[${index}]`;
    if (!sealedSymbols.has(fact.symbol)) {
      refuse("symbolic-fact-invalid", `${subject}.symbol`, `${fact.symbol} is not part of this sealed selection`);
    }
    if (!isRealIsoDate(fact.natalEpochDate)) {
      refuse("symbolic-fact-invalid", `${subject}.natalEpochDate`, "the natal epoch must be a real calendar day");
    }
    requireInstant(fact.worldPublishedAt, `${subject}.worldPublishedAt`);
    requireInstant(fact.platformReceivedAt, `${subject}.platformReceivedAt`);
    requireInstant(fact.observedAt, `${subject}.observedAt`);
    if (instantMs(fact.platformReceivedAt) < instantMs(fact.worldPublishedAt)) {
      refuse(
        "symbolic-fact-invalid",
        `${subject}.platformReceivedAt`,
        "captured before it became a public fact; that is a corrupted capture, not evidence",
      );
    }
    pushRevision({
      factRevisionId: factRevisionId(marketDateTaipei, "natal", fact.symbol, revision, `${subject}.symbol`),
      factClass: "company_static_longitude",
      worldPublishedAt: fact.worldPublishedAt,
      platformReceivedAt: fact.platformReceivedAt,
      observedAt: fact.observedAt,
      sourceRevision: fact.sourceRevision,
      rightsScope: fact.rightsScope,
      payload: {
        symbol: fact.symbol,
        natalEpochDate: fact.natalEpochDate,
        longitudesDegrees: { ...fact.longitudesDegrees },
      },
    });
  });

  revisions.sort((a, b) => (a.factRevisionId < b.factRevisionId ? -1 : a.factRevisionId > b.factRevisionId ? 1 : 0));

  const bundle: FactBundle = {
    bundleVersion: BUNDLE_VERSION,
    marketDateTaipei,
    manifestRevision: revision,
    supersedesManifestId,
    attestations: FACT_BUNDLE_ATTESTATIONS,
    revisions,
  };

  // ---- Gates 1, 2, 3 over the assembled bundle ---------------------------
  assertBundleSurfaceIsFactOnly(bundle);

  // ---- Gate 4c: historical knowability, per revision ---------------------
  bundle.revisions.forEach((entry, index) => {
    if (instantMs(entry.worldPublishedAt) > instantMs(evidenceCutoffAt)) {
      refuse(
        "evidence-not-knowable",
        `$.revisions[${index}].worldPublishedAt`,
        `${entry.worldPublishedAt} is later than evidenceCutoffAt ${evidenceCutoffAt}; platform_received_at never advances it`,
      );
    }
  });

  const interactionIds = bundle.revisions.filter((entry) => entry.role === "interaction").map((entry) => entry.factRevisionId);
  const outcomeIds = bundle.revisions.filter((entry) => entry.role === "outcome").map((entry) => entry.factRevisionId);
  if (interactionIds.length === 0) {
    refuse("evidence-not-knowable", "$.interactionFactRevisionIds", "nothing knowable to seal; the release is refused");
  }
  if (new Set([...interactionIds, ...outcomeIds]).size !== bundle.revisions.length) {
    refuse("identifier-invalid", "$.revisions", "fact revision ids must be unique inside a bundle");
  }

  const marketSessionId = `mkts_tw_${compactDate(marketDateTaipei)}_regular`;
  if (!MARKET_SESSION_ID_PATTERN.test(marketSessionId)) {
    refuse("identifier-invalid", "$.marketSessionId", `${marketSessionId} does not match the contract pattern`);
  }

  const interactionFactSetDigest = computeSetDigest(interactionIds);
  const outcomeEvidenceSetDigest = computeSetDigest(outcomeIds);
  const objectHash = jcsDigest(bundle as unknown as JsonValue);

  const manifestSuffix = revision === 1 ? "" : `.r${revision}`;
  const bundleFileName = `bundle.v1${manifestSuffix}.json`;
  const manifestFileName = `manifest.v1${manifestSuffix}.json`;

  const manifestId = `fm_${compactDate(marketDateTaipei)}_r${revision}_${interactionFactSetDigest.slice(7, 19)}`;
  if (!MANIFEST_ID_PATTERN.test(manifestId)) {
    refuse("identifier-invalid", "$.manifestId", `${manifestId} does not match the contract pattern`);
  }

  const objectUri = `${producer.objectBaseUri.replace(/\/+$/, "")}/${marketDateTaipei}/${bundleFileName}`;

  const withoutHash: Omit<FactManifestEnvelope, "manifestHash"> = {
    contractVersion: CONTRACT_VERSION,
    modeDomain: MODE_DOMAIN,
    jurisdiction: JURISDICTION,
    manifestId,
    signatureKeyId: producer.signatureKeyId,
    sealedAt,
    marketSessionId,
    marketDateTaipei,
    marketCalendarRevision: producer.marketCalendarRevision,
    interactionCutoffAt,
    evidenceCutoffAt,
    finalityPolicyRevision: producer.finalityPolicyRevision,
    clockAuthorityRevision: producer.clockAuthorityRevision,
    rightsManifestId: producer.rightsManifestId,
    licenseClass: producer.licenseClass,
    rightsValidFrom,
    rightsValidUntil,
    permittedPurposes: [...producer.permittedPurposes],
    interactionFactRevisionIds: [...interactionIds].sort(),
    interactionFactSetDigest,
    outcomeEvidenceRevisionIds: [...outcomeIds].sort(),
    outcomeEvidenceSetDigest,
    objectUri,
    objectHash,
  };

  const envelope: FactManifestEnvelope = {
    ...withoutHash,
    manifestHash: computeManifestHash(withoutHash as unknown as Record<string, JsonValue>),
  };

  // ---- Structural conformance, before anything is written ----------------
  const schemaErrors = validateEnvelopeAgainstSchema(envelope);
  if (schemaErrors.length > 0) {
    refuse("schema-validation-failed", "$", schemaErrors.join("; "));
  }
  if (computeManifestHash(envelope as unknown as Record<string, JsonValue>) !== envelope.manifestHash) {
    refuse("digest-mismatch", "$.manifestHash", "recomputed manifestHash does not match the declared value");
  }
  if (computeSetDigest(envelope.interactionFactRevisionIds) !== envelope.interactionFactSetDigest) {
    refuse("digest-mismatch", "$.interactionFactSetDigest", "recomputed interaction set digest does not match");
  }
  if (computeSetDigest(envelope.outcomeEvidenceRevisionIds) !== envelope.outcomeEvidenceSetDigest) {
    refuse("digest-mismatch", "$.outcomeEvidenceSetDigest", "recomputed outcome set digest does not match");
  }
  if (jcsDigest(bundle as unknown as JsonValue) !== envelope.objectHash) {
    refuse("digest-mismatch", "$.objectHash", "recomputed bundle digest does not match");
  }

  return { envelope, bundle, manifestFileName, bundleFileName };
}

/* ------------------------------------------------------------------ *
 * Zero-dependency structural validation against contracts/fact-manifest
 * ------------------------------------------------------------------ */

type JsonSchemaNode = Record<string, unknown>;

const SCHEMA_PATH = fileURLToPath(new URL("../contracts/fact-manifest/schema.json", import.meta.url));

let cachedSchema: JsonSchemaNode | null = null;

export function factManifestSchema(): JsonSchemaNode {
  if (!cachedSchema) cachedSchema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8")) as JsonSchemaNode;
  return cachedSchema;
}

/**
 * Keywords this validator really implements. `format` is deliberately NOT
 * asserted — spec-default 2020-12 behaviour, matching the consumer-side
 * validator in tests/fact-manifest-contract.test.ts. Anything the schema uses
 * that is not listed here throws instead of being silently skipped, so a future
 * schema keyword can never produce a vacuous pass here.
 */
const IMPLEMENTED_KEYWORDS = new Set([
  "$ref",
  "additionalProperties",
  "allOf",
  "anyOf",
  "const",
  "else",
  "enum",
  "if",
  "items",
  "maxItems",
  "maxLength",
  "minItems",
  "minLength",
  "not",
  "oneOf",
  "pattern",
  "properties",
  "required",
  "then",
  "type",
  "uniqueItems",
]);

const ANNOTATION_KEYWORDS = new Set([
  "$comment",
  "$defs",
  "$id",
  "$schema",
  "default",
  "deprecated",
  "description",
  "examples",
  "format",
  "title",
]);

const isSchemaObject = (value: unknown): value is JsonSchemaNode =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function assertKeywordsAreImplemented(node: unknown, path: string): void {
  if (!isSchemaObject(node)) return;
  for (const [keyword, child] of Object.entries(node)) {
    if (!IMPLEMENTED_KEYWORDS.has(keyword) && !ANNOTATION_KEYWORDS.has(keyword)) {
      refuse(
        "unsupported-schema-keyword",
        `${path}/${keyword}`,
        "this validator does not implement the keyword; refusing to report a vacuous pass",
      );
    }
    if (keyword === "properties" || keyword === "$defs") {
      if (isSchemaObject(child)) {
        for (const [key, sub] of Object.entries(child)) assertKeywordsAreImplemented(sub, `${path}/${keyword}/${key}`);
      }
      continue;
    }
    if (keyword === "allOf" || keyword === "anyOf" || keyword === "oneOf") {
      if (Array.isArray(child)) child.forEach((sub, index) => assertKeywordsAreImplemented(sub, `${path}/${keyword}/${index}`));
      continue;
    }
    if (["items", "not", "if", "then", "else"].includes(keyword)) {
      if (!isSchemaObject(child)) {
        refuse("unsupported-schema-keyword", `${path}/${keyword}`, "only a single subschema object is supported here");
      }
      assertKeywordsAreImplemented(child, `${path}/${keyword}`);
      continue;
    }
    if (keyword === "additionalProperties" && child !== false) {
      refuse("unsupported-schema-keyword", `${path}/additionalProperties`, "only `false` is supported");
    }
  }
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(expected: string, value: unknown): boolean {
  if (expected === "number") return typeof value === "number";
  if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
  return jsonTypeOf(value) === expected;
}

function resolveLocalRef(ref: string, root: JsonSchemaNode, path: string): JsonSchemaNode {
  if (!ref.startsWith("#/")) {
    refuse("unsupported-schema-keyword", `${path}/$ref`, `only local refs are supported, got ${ref}`);
  }
  let node: unknown = root;
  for (const segment of ref.slice(2).split("/")) {
    if (!isSchemaObject(node)) refuse("unsupported-schema-keyword", `${path}/$ref`, `cannot resolve ${ref}`);
    node = (node as JsonSchemaNode)[segment.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  if (!isSchemaObject(node)) refuse("unsupported-schema-keyword", `${path}/$ref`, `cannot resolve ${ref}`);
  return node as JsonSchemaNode;
}

function validateNode(
  node: JsonSchemaNode,
  value: unknown,
  root: JsonSchemaNode,
  path: string,
  errors: string[],
): void {
  if (typeof node.$ref === "string") validateNode(resolveLocalRef(node.$ref, root, path), value, root, path, errors);

  if ("const" in node && JSON.stringify(node.const) !== JSON.stringify(value)) {
    errors.push(`${path}: expected const ${JSON.stringify(node.const)}`);
  }
  if (Array.isArray(node.enum) && !node.enum.some((c) => JSON.stringify(c) === JSON.stringify(value))) {
    errors.push(`${path}: not in enum`);
  }
  if (typeof node.type === "string" && !typeMatches(node.type, value)) {
    errors.push(`${path}: expected type ${node.type}, got ${jsonTypeOf(value)}`);
  }

  if (typeof value === "string") {
    const length = Array.from(value).length;
    if (typeof node.minLength === "number" && length < node.minLength) {
      errors.push(`${path}: shorter than minLength ${node.minLength}`);
    }
    if (typeof node.maxLength === "number" && length > node.maxLength) {
      errors.push(`${path}: longer than maxLength ${node.maxLength}`);
    }
    if (typeof node.pattern === "string" && !new RegExp(node.pattern, "u").test(value)) {
      errors.push(`${path}: does not match pattern ${node.pattern}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof node.minItems === "number" && value.length < node.minItems) {
      errors.push(`${path}: fewer than minItems ${node.minItems}`);
    }
    if (typeof node.maxItems === "number" && value.length > node.maxItems) {
      errors.push(`${path}: more than maxItems ${node.maxItems}`);
    }
    if (node.uniqueItems === true && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      errors.push(`${path}: items are not unique`);
    }
    if (isSchemaObject(node.items)) {
      value.forEach((item, index) => validateNode(node.items as JsonSchemaNode, item, root, `${path}[${index}]`, errors));
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const properties = node.properties as Record<string, JsonSchemaNode> | undefined;
    if (Array.isArray(node.required)) {
      for (const key of node.required) {
        if (!Object.prototype.hasOwnProperty.call(object, String(key))) {
          errors.push(`${path}: missing required property ${String(key)}`);
        }
      }
    }
    if (properties) {
      for (const [key, sub] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(object, key)) {
          validateNode(sub, object[key], root, `${path}.${key}`, errors);
        }
      }
    }
    if (node.additionalProperties === false) {
      for (const key of Object.keys(object)) {
        if (!properties || !Object.prototype.hasOwnProperty.call(properties, key)) {
          errors.push(`${path}: additional property ${key} is not allowed`);
        }
      }
    }
  }

  if (Array.isArray(node.allOf)) {
    for (const sub of node.allOf) validateNode(sub as JsonSchemaNode, value, root, path, errors);
  }
  if (Array.isArray(node.anyOf)) {
    const matched = node.anyOf.some((sub) => subschemaMatches(sub as JsonSchemaNode, value, root));
    if (!matched) errors.push(`${path}: matches no anyOf branch`);
  }
  if (Array.isArray(node.oneOf)) {
    const matched = node.oneOf.filter((sub) => subschemaMatches(sub as JsonSchemaNode, value, root)).length;
    if (matched !== 1) errors.push(`${path}: matched ${matched} oneOf branches, expected exactly 1`);
  }
  if (isSchemaObject(node.not) && subschemaMatches(node.not, value, root)) {
    errors.push(`${path}: must not match the "not" subschema`);
  }
  if (isSchemaObject(node.if)) {
    const branch = subschemaMatches(node.if, value, root) ? node.then : node.else;
    if (isSchemaObject(branch)) validateNode(branch, value, root, path, errors);
  }
}

function subschemaMatches(node: JsonSchemaNode, value: unknown, root: JsonSchemaNode): boolean {
  const errors: string[] = [];
  validateNode(node, value, root, "$", errors);
  return errors.length === 0;
}

/**
 * Structural validation of one envelope against
 * `contracts/fact-manifest/schema.json`. Returns the (empty when conformant)
 * list of errors; the emit path treats a non-empty list as a refusal.
 */
export function validateEnvelopeAgainstSchema(envelope: unknown): string[] {
  const root = factManifestSchema();
  assertKeywordsAreImplemented(root, "#");
  const errors: string[] = [];
  validateNode(root, envelope, root, "$", errors);
  return errors;
}

/* ------------------------------------------------------------------ *
 * Emit
 * ------------------------------------------------------------------ */

export const DEFAULT_DAILY_FACTS_ROOT = fileURLToPath(new URL("../contracts/daily-facts", import.meta.url));

export type EmitFactManifestOptions = BuildFactManifestOptions & {
  /** Defaults to `contracts/daily-facts` inside this repository. */
  outputRoot?: string;
};

export type EmittedFactManifest = BuiltFactManifest & {
  manifestPath: string;
  bundlePath: string;
};

/**
 * Gate 5: writes the sealed bundle and manifest as read-only (0444) files and
 * NEVER overwrites an existing one. The bytes on disk are exactly the JCS
 * canonical form, so `sha256(file)` equals `objectHash` for the bundle and the
 * hash a consumer recomputes for the manifest — no reformatting step in between.
 */
export function emitFactManifest(options: EmitFactManifestOptions): EmittedFactManifest {
  const built = buildFactManifest(options);
  const root = options.outputRoot ?? DEFAULT_DAILY_FACTS_ROOT;
  const directory = join(root, built.envelope.marketDateTaipei);
  mkdirSync(directory, { recursive: true });

  const bundlePath = join(directory, built.bundleFileName);
  const manifestPath = join(directory, built.manifestFileName);

  // The bundle is sealed first so `objectHash` always refers to bytes that
  // already exist; a later manifest refusal leaves the read-only bundle in
  // place rather than deleting an artifact behind the operator's back.
  writeSealedFile(bundlePath, canonicalizeJcs(built.bundle as unknown as JsonValue));
  writeSealedFile(manifestPath, canonicalizeJcs(built.envelope as unknown as JsonValue));

  return { ...built, manifestPath, bundlePath };
}

function writeSealedFile(path: string, contents: string): void {
  try {
    writeFileSync(path, contents, { encoding: "utf8", mode: 0o444, flag: "wx" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      refuse(
        "manifest-would-be-overwritten",
        path,
        "a sealed artifact already exists; publish a correction as a new revision that supersedes it",
      );
    }
    throw error;
  }
}

/* ------------------------------------------------------------------ *
 * CLI: npm run studio:emit-facts -- <seal-request.json>
 * ------------------------------------------------------------------ */

type SealRequestFile = Omit<BuildFactManifestOptions, "ingestDayLookup"> & { outputRoot?: string };

function runCli(argv: readonly string[]): number {
  const requestPath = argv[0];
  if (!requestPath) {
    process.stderr.write(
      "usage: npm run studio:emit-facts -- <seal-request.json>\n" +
        "The request file supplies the DailyFiveSelection, the producer identity " +
        "(signing key, calendar/finality/clock revisions, rights manifest, licence, " +
        "purposes, public bundle base URI) and the sealed/evidence-cutoff instants. " +
        "There are no defaults: an unissued identity is refused, not substituted.\n",
    );
    return 2;
  }
  try {
    const request = JSON.parse(readFileSync(requestPath, "utf8")) as SealRequestFile;
    const emitted = emitFactManifest(request);
    process.stdout.write(`${emitted.manifestPath}\n${emitted.bundlePath}\n`);
    return 0;
  } catch (error) {
    if (error instanceof FactManifestSealRefusedError) {
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
}

const invokedFile = process.argv[1] ? basename(process.argv[1]) : "";
if (invokedFile === "fact-manifest.ts" || invokedFile === "fact-manifest.js") {
  process.exitCode = runCli(process.argv.slice(2));
}
