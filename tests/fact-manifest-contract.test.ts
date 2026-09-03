import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

/**
 * Contract tests for contracts/fact-manifest/schema.json.
 *
 * Why hand-rolled instead of ajv: package.json devDependencies DECLARES neither
 * ajv nor ajv-formats, so nothing here may depend on one being installed.
 * (What is on disk is a different question, and the earlier claim that the only
 * copy is eslint's draft-07 ajv 6.15.0 was simply wrong: remotion -> webpack ->
 * schema-utils also hoists ajv 8.x, whose `dist/2020.js` does evaluate 2020-12.
 * That copy is used below as an OPPORTUNISTIC oracle — see the cross-check test
 * near the end of this file — but only ever as a bonus: it is an undeclared
 * transitive dependency, so its absence must skip, never fail.)
 *
 * The primary validator is therefore zero-dependency, covers exactly the
 * keywords this schema uses, and deliberately treats `format` as an ANNOTATION
 * rather than an assertion — i.e. it behaves like a spec-default 2020-12
 * validator. That is the whole point: every string constraint asserted below
 * must hold without format assertion turned on.
 *
 * A hand-rolled validator has two distinct false-green modes and both are
 * guarded below: (1) a keyword the schema uses that the validator never
 * implements, and (2) a keyword it does implement but whose VALUE SHAPE it
 * mishandles — e.g. draft-07 tuple-form `items: [ … ]`, where `typeof [] ===
 * "object"` used to make every array element be validated against the array
 * itself, constraining nothing at all.
 */

const SCHEMA_URL = new URL("../contracts/fact-manifest/schema.json", import.meta.url);
const EXAMPLE_URL = new URL(
  "../contracts/fact-manifest/examples/illustrative-envelope.not-a-conformance-fixture.json",
  import.meta.url,
);
const EXAMPLES_README_URL = new URL("../contracts/fact-manifest/examples/README.md", import.meta.url);
const CONTRACT_README_URL = new URL("../contracts/fact-manifest/README.md", import.meta.url);
const ADR_URL = new URL("../docs/adr/0001-fact-manifest-contract-ownership.md", import.meta.url);

type JsonSchema = Record<string, unknown>;
type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

const schema = JSON.parse(readFileSync(SCHEMA_URL, "utf8")) as JsonSchema;
const example = JSON.parse(readFileSync(EXAMPLE_URL, "utf8")) as Record<string, JsonValue>;
const examplesReadme = readFileSync(EXAMPLES_README_URL, "utf8");
const contractReadme = readFileSync(CONTRACT_README_URL, "utf8");
const adr = readFileSync(ADR_URL, "utf8");

const UTC_INSTANT_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$";
const UTC_DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}$";
const EMPTY_SET_DIGEST = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Values an independent reviewer showed a spec-default validator accepted. */
const REJECTED_TIME_VALUES = ["", "yesterday-ish", "not-a-date", "2026-07-24", "2026-07-24T12:00:00+08:00"];

// ---------------------------------------------------------------------------
// zero-dependency validator: only the keywords this schema actually uses
// ---------------------------------------------------------------------------

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(expected: string, value: unknown): boolean {
  const actual = typeOf(value);
  if (expected === "number") return actual === "number" || actual === "integer";
  return actual === expected;
}

function resolveRef(ref: string, root: JsonSchema): JsonSchema {
  assert.ok(ref.startsWith("#/"), `only local refs are supported, got ${ref}`);
  let node: unknown = root;
  for (const rawSegment of ref.slice(2).split("/")) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    assert.ok(node && typeof node === "object", `cannot resolve ${ref}`);
    node = (node as Record<string, unknown>)[segment];
  }
  assert.ok(node && typeof node === "object", `ref ${ref} does not resolve to a schema`);
  return node as JsonSchema;
}

// ---------------------------------------------------------------------------
// keyword VALUE SHAPES — false-green mode (2)
//
// Knowing a keyword's NAME is not the same as handling its VALUE. The
// demonstrated hole: rewrite `properties.permittedPurposes.items` in draft-07
// tuple form, `[{ … }]`. `typeof [] === "object"`, so the old
// `typeof node.items === "object"` branch validated every array ELEMENT against
// the ARRAY ITSELF — a subschema with no assertions — and the whole suite
// stayed green while `permittedPurposes: ["BADPURPOSE!!"]` (which violates
// ^[a-z][a-z0-9_]{2,63}$) was accepted. A real 2020-12 validator refuses to
// even compile that schema ("items must be object,boolean").
//
// So every keyword this validator claims to implement has its value shape
// asserted, and an unsupported shape fails LOUDLY and by path — both
// statically (keywordValueShapeProblems) and at validation time (validate()
// throws rather than silently vacuum-passing).
// ---------------------------------------------------------------------------

/** The type names JSON Schema's `type` keyword may carry. */
const JSON_SCHEMA_TYPE_NAMES = new Set(["null", "boolean", "object", "array", "number", "string", "integer"]);

/** Implemented keywords whose value must be a MAP of subschemas. */
const IMPLEMENTED_MAP_OF_SCHEMAS = ["properties", "$defs"] as const;
/** Implemented keywords whose value must be a non-empty ARRAY of subschemas. */
const IMPLEMENTED_LIST_OF_SCHEMAS = ["allOf", "anyOf", "oneOf"] as const;
/** Implemented keywords whose value must be a SINGLE subschema object. */
const IMPLEMENTED_SINGLE_SCHEMA = ["items", "not", "if", "then", "else"] as const;
/** Implemented keywords whose value must be a non-negative integer. */
const IMPLEMENTED_COUNT_KEYWORDS = ["minLength", "maxLength", "minItems", "maxItems"] as const;

function isPlainSchemaObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeShape(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Problems with the VALUE of a keyword this file's validator implements, for a
 * single schema node. Empty means every implemented keyword on this node carries
 * a shape `validate()` really handles.
 */
function keywordValueShapeProblemsAt(node: JsonSchema, path: string): string[] {
  const problems: string[] = [];
  const bad = (keyword: string, expected: string): void => {
    problems.push(
      `${path}/${keyword}: unsupported value shape (expected ${expected}, got ${describeShape(node[keyword])})`,
    );
  };

  if ("$ref" in node) {
    if (typeof node.$ref !== "string") bad("$ref", "string");
    else if (!node.$ref.startsWith("#/")) problems.push(`${path}/$ref: only local #/… refs are supported`);
  }
  if ("enum" in node) {
    if (!Array.isArray(node.enum)) bad("enum", "array of values");
    else if (node.enum.length === 0) problems.push(`${path}/enum: empty enum can never match anything`);
  }
  if ("type" in node) {
    if (typeof node.type !== "string" && !Array.isArray(node.type)) bad("type", "string or array of strings");
    else {
      for (const name of Array.isArray(node.type) ? node.type : [node.type]) {
        if (typeof name !== "string" || !JSON_SCHEMA_TYPE_NAMES.has(name)) {
          problems.push(`${path}/type: unknown type name ${JSON.stringify(name)}`);
        }
      }
    }
  }
  for (const keyword of IMPLEMENTED_COUNT_KEYWORDS) {
    if (keyword in node && !isNonNegativeInteger(node[keyword])) bad(keyword, "non-negative integer");
  }
  if ("pattern" in node) {
    if (typeof node.pattern !== "string") bad("pattern", "string");
    else {
      try {
        new RegExp(node.pattern, "u");
      } catch {
        problems.push(`${path}/pattern: not a valid unicode regular expression`);
      }
    }
  }
  if ("uniqueItems" in node && typeof node.uniqueItems !== "boolean") bad("uniqueItems", "boolean");
  if ("required" in node) {
    if (!Array.isArray(node.required)) bad("required", "array of strings");
    else {
      for (const key of node.required) {
        if (typeof key !== "string") problems.push(`${path}/required: non-string entry ${JSON.stringify(key)}`);
      }
    }
  }
  for (const keyword of IMPLEMENTED_MAP_OF_SCHEMAS) {
    if (!(keyword in node)) continue;
    const container = node[keyword];
    if (!isPlainSchemaObject(container)) {
      bad(keyword, "object mapping names to subschemas");
      continue;
    }
    for (const [key, sub] of Object.entries(container as Record<string, unknown>)) {
      if (!isPlainSchemaObject(sub)) {
        problems.push(
          `${path}/${keyword}/${key}: unsupported value shape (expected subschema object, got ${describeShape(sub)})`,
        );
      }
    }
  }
  for (const keyword of IMPLEMENTED_LIST_OF_SCHEMAS) {
    if (!(keyword in node)) continue;
    const container = node[keyword];
    if (!Array.isArray(container)) {
      bad(keyword, "non-empty array of subschemas");
      continue;
    }
    if (container.length === 0) problems.push(`${path}/${keyword}: empty array of subschemas`);
    container.forEach((sub, index) => {
      if (!isPlainSchemaObject(sub)) {
        problems.push(
          `${path}/${keyword}/${index}: unsupported value shape (expected subschema object, got ${describeShape(sub)})`,
        );
      }
    });
  }
  for (const keyword of IMPLEMENTED_SINGLE_SCHEMA) {
    if (!(keyword in node)) continue;
    if (!isPlainSchemaObject(node[keyword])) {
      // This is the draft-07 tuple-form `items` hole, plus the 2020-12 boolean
      // subschema forms (`items: true` / `items: false`) this file never wrote.
      bad(keyword, "single subschema object (draft-07 tuple form and boolean subschemas are not supported)");
    }
  }
  if ("additionalProperties" in node && node.additionalProperties !== false) {
    problems.push(
      `${path}/additionalProperties: only \`false\` is implemented, got ${describeShape(node.additionalProperties)}`,
    );
  }
  return problems;
}

function validate(node: JsonSchema, value: unknown, root: JsonSchema, path: string, errors: string[]): void {
  const shapeProblems = keywordValueShapeProblemsAt(node, path);
  if (shapeProblems.length > 0) {
    // Loud, not silent: a shape this validator cannot honour would otherwise be
    // skipped and report a vacuous pass on an envelope a real validator rejects.
    throw new Error(`this validator cannot evaluate the schema at ${path}: ${shapeProblems.join("; ")}`);
  }

  if (typeof node.$ref === "string") {
    validate(resolveRef(node.$ref, root), value, root, path, errors);
  }

  if ("const" in node && !deepEqual(node.const, value)) {
    errors.push(`${path}: expected const ${JSON.stringify(node.const)}`);
  }
  if (Array.isArray(node.enum) && !node.enum.some((candidate) => deepEqual(candidate, value))) {
    errors.push(`${path}: not in enum`);
  }
  if (typeof node.type === "string" && !typeMatches(node.type, value)) {
    errors.push(`${path}: expected type ${node.type}, got ${typeOf(value)}`);
  }
  if (Array.isArray(node.type) && !node.type.some((t) => typeMatches(String(t), value))) {
    errors.push(`${path}: expected one of types ${node.type.join("|")}, got ${typeOf(value)}`);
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
    // `format` is intentionally NOT asserted — spec-default 2020-12 behaviour.
  }

  if (Array.isArray(value)) {
    if (typeof node.minItems === "number" && value.length < node.minItems) {
      errors.push(`${path}: fewer than minItems ${node.minItems}`);
    }
    if (typeof node.maxItems === "number" && value.length > node.maxItems) {
      errors.push(`${path}: more than maxItems ${node.maxItems}`);
    }
    if (node.uniqueItems === true) {
      const seen = new Set(value.map((item) => JSON.stringify(item)));
      if (seen.size !== value.length) errors.push(`${path}: items are not unique`);
    }
    // `isPlainSchemaObject`, not `typeof … === "object"`: the latter is also true
    // for a draft-07 tuple-form array, which made every element be checked
    // against the array itself. The shape guard at the top of validate() has
    // already thrown in that case; this keeps the two in agreement.
    if (isPlainSchemaObject(node.items)) {
      value.forEach((item, index) => {
        validate(node.items as JsonSchema, item, root, `${path}[${index}]`, errors);
      });
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const properties = (node.properties as Record<string, JsonSchema> | undefined) ?? undefined;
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
          validate(sub, object[key], root, `${path}.${key}`, errors);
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
    for (const sub of node.allOf) validate(sub as JsonSchema, value, root, path, errors);
  }
  if (Array.isArray(node.anyOf)) {
    const ok = node.anyOf.some((sub) => isValid(sub as JsonSchema, value, root));
    if (!ok) errors.push(`${path}: matches no anyOf branch`);
  }
  if (Array.isArray(node.oneOf)) {
    const matched = node.oneOf.filter((sub) => isValid(sub as JsonSchema, value, root)).length;
    if (matched !== 1) errors.push(`${path}: matched ${matched} oneOf branches, expected exactly 1`);
  }
  if (isPlainSchemaObject(node.not)) {
    if (isValid(node.not as JsonSchema, value, root)) errors.push(`${path}: must not match "not" subschema`);
  }
  if (isPlainSchemaObject(node.if)) {
    const branch = isValid(node.if as JsonSchema, value, root) ? node.then : node.else;
    if (isPlainSchemaObject(branch)) validate(branch as JsonSchema, value, root, path, errors);
  }
}

function isValid(node: JsonSchema, value: unknown, root: JsonSchema): boolean {
  const errors: string[] = [];
  validate(node, value, root, "$", errors);
  return errors.length === 0;
}

/** Full-envelope validation against an ARBITRARY root, so a mutated clone can be probed. */
function errorsForAgainst(root: JsonSchema, value: unknown): string[] {
  const errors: string[] = [];
  validate(root, value, root, "$", errors);
  return errors;
}

function errorsFor(value: unknown): string[] {
  return errorsForAgainst(schema, value);
}

function withField(field: string, value: JsonValue): Record<string, JsonValue> {
  return { ...example, [field]: value };
}

const cloneSchema = (): JsonSchema => JSON.parse(JSON.stringify(schema)) as JsonSchema;

// ---------------------------------------------------------------------------
// schema introspection — guards DERIVED from the schema, not hand-kept lists
//
// A hand-kept field list only pins the fields that were known when it was
// written: an independent reviewer showed that adding a fresh time field with
// `format: date-time` and no pattern kept the whole suite green, i.e. the very
// fail-open the guard exists to prevent could walk back in through any new
// field. Everything below therefore walks the schema itself.
// ---------------------------------------------------------------------------

type SchemaNode = { path: string; node: JsonSchema };

/** Keywords whose value is a MAP of subschemas. */
const MAP_OF_SCHEMAS = ["properties", "$defs", "patternProperties", "dependentSchemas"] as const;
/** Keywords whose value is an ARRAY of subschemas. */
const LIST_OF_SCHEMAS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
/** Keywords whose value is a SINGLE subschema. */
const SINGLE_SCHEMA = [
  "items",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "additionalProperties",
  "unevaluatedItems",
  "unevaluatedProperties",
] as const;

function isSchemaObject(value: unknown): value is JsonSchema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every schema node reachable from `node`, each with a JSON-pointer-ish path. */
function walkSchemaNodes(node: JsonSchema, path = "#"): SchemaNode[] {
  const found: SchemaNode[] = [{ path, node }];
  for (const keyword of MAP_OF_SCHEMAS) {
    const container = node[keyword];
    if (!isSchemaObject(container)) continue;
    for (const [key, sub] of Object.entries(container)) {
      if (isSchemaObject(sub)) found.push(...walkSchemaNodes(sub, `${path}/${keyword}/${key}`));
    }
  }
  for (const keyword of LIST_OF_SCHEMAS) {
    const container = node[keyword];
    if (!Array.isArray(container)) continue;
    container.forEach((sub, index) => {
      if (isSchemaObject(sub)) found.push(...walkSchemaNodes(sub, `${path}/${keyword}/${index}`));
    });
  }
  for (const keyword of SINGLE_SCHEMA) {
    const sub = node[keyword];
    if (isSchemaObject(sub)) found.push(...walkSchemaNodes(sub, `${path}/${keyword}`));
  }
  return found;
}

/** The canonical pattern each time-ish `format` must be backed by. */
const TIME_FORMAT_PATTERNS: Record<string, string> = {
  "date-time": UTC_INSTANT_PATTERN,
  date: UTC_DATE_PATTERN,
};

function timeFormatNodes(root: JsonSchema): SchemaNode[] {
  return walkSchemaNodes(root).filter(
    ({ node }) => typeof node.format === "string" && node.format in TIME_FORMAT_PATTERNS,
  );
}

/**
 * Like walkSchemaNodes, but also follows local `$ref`s, so a time field whose
 * constraints live behind `#/$defs/...` is still discovered. Each `$ref` is
 * followed at most once per walk, which terminates on recursive schemas.
 */
function walkSchemaNodesResolving(
  node: JsonSchema,
  root: JsonSchema,
  path: string,
  seenRefs: Set<string> = new Set(),
): SchemaNode[] {
  const found = walkSchemaNodes(node, path);
  for (const entry of [...found]) {
    const ref = entry.node.$ref;
    if (typeof ref !== "string" || seenRefs.has(ref)) continue;
    seenRefs.add(ref);
    found.push(...walkSchemaNodesResolving(resolveRef(ref, root), root, `${entry.path}->${ref}`, seenRefs));
  }
  return found;
}

type TimeFieldKind = "date-time" | "date";

/**
 * The envelope's time fields, DERIVED from the schema rather than hand-listed.
 *
 * A hand-kept list is the same drift the N1 guard exists to kill, one layer
 * down: a new time field added the RIGHT way (pattern + minLength) passes N1 but
 * would be silently missing from the calendar-validity check and the example
 * check, because those iterated a list nobody updated. Everything downstream
 * therefore reads this map, and README item 16 is asserted to match it exactly.
 */
function derivedTimeFields(root: JsonSchema): Map<string, TimeFieldKind> {
  const derived = new Map<string, TimeFieldKind>();
  const properties = (root.properties as Record<string, JsonSchema> | undefined) ?? {};
  for (const [field, sub] of Object.entries(properties)) {
    for (const { path, node } of walkSchemaNodesResolving(sub, root, `#/properties/${field}`)) {
      const format = node.format;
      if (typeof format !== "string" || !(format in TIME_FORMAT_PATTERNS)) continue;
      const kind = format as TimeFieldKind;
      const already = derived.get(field);
      if (already !== undefined && already !== kind) {
        throw new Error(`${path}: field ${field} declares both ${already} and ${kind}; classify it explicitly`);
      }
      derived.set(field, kind);
    }
  }
  return derived;
}

const TIME_FIELD_KINDS = derivedTimeFields(schema);
const fieldsOfKind = (kind: TimeFieldKind): string[] =>
  [...TIME_FIELD_KINDS.entries()]
    .filter(([, value]) => value === kind)
    .map(([field]) => field)
    .sort();

/** Every field in the envelope that carries a point in time (schema-derived). */
const INSTANT_FIELDS: string[] = fieldsOfKind("date-time");
const DATE_FIELDS: string[] = fieldsOfKind("date");
const TIME_FIELDS: string[] = [...INSTANT_FIELDS, ...DATE_FIELDS];

/**
 * Every node in the schema that declares a time-ish `format` must also carry
 * `pattern` + `minLength`, because 2020-12 leaves `format` as an annotation.
 * Returns one message per violation; empty means the schema is clean.
 */
function timeFieldGuardProblems(root: JsonSchema): string[] {
  const problems: string[] = [];
  const hits = timeFormatNodes(root);
  if (hits.length === 0) {
    problems.push("#: no date/date-time format declared anywhere — the derived guard would be vacuous");
  }
  for (const { path, node } of hits) {
    const format = String(node.format);
    if (typeof node.pattern !== "string") {
      problems.push(`${path}: format ${format} without pattern — a spec-default validator would accept ""`);
    } else if (node.pattern !== TIME_FORMAT_PATTERNS[format]) {
      problems.push(`${path}: pattern drifted from the canonical shape for format ${format}`);
    }
    if (typeof node.minLength !== "number") {
      problems.push(`${path}: format ${format} without minLength`);
    } else if (node.minLength <= 0) {
      problems.push(`${path}: minLength ${node.minLength} does not reject the empty string`);
    }
  }
  return problems;
}

/**
 * The envelope fields README item 16 (the "parse every time field to a real
 * instant" consumer MUST) actually enumerates. Derived by reading the item and
 * keeping the backticked tokens that are real top-level schema properties, so
 * the prose stays the second, independent list — and any disagreement with
 * `TIME_FIELD_KINDS` is a drift failure in whichever direction it happens:
 * a new time field the docs never learned about, or a documented one whose
 * `format` quietly disappeared from the schema.
 */
function readmeItem16Fields(): string[] {
  const item = mustSection()
    .split(/\n(?=\d+\.\s)/)
    .find((entry) => /^16\.\s/.test(entry.trim()));
  assert.ok(item, "README cross-field MUST list has no item 16");
  const properties = schema.properties as Record<string, JsonSchema>;
  const found = new Set<string>();
  for (const match of item.matchAll(/`([^`]+)`/g)) {
    const token = match[1];
    if (Object.prototype.hasOwnProperty.call(properties, token)) found.add(token);
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// keyword coverage — a hand-rolled validator that silently skips keywords it
// does not implement produces FALSE GREEN: a real 2020-12 validator may reject
// the very example this file accepts. So the keywords the schema uses must be a
// subset of the keywords the validator above actually asserts.
// ---------------------------------------------------------------------------

/** Exactly what `validate()` above asserts. Keep in sync with that function. */
const IMPLEMENTED_KEYWORDS = new Set([
  "$ref",
  "const",
  "enum",
  "type",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "uniqueItems",
  "items",
  "required",
  "properties",
  "additionalProperties",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
]);

/** Keywords that constrain no instance, so skipping them cannot cause a false green. */
const NON_ASSERTING_KEYWORDS = new Set([
  "$schema",
  "$id",
  "$comment",
  "$defs",
  "title",
  "description",
  "examples",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
  // `format` is deliberately treated as an annotation, per the file header:
  // every string constraint in this schema must hold without format assertion.
  "format",
]);

function unimplementedKeywords(root: JsonSchema): string[] {
  const problems: string[] = [];
  for (const { path, node } of walkSchemaNodes(root)) {
    for (const keyword of Object.keys(node)) {
      if (NON_ASSERTING_KEYWORDS.has(keyword)) continue;
      if (!IMPLEMENTED_KEYWORDS.has(keyword)) {
        problems.push(`${path}: ${keyword}`);
        continue;
      }
      if (keyword === "additionalProperties" && node[keyword] !== false) {
        problems.push(`${path}: additionalProperties with a subschema value (only \`false\` is implemented)`);
      }
    }
  }
  return problems;
}

/**
 * The value-shape counterpart of unimplementedKeywords: every node's implemented
 * keywords must carry a shape `validate()` really handles. Empty means clean.
 */
function keywordValueShapeProblems(root: JsonSchema): string[] {
  const problems: string[] = [];
  for (const { path, node } of walkSchemaNodes(root)) {
    problems.push(...keywordValueShapeProblemsAt(node, path));
  }
  return problems;
}

// ---------------------------------------------------------------------------
// calendar validity — `pattern` is a syntax match, so it accepts impossible
// days and clock readings. This checker is what a consumer MUST run; it is NOT
// something the contract mechanically enforces.
// ---------------------------------------------------------------------------

function parsesToRealInstant(value: string): boolean {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(value);
  if (!parts) return false;
  const milliseconds = Date.parse(value);
  if (Number.isNaN(milliseconds)) return false;
  const parsed = new Date(milliseconds);
  // Round-trip: Date.parse rolls non-existent days over (e.g. Feb 30 -> Mar 2),
  // so "not NaN" alone is not enough.
  return (
    parsed.getUTCFullYear() === Number(parts[1]) &&
    parsed.getUTCMonth() + 1 === Number(parts[2]) &&
    parsed.getUTCDate() === Number(parts[3]) &&
    parsed.getUTCHours() === Number(parts[4]) &&
    parsed.getUTCMinutes() === Number(parts[5]) &&
    parsed.getUTCSeconds() === Number(parts[6])
  );
}

function parsesToRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return parsesToRealInstant(`${value}T00:00:00Z`);
}

/**
 * The cross-field MUST section, cut at the NEXT top-level heading. Without the
 * cut, the section text bleeds into "尚未支援" below it, whose prose also
 * backticks real field names (`signatureKeyId`, …) — which would silently
 * pollute the item-16 field enumeration derived from this text.
 */
const mustSection = (): string => {
  const section = contractReadme.split("## 消費者 MUST 檢查的跨欄位不變式")[1];
  assert.ok(section, "README is missing the cross-field MUST section");
  const cut = section.split(/\n## /)[0];
  assert.ok(cut.trim().length > 0, "README cross-field MUST section is empty");
  return cut;
};

// ---------------------------------------------------------------------------
// canonicalisation + digests, per the contract's documented conventions
// ---------------------------------------------------------------------------

const sha256Prefixed = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/**
 * RFC 8785 JCS restricted to the value types this envelope may contain
 * (string, null, array, object). Numbers and booleans are rejected so this
 * simplification can never silently diverge from real JCS.
 */
function canonicalize(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(",")}}`;
  }
  throw new Error(`envelope contains a ${typeof value}, which the restricted JCS does not cover`);
}

function setDigest(ids: string[]): string {
  const joined = [...new Set(ids)]
    .sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")))
    .join("\n");
  return sha256Prefixed(Buffer.from(joined, "utf8"));
}

function manifestHashOf(envelope: Record<string, JsonValue>): string {
  const hashed: Record<string, JsonValue> = { ...envelope };
  delete hashed.manifestHash; // ONLY manifestHash is removed; objectHash stays in.
  return sha256Prefixed(Buffer.from(canonicalize(hashed), "utf8"));
}

// ---------------------------------------------------------------------------
// N1 — time fields are asserted by pattern + minLength, not by `format` alone
// ---------------------------------------------------------------------------

test("schema is a draft 2020-12 JSON Schema for the historical fact-manifest contract", () => {
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal((schema.properties as Record<string, JsonSchema>).contractVersion.const, "fact-manifest/v1");
  assert.equal((schema.properties as Record<string, JsonSchema>).modeDomain.const, "historical");
});

test("N1: EVERY date/date-time node in the schema carries pattern + minLength (guard derived from the schema)", () => {
  // Derived, not hand-listed: any node anywhere in the schema — including
  // $defs and anyOf/allOf branches — that declares `format: date-time` or
  // `format: date` must also be constrained by pattern + minLength.
  assert.deepEqual(
    timeFieldGuardProblems(schema),
    [],
    "a time-ish format is declared without pattern/minLength — that is the N1 fail-open",
  );
  // The guard must not be vacuous, and the derived set must not drift away from
  // the docs: README item 16 is the independent second list, so a removed
  // `format` (which would quietly shrink the derived set) or a new time field
  // the docs never learned about both surface here.
  assert.ok(TIME_FIELD_KINDS.size > 0, "no time field was derived from the schema — every time check below is vacuous");
  assert.deepEqual(
    [...TIME_FIELD_KINDS.keys()].sort(),
    readmeItem16Fields(),
    "schema-derived time fields and README item 16 disagree — one of them drifted",
  );
  const hitPaths = timeFormatNodes(schema).map(({ path }) => path).sort();
  assert.deepEqual(hitPaths, [
    "#/properties/evidenceCutoffAt",
    "#/properties/interactionCutoffAt",
    "#/properties/marketDateTaipei",
    "#/properties/rightsValidFrom",
    "#/properties/rightsValidUntil/anyOf/1",
    "#/properties/sealedAt",
  ]);
});

test("N1: the derived guard FAILS when a new time field arrives without a pattern (regression proof)", () => {
  // This is the exact bypass an independent reviewer demonstrated against the
  // previous hand-coded field list: a brand-new time field with format only.
  const injected = cloneSchema();
  (injected.properties as Record<string, JsonSchema>).settlementAt = { type: "string", format: "date-time" };
  const problems = timeFieldGuardProblems(injected);
  assert.ok(
    problems.some((problem) => problem.includes("settlementAt") && problem.includes("without pattern")),
    `the guard failed to name the unconstrained new field; got: ${JSON.stringify(problems)}`,
  );
  assert.ok(
    problems.some((problem) => problem.includes("settlementAt") && problem.includes("without minLength")),
    `the guard failed to flag the missing minLength; got: ${JSON.stringify(problems)}`,
  );
  // Adding a time field the RIGHT way stays green.
  const compliant = cloneSchema();
  (compliant.properties as Record<string, JsonSchema>).settlementAt = {
    type: "string",
    minLength: 20,
    maxLength: 30,
    pattern: UTC_INSTANT_PATTERN,
    format: "date-time",
  };
  assert.deepEqual(timeFieldGuardProblems(compliant), []);
});

test("N1: a drifted pattern on an existing time field is caught too", () => {
  const injected = cloneSchema();
  (injected.properties as Record<string, JsonSchema>).sealedAt = {
    ...((injected.properties as Record<string, JsonSchema>).sealedAt as JsonSchema),
    pattern: "^.*$",
  };
  assert.ok(
    timeFieldGuardProblems(injected).some((problem) => problem.includes("sealedAt") && problem.includes("drifted")),
  );
});

test("N1: the schema's own patterns reject the values a spec-default validator used to accept", () => {
  const instant = new RegExp(UTC_INSTANT_PATTERN, "u");
  const date = new RegExp(UTC_DATE_PATTERN, "u");
  for (const bad of ["", "yesterday-ish", "not-a-date", "2026-07-24", "2026-07-24T12:00:00+08:00", " "]) {
    assert.equal(instant.test(bad), false, `instant pattern must reject ${JSON.stringify(bad)}`);
  }
  for (const bad of ["", "yesterday-ish", "not-a-date", "2026-7-4", "2026-07-24T00:00:00Z"]) {
    assert.equal(date.test(bad), false, `date pattern must reject ${JSON.stringify(bad)}`);
  }
  for (const good of ["2026-07-24T12:00:00Z", "2026-07-24T12:00:00.123456Z"]) {
    assert.equal(instant.test(good), true, `instant pattern must accept ${good}`);
  }
  assert.equal(date.test("2026-07-24"), true);
});

test("N1: full-envelope validation rejects empty / prose / malformed times on every time field", () => {
  for (const field of TIME_FIELDS) {
    for (const bad of REJECTED_TIME_VALUES) {
      if (DATE_FIELDS.includes(field) && bad === "2026-07-24") continue;
      const errors = errorsFor(withField(field, bad));
      assert.ok(
        errors.length > 0,
        `${field}=${JSON.stringify(bad)} was ACCEPTED — this is the N1 fail-open regression`,
      );
    }
  }
});

test("N1: rightsValidUntil keeps null legal but still asserts the pattern when non-null", () => {
  assert.deepEqual(errorsFor(withField("rightsValidUntil", null)), []);
  assert.deepEqual(errorsFor(withField("rightsValidUntil", "2027-07-24T12:00:00Z")), []);
  assert.ok(errorsFor(withField("rightsValidUntil", "")).length > 0);
  assert.ok(errorsFor(withField("rightsValidUntil", "forever")).length > 0);
  const missing: Record<string, JsonValue> = { ...example };
  delete missing.rightsValidUntil;
  assert.ok(errorsFor(missing).length > 0, "rightsValidUntil key must always be present");
});

// ---------------------------------------------------------------------------
// N2 — manifestHash must cover objectHash
// ---------------------------------------------------------------------------

test("N2: manifestHash excludes only itself and keeps objectHash inside the hashed bytes", () => {
  const description = String((schema.properties as Record<string, JsonSchema>).manifestHash.description);
  assert.match(description, /ONLY the manifestHash field removed/);
  assert.doesNotMatch(
    description,
    /manifestHash and objectHash fields removed/,
    "schema still documents the fail-open rule that excluded objectHash from manifestHash",
  );
  assert.match(contractReadme, /manifestHash/);
  assert.doesNotMatch(
    contractReadme,
    /移除\s*`manifestHash`\s*與\s*`objectHash`/,
    "README still documents excluding objectHash from manifestHash",
  );
});

test("N2: the example envelope's manifestHash recomputes under the corrected rule", () => {
  assert.equal(manifestHashOf(example), example.manifestHash);
});

test("N2: swapping the sealed bundle and its objectHash together now breaks manifestHash", () => {
  const tampered = withField(
    "objectHash",
    sha256Prefixed(Buffer.from("attacker-substituted-bundle-with-earlier-world-published-at", "utf8")),
  );
  // Consistent from the mirror's point of view: bundle matches objectHash.
  assert.notEqual(tampered.objectHash, example.objectHash);
  // But the envelope's manifestHash no longer matches, so the release quarantines.
  assert.notEqual(manifestHashOf(tampered), example.manifestHash);
  assert.equal(tampered.manifestHash, example.manifestHash);
});

test("N2: no signature value field exists yet, and that gap is documented rather than implied", () => {
  const properties = schema.properties as Record<string, JsonSchema>;
  assert.ok("signatureKeyId" in properties, "signatureKeyId is part of v1");
  for (const key of Object.keys(properties)) {
    assert.doesNotMatch(
      key,
      /^(signature|signatureValue|sig|jws|detachedSignature)$/,
      `unexpected signature value field ${key}: the contract documents this as not-yet-supported`,
    );
  }
  assert.match(contractReadme, /signature/i);
  assert.match(adr, /signature/i);
});

// ---------------------------------------------------------------------------
// N3 — the one cross-field rule JSON Schema can express, plus the honest list
// ---------------------------------------------------------------------------

test("N3: the empty-set digest const is pinned and really is SHA-256 of the empty string", () => {
  const defs = schema.$defs as Record<string, JsonSchema>;
  assert.ok(defs.emptySetDigest, "$defs.emptySetDigest is missing");
  assert.equal(defs.emptySetDigest.const, EMPTY_SET_DIGEST);
  assert.equal(sha256Prefixed(Buffer.from("", "utf8")), EMPTY_SET_DIGEST);
  assert.equal(setDigest([]), EMPTY_SET_DIGEST);
});

test("N3: an empty outcome allowlist forces the empty-set digest via if/then", () => {
  const emptyOutcome: Record<string, JsonValue> = {
    ...example,
    outcomeEvidenceRevisionIds: [],
    outcomeEvidenceSetDigest: EMPTY_SET_DIGEST,
  };
  emptyOutcome.manifestHash = manifestHashOf(emptyOutcome);
  assert.deepEqual(errorsFor(emptyOutcome), []);

  const forged: Record<string, JsonValue> = {
    ...emptyOutcome,
    outcomeEvidenceSetDigest: `sha256:${"a".repeat(64)}`,
  };
  const forgedErrors = errorsFor(forged);
  assert.ok(
    forgedErrors.length > 0,
    "an arbitrary digest with an empty outcome allowlist was ACCEPTED — N3 regression",
  );
});

test("N3: a non-empty outcome allowlist forbids the empty-set digest", () => {
  const errors = errorsFor(withField("outcomeEvidenceSetDigest", EMPTY_SET_DIGEST));
  assert.ok(errors.length > 0, "released outcome evidence must never digest to the empty string");
});

test("N3: interactionFactSetDigest can never be the empty-set digest", () => {
  assert.ok(errorsFor(withField("interactionFactSetDigest", EMPTY_SET_DIGEST)).length > 0);
  assert.ok(errorsFor(withField("interactionFactRevisionIds", [])).length > 0);
});

test("N3: the set digests in the example match the documented sort-and-join convention", () => {
  assert.equal(setDigest(example.interactionFactRevisionIds as string[]), example.interactionFactSetDigest);
  assert.equal(setDigest(example.outcomeEvidenceRevisionIds as string[]), example.outcomeEvidenceSetDigest);
});

test("N3: README lists the cross-field invariants as explicit consumer MUST checks", () => {
  const section = contractReadme.split("## 消費者 MUST 檢查的跨欄位不變式")[1];
  assert.ok(section, "README is missing the cross-field MUST section");
  for (const comparison of [
    "rightsValidFrom <= sealedAt",
    "interactionCutoffAt <= evidenceCutoffAt",
    "evidenceCutoffAt <= sealedAt",
    "marketDateTaipei",
    "world_published_at <= evidenceCutoffAt",
    "manifestHash",
    "objectHash",
  ]) {
    assert.ok(section.includes(comparison), `README MUST list is missing: ${comparison}`);
  }
  assert.match(
    section,
    /JSON Schema.*(無法|不能|表達不了)|(無法|不能|表達不了).*JSON Schema/,
    "README must say plainly that JSON Schema cannot enforce these",
  );
  assert.match(adr, /已知限制/, "ADR must record the unenforceable cross-field rules as a known limitation");
});

// ---------------------------------------------------------------------------
// N4 — keyword coverage: no false green from silently skipped keywords
// ---------------------------------------------------------------------------

test("N4: every keyword the schema uses is actually implemented by this file's validator", () => {
  assert.deepEqual(
    unimplementedKeywords(schema),
    [],
    "the schema uses a keyword this hand-rolled validator does not assert — the suite would go green on an" +
      " envelope a real 2020-12 validator rejects. Implement the keyword above, or switch to a real validator.",
  );
});

test("N4: an unimplemented keyword such as propertyNames is named and FAILS the coverage check", () => {
  // The demonstrated false green: a real validator would reject the example
  // against this schema, while the hand-rolled validator ignored the keyword.
  const injected = cloneSchema();
  injected.propertyNames = { pattern: "^zzzNoKeyMatchesThis$" };
  assert.deepEqual(unimplementedKeywords(injected), ["#: propertyNames"]);
  // The validator really is blind to it, which is why the coverage check exists.
  assert.deepEqual(
    (() => {
      const errors: string[] = [];
      validate(injected, example, injected, "$", errors);
      return errors;
    })(),
    [],
    "if the validator ever learns propertyNames, move it into IMPLEMENTED_KEYWORDS",
  );
});

test("N4: other unimplemented keywords are caught wherever they appear, including inside $defs", () => {
  for (const [keyword, value] of [
    ["patternProperties", { "^x": { type: "string" } }],
    ["dependentRequired", { objectUri: ["objectHash"] }],
    ["prefixItems", [{ type: "string" }]],
    ["minProperties", 1],
    ["contains", { type: "string" }],
  ] as const) {
    const injected = cloneSchema();
    (injected.$defs as Record<string, JsonSchema>).sha256Digest[keyword] = value;
    assert.deepEqual(unimplementedKeywords(injected), [`#/$defs/sha256Digest: ${keyword}`], `missed ${keyword}`);
  }
  const subschemaAdditional = cloneSchema();
  subschemaAdditional.additionalProperties = { type: "string" };
  assert.deepEqual(unimplementedKeywords(subschemaAdditional), [
    "#: additionalProperties with a subschema value (only `false` is implemented)",
  ]);
});

// ---------------------------------------------------------------------------
// N4b — keyword VALUE SHAPES: knowing the keyword name is not enough
// ---------------------------------------------------------------------------

test("N4b: every implemented keyword in the schema carries a value shape this validator really handles", () => {
  assert.deepEqual(
    keywordValueShapeProblems(schema),
    [],
    "an implemented keyword carries a value shape this validator mishandles — the suite would report a vacuous" +
      " pass on an envelope a real 2020-12 validator rejects (or refuses to compile at all).",
  );
});

test("N4b: draft-07 tuple-form `items` is NAMED and rejected instead of vacuously accepting a bad value", () => {
  // The exact false green an independent reviewer demonstrated: with
  // `items: [ … ]`, `typeof node.items === "object"` held, every element got
  // validated against the ARRAY (no assertions), and permittedPurposes accepted
  // "BADPURPOSE!!" while the suite stayed 31/31 green. Real ajv 2020 refuses to
  // compile such a schema at all ("items must be object,boolean").
  const injected = cloneSchema();
  const purposes = (injected.properties as Record<string, JsonSchema>).permittedPurposes;
  purposes.items = [{ type: "string", pattern: "^[a-z][a-z0-9_]{2,63}$" }];

  const problems = keywordValueShapeProblems(injected);
  assert.ok(
    problems.some(
      (problem) =>
        problem.startsWith("#/properties/permittedPurposes/items:") &&
        problem.includes("unsupported value shape") &&
        problem.includes("got array"),
    ),
    `the shape check did not name the tuple-form items path; got: ${JSON.stringify(problems)}`,
  );

  // And the envelope-level validator refuses loudly rather than vacuum-passing
  // a purpose that violates the item pattern.
  const badPurposes: Record<string, JsonValue> = { ...example, permittedPurposes: ["BADPURPOSE!!"] };
  assert.throws(
    () => {
      const errors: string[] = [];
      validate(injected, badPurposes, injected, "$", errors);
    },
    /cannot evaluate the schema at \$\.permittedPurposes: .*items: unsupported value shape/,
    "the tuple-form items schema was evaluated silently — the bad purpose would be accepted again",
  );
  // The same refusal applies to the untouched example, so no test in this file
  // can go green against a schema shape the validator cannot honour.
  assert.throws(() => {
    const errors: string[] = [];
    validate(injected, example, injected, "$", errors);
  }, /items: unsupported value shape/);
});

test("N4b: other unsupported value shapes on implemented keywords are named by path", () => {
  const cases: Array<readonly [string, (clone: JsonSchema) => void, RegExp]> = [
    [
      "boolean subschema items",
      (clone) => {
        (clone.properties as Record<string, JsonSchema>).permittedPurposes.items = true;
      },
      /^#\/properties\/permittedPurposes\/items: unsupported value shape .*got boolean/,
    ],
    [
      "misspelled type name",
      (clone) => {
        (clone.properties as Record<string, JsonSchema>).signatureKeyId.type = "strings";
      },
      /^#\/properties\/signatureKeyId\/type: unknown type name "strings"/,
    ],
    [
      "stringly minLength",
      (clone) => {
        (clone.properties as Record<string, JsonSchema>).sealedAt.minLength = "20";
      },
      /^#\/properties\/sealedAt\/minLength: unsupported value shape .*got string/,
    ],
    [
      "uncompilable pattern",
      (clone) => {
        (clone.$defs as Record<string, JsonSchema>).sha256Digest.pattern = "^sha256:[a-f0-9]{64}(";
      },
      /^#\/\$defs\/sha256Digest\/pattern: not a valid unicode regular expression/,
    ],
    [
      "object-valued allOf",
      (clone) => {
        clone.allOf = { title: "not a list" };
      },
      /^#\/allOf: unsupported value shape .*got object/,
    ],
    [
      "empty allOf",
      (clone) => {
        clone.allOf = [];
      },
      /^#\/allOf: empty array of subschemas/,
    ],
    [
      "stringly required",
      (clone) => {
        clone.required = "contractVersion";
      },
      /^#\/required: unsupported value shape .*got string/,
    ],
    [
      "non-string entry in required",
      (clone) => {
        (clone.required as unknown[])[0] = 1;
      },
      /^#\/required: non-string entry 1/,
    ],
    [
      "array-valued not",
      (clone) => {
        (clone.properties as Record<string, JsonSchema>).interactionFactSetDigest.allOf = [
          { $ref: "#/$defs/sha256Digest" },
          { not: [{ $ref: "#/$defs/emptySetDigest" }] },
        ];
      },
      /^#\/properties\/interactionFactSetDigest\/allOf\/1\/not: unsupported value shape .*got array/,
    ],
    [
      "boolean-valued if",
      (clone) => {
        ((clone.allOf as JsonSchema[])[0] as JsonSchema).if = false;
      },
      /^#\/allOf\/0\/if: unsupported value shape .*got boolean/,
    ],
    [
      "non-object entry in properties",
      (clone) => {
        (clone.properties as Record<string, unknown>).sealedAt = "a string, not a subschema";
      },
      /^#\/properties\/sealedAt: unsupported value shape .*got string/,
    ],
    [
      "non-object entry in $defs",
      (clone) => {
        (clone.$defs as Record<string, unknown>).revisionId = ["nope"];
      },
      /^#\/\$defs\/revisionId: unsupported value shape .*got array/,
    ],
    [
      "remote $ref",
      (clone) => {
        (clone.properties as Record<string, JsonSchema>).objectHash.$ref = "https://example.test/other.json#/x";
      },
      /^#\/properties\/objectHash\/\$ref: only local/,
    ],
    [
      "empty enum",
      (clone) => {
        (clone.properties as Record<string, JsonSchema>).licenseClass.enum = [];
      },
      /^#\/properties\/licenseClass\/enum: empty enum/,
    ],
  ];
  for (const [label, mutate, expected] of cases) {
    const injected = cloneSchema();
    mutate(injected);
    const problems = keywordValueShapeProblems(injected);
    assert.ok(
      problems.some((problem) => expected.test(problem)),
      `${label}: no problem matched ${String(expected)}; got ${JSON.stringify(problems)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// N6 — every `pattern` in the schema has ORACLE-INDEPENDENT negative coverage
//
// The gap an independent reviewer measured: replacing the patterns of
// `$defs/sha256Digest`, `$defs/factRevisionId`, `$defs/revisionId`,
// `properties/manifestId` and `properties/signatureKeyId` with `^.*$` — i.e.
// deleting the constraint outright — left the whole suite green, the
// opportunistic ajv oracle included. A relaxed sha256Digest would seal
// "not-a-hash" as a digest; a relaxed factRevisionId would let a filesystem path
// or a credential string be sealed as a fact id. CI would have said nothing.
//
// So every pattern-bearing node in the schema is registered below with values it
// MUST reject and values it MUST accept, and the registry is checked against the
// schema in BOTH directions: a new pattern with no negative coverage fails, and
// a pattern that disappeared fails too. Each pattern is then asserted twice —
// against its own regex, and through full-envelope validation at every field
// that reaches it, which is what also catches an unhooked `$ref` rather than
// only a widened pattern. Nothing in this section touches ajv.
// ---------------------------------------------------------------------------

type PatternCases = {
  /** Values the pattern MUST reject. Relaxing the pattern makes these fail. */
  readonly rejects: readonly string[];
  /** Values it MUST accept, so an over-tightened pattern is caught as well. */
  readonly accepts: readonly string[];
};

/** Values every RFC-3339-shaped instant field must refuse. */
const REJECTED_INSTANT_VALUES = [
  "",
  " ",
  "yesterday-ish",
  "not-a-date",
  "2026-07-24",
  "2026-07-24T12:00:00+08:00",
  "2026-07-24T12:00:00",
  "2026-07-24 12:00:00Z",
  "2026-07-24t12:00:00Z",
] as const;
const ACCEPTED_INSTANT_VALUES = ["2026-07-24T12:00:00Z", "2026-07-24T12:00:00.123456Z"] as const;
const INSTANT_PATTERN_CASES: PatternCases = {
  rejects: REJECTED_INSTANT_VALUES,
  accepts: ACCEPTED_INSTANT_VALUES,
};

/**
 * Negative (and positive) coverage for EVERY `pattern` in the schema, keyed by
 * the same walk path `walkSchemaNodes` produces. Keys are asserted to be exactly
 * the schema's pattern-bearing nodes, so this table cannot silently fall behind.
 */
const PATTERN_NEGATIVE_CASES: Record<string, PatternCases> = {
  "#/$defs/sha256Digest": {
    rejects: [
      "",
      "not-a-hash",
      "sha256:",
      `sha256:${"a".repeat(63)}`, // one nibble short
      `sha256:${"a".repeat(65)}`, // one nibble long
      `sha256:${"g".repeat(64)}`, // right length, not hex
      `sha256:${"A".repeat(64)}`, // uppercase hex is not the canonical form
      "a".repeat(64), // no algorithm prefix
      `sha1:${"a".repeat(64)}`, // wrong algorithm prefix
      ` sha256:${"a".repeat(64)}`,
      `sha256:${"a".repeat(64)} `,
      `sha256:${"a".repeat(64)}\n`,
    ],
    accepts: [
      `sha256:${"a".repeat(64)}`,
      `sha256:${"0123456789abcdef".repeat(4)}`,
      String(example.manifestHash),
    ],
  },
  "#/$defs/revisionId": {
    rejects: [
      "",
      "a", // shorter than the two-character floor
      "_leading-underscore",
      "-leading-hyphen",
      ".leading-dot",
      "Uppercase-Revision",
      "market/calendar", // path separator
      "../market-calendar", // traversal
      "market calendar", // whitespace
      "market:calendar", // colon belongs to signatureKeyId, not here
      "market-calendar!",
      "a".repeat(129),
    ],
    accepts: [
      "a1",
      "tw-market-calendar.2026.1",
      String(example.marketCalendarRevision),
      String(example.licenseClass),
    ],
  },
  "#/$defs/factRevisionId": {
    rejects: [
      "",
      "sf_",
      "sf_abc",
      "sf_abcdefg", // one character short of the 8-character body
      "fm_abcdefgh", // manifest prefix, not a fact id
      "rights_abcdefgh",
      "SF_abcdefgh",
      "sf_ABCDEFGH",
      "sf__bcdefghi", // body may not open with an underscore
      "sf_abc/defgh", // path separator
      "../../etc/passwd", // the "id became a path" case
      "/var/data/sf_abcdefgh",
      "sf_abc defgh", // whitespace
      "sf_abcdefgh!",
      `sf_${"a".repeat(129)}`,
    ],
    accepts: [
      "sf_abcdefgh",
      "sf_tw.2026-07-24.twse.0001",
      String((example.interactionFactRevisionIds as string[])[0]),
    ],
  },
  "#/properties/manifestId": {
    rejects: [
      "",
      "fm_",
      "fm_abcdefg", // one character short of the 8-character body
      "sf_abcdefgh", // fact prefix, not a manifest id
      "FM_abcdefgh",
      "fm__bcdefghi",
      "fm_abc/defgh",
      "../fm_abcdefgh",
      "fm_abc defgh",
      "fm_abcdefgh!",
      `fm_${"a".repeat(129)}`,
    ],
    accepts: ["fm_abcdefgh", "fm_tw.2026-07-24.0001", String(example.manifestId)],
  },
  "#/properties/signatureKeyId": {
    rejects: [
      "",
      "key", // shorter than the four-character floor
      "-key1",
      "_key1",
      ":key1",
      "KEY-2026",
      "keys/2026", // path separator
      "/var/keys/id_ed25519", // a key FILE is not a key reference
      "key 2026", // whitespace
      "key@2026",
      "a".repeat(129),
    ],
    accepts: ["key1", "panshi-seal-2026.1", "panshi:seal:1", String(example.signatureKeyId)],
  },
  "#/properties/marketSessionId": {
    rejects: [
      "",
      "mkts_",
      "mkts_abcdefg",
      "mkt_abcdefgh",
      "MKTS_abcdefgh",
      "mkts__bcdefghi",
      "mkts_abc/defgh",
      "mkts_abc defgh",
      "mkts_abcdefgh!",
    ],
    accepts: ["mkts_abcdefgh", "mkts_tw.2026-07-24.regular", String(example.marketSessionId)],
  },
  "#/properties/rightsManifestId": {
    rejects: [
      "",
      "rights_",
      "rights_abcdefg",
      "right_abcdefgh",
      "RIGHTS_abcdefgh",
      "rights__bcdefghi",
      "rights_abc/defgh",
      "rights_abc defgh",
      "rights_abcdefgh!",
    ],
    accepts: ["rights_abcdefgh", "rights_tw.2026-07-24.0001", String(example.rightsManifestId)],
  },
  "#/properties/permittedPurposes/items": {
    rejects: [
      "",
      "ab", // shorter than the three-character floor
      "BADPURPOSE!!",
      "Editorial",
      "market-outcome", // hyphen is not in the purpose alphabet
      "market.outcome",
      "market/outcome",
      "market outcome",
      "1outcome", // must open with a letter
      "_outcome",
      "outcome!",
      `a${"b".repeat(64)}`,
    ],
    accepts: ["abc", "market_outcome", String((example.permittedPurposes as string[])[0])],
  },
  "#/properties/sealedAt": INSTANT_PATTERN_CASES,
  "#/properties/interactionCutoffAt": INSTANT_PATTERN_CASES,
  "#/properties/evidenceCutoffAt": INSTANT_PATTERN_CASES,
  "#/properties/rightsValidFrom": INSTANT_PATTERN_CASES,
  "#/properties/rightsValidUntil/anyOf/1": INSTANT_PATTERN_CASES,
  "#/properties/marketDateTaipei": {
    rejects: ["", " ", "yesterday-ish", "not-a-date", "2026-7-4", "2026/07/24", "26-07-24", "2026-07-24T00:00:00Z"],
    accepts: ["2026-07-24", String(example.marketDateTaipei)],
  },
  // A representative slice only: the dedicated objectUri tests further down carry
  // the full enumeration (userinfo, IPv6 literals, trailing dot, every
  // special-use label). This entry exists so the registry stays complete and so
  // the relaxation proof below covers objectUri too.
  "#/properties/objectUri": {
    rejects: [
      "",
      "http://panshi.nomadsustaintech.com/bundle.json",
      "file:///var/data/bundle.json",
      "https://panshi.nomadsustaintech.com/bundle.json?token=abc",
      "https://panshi.nomadsustaintech.com/bundle.json#frag",
      "https://user:pw@panshi.nomadsustaintech.com/bundle.json",
      "https://panshi.nomadsustaintech.com/../secret.json",
      "https://192.168.1.5/bundle.json",
      "https://panshi.local/bundle.json",
      "https://intranet/bundle.json",
    ],
    accepts: [
      "https://nomadsustaintech.com/bundle.json",
      "https://panshi.nomadsustaintech.com:8443/v1/bundle.json",
      String(example.objectUri),
    ],
  },
};

/** Every node in the schema that carries a `pattern`, by walk path. */
function patternNodePaths(root: JsonSchema): string[] {
  return walkSchemaNodes(root)
    .filter(({ node }) => typeof node.pattern === "string")
    .map(({ path }) => path)
    .sort();
}

/**
 * The registry key a `->`-joined resolved walk path belongs to: the last hop is
 * where the pattern actually lives, e.g.
 * `#/properties/manifestHash->#/$defs/sha256Digest` -> `#/$defs/sha256Digest`.
 */
function registryKeyFor(resolvedPath: string): string {
  const arrow = resolvedPath.lastIndexOf("->");
  return arrow === -1 ? resolvedPath : resolvedPath.slice(arrow + "->".length);
}

/** Registry drift against the schema, in BOTH directions. Empty means clean. */
function patternRegistryDriftProblems(root: JsonSchema): string[] {
  const problems: string[] = [];
  const inSchema = patternNodePaths(root);
  if (inSchema.length === 0) {
    problems.push("#: the schema declares no pattern at all — every N6 check below would be vacuous");
  }
  const registered = Object.keys(PATTERN_NEGATIVE_CASES);
  for (const path of inSchema) {
    if (!registered.includes(path)) problems.push(`${path}: pattern has no registered negative coverage`);
  }
  for (const path of [...registered].sort()) {
    if (!inSchema.includes(path)) problems.push(`${path}: registered pattern no longer exists in the schema`);
  }
  return problems;
}

/** Pattern-level verdicts: each registered regex against its own bad/good values. */
function patternCaseProblems(root: JsonSchema): string[] {
  const problems: string[] = [];
  for (const [path, cases] of Object.entries(PATTERN_NEGATIVE_CASES)) {
    let node: JsonSchema;
    try {
      node = resolveRef(path, root);
    } catch {
      problems.push(`${path}: registered path no longer resolves to a schema node`);
      continue;
    }
    const raw = node.pattern;
    if (typeof raw !== "string") {
      problems.push(`${path}: no pattern left to assert — the constraint was dropped`);
      continue;
    }
    let regex: RegExp;
    try {
      regex = new RegExp(raw, "u");
    } catch {
      problems.push(`${path}: pattern is not a valid unicode regular expression`);
      continue;
    }
    if (cases.rejects.length === 0) problems.push(`${path}: registered with no rejected value`);
    if (cases.accepts.length === 0) problems.push(`${path}: registered with no accepted value`);
    for (const bad of cases.rejects) {
      if (regex.test(bad)) {
        problems.push(`${path}: pattern ${raw} ACCEPTS ${JSON.stringify(bad)}, which it must reject`);
      }
    }
    for (const good of cases.accepts) {
      if (!regex.test(good)) {
        problems.push(`${path}: pattern ${raw} REJECTS ${JSON.stringify(good)}, which it must accept`);
      }
    }
  }
  return problems;
}

type PatternUseSite = { field: string; key: string; atItems: boolean };

/**
 * Where each pattern actually bites in the envelope — refs followed, so a
 * `$defs` pattern is attributed to every top-level field that reaches it.
 * `atItems` distinguishes a pattern on the field's own value from one on its
 * array items, which decides how the probe value is injected.
 */
function patternUseSites(root: JsonSchema): PatternUseSite[] {
  const sites: PatternUseSite[] = [];
  const properties = (root.properties as Record<string, JsonSchema> | undefined) ?? {};
  for (const [field, sub] of Object.entries(properties)) {
    for (const { path, node } of walkSchemaNodesResolving(sub, root, `#/properties/${field}`)) {
      if (typeof node.pattern !== "string") continue;
      sites.push({ field, key: registryKeyFor(path), atItems: /\/items(?:\/|->|$)/.test(path) });
    }
  }
  return sites;
}

/**
 * Full-envelope verdicts for every registered pattern at every field that
 * reaches it. This is the half that also catches an unhooked `$ref`: a pattern
 * no field reaches is reported, and a bad value the envelope still accepts is
 * reported by field name. `onlyKey` narrows the work for the proofs below.
 */
function patternWiringProblems(root: JsonSchema, onlyKey?: string): string[] {
  const problems: string[] = [];
  const sites = patternUseSites(root).filter((site) => onlyKey === undefined || site.key === onlyKey);
  for (const key of Object.keys(PATTERN_NEGATIVE_CASES)) {
    if (onlyKey !== undefined && key !== onlyKey) continue;
    if (!sites.some((site) => site.key === key)) {
      problems.push(`${key}: no envelope field reaches this pattern — the $ref was unhooked, or the field is gone`);
    }
  }
  for (const { field, key, atItems } of sites) {
    const cases = PATTERN_NEGATIVE_CASES[key];
    if (!cases) {
      problems.push(`#/properties/${field}->${key}: reachable pattern with no registered negative coverage`);
      continue;
    }
    const inject = (value: string): JsonValue => (atItems ? [value] : value);
    for (const bad of cases.rejects) {
      if (errorsForAgainst(root, withField(field, inject(bad))).length === 0) {
        problems.push(`${field}=${JSON.stringify(inject(bad))} was ACCEPTED by full-envelope validation (${key})`);
      }
    }
    for (const good of cases.accepts) {
      const errors = errorsForAgainst(root, withField(field, inject(good)));
      if (errors.length > 0) {
        problems.push(
          `${field}=${JSON.stringify(inject(good))} was REJECTED by full-envelope validation (${key}):` +
            ` ${errors.join("; ")}`,
        );
      }
    }
  }
  return problems;
}

test("N6: the negative-case registry covers exactly the schema's patterns (drift fails both ways)", () => {
  assert.deepEqual(
    patternRegistryDriftProblems(schema),
    [],
    "a pattern gained or lost negative coverage: an unregistered pattern can be relaxed unnoticed, and a" +
      " registered one that vanished means a constraint was dropped.",
  );
});

test("N6: every registered pattern rejects its malformed values and accepts its well-formed ones", () => {
  assert.deepEqual(
    patternCaseProblems(schema),
    [],
    "a pattern no longer draws the line the contract claims it draws — the message above names the node.",
  );
});

test("N6: the same verdicts hold through full-envelope validation at every field that reaches the pattern", () => {
  // The second half of the guard: pattern-level assertions alone stay green if a
  // `$ref` is unhooked, because the $def would still hold its pattern while no
  // field is constrained by it any more.
  assert.deepEqual(
    patternWiringProblems(schema),
    [],
    "a registered pattern is either unreachable from the envelope or fails to bite on a real envelope value.",
  );
});

test("N6: relaxing ANY registered pattern to `^.*$` FAILS the guard and names the node (regression proof)", () => {
  // The exact reviewer bypass: with these patterns replaced by `^.*$` the whole
  // suite — the ajv oracle included — stayed green.
  for (const path of Object.keys(PATTERN_NEGATIVE_CASES)) {
    const relaxed = cloneSchema();
    resolveRef(path, relaxed).pattern = "^.*$";
    const caseProblems = patternCaseProblems(relaxed);
    assert.ok(
      caseProblems.some((problem) => problem.startsWith(`${path}:`) && problem.includes("ACCEPTS")),
      `relaxing ${path} to ^.*$ produced no failure naming it; got ${JSON.stringify(caseProblems)}`,
    );
    // And it is not merely an opinion about the schema text: some real envelope
    // value the contract must refuse is now accepted end to end.
    const wiringProblems = patternWiringProblems(relaxed, path);
    assert.ok(
      wiringProblems.some((problem) => problem.includes("ACCEPTED by full-envelope validation")),
      `relaxing ${path} to ^.*$ left full-envelope validation green; got ${JSON.stringify(wiringProblems)}`,
    );
  }
});

test("N6: deleting a pattern, or adding one with no coverage, FAILS the registry check", () => {
  for (const path of ["#/$defs/sha256Digest", "#/$defs/factRevisionId", "#/properties/permittedPurposes/items"]) {
    const stripped = cloneSchema();
    delete resolveRef(path, stripped).pattern;
    assert.ok(
      patternRegistryDriftProblems(stripped).some(
        (problem) => problem.startsWith(`${path}:`) && problem.includes("no longer exists"),
      ),
      `deleting the pattern at ${path} was not reported as a dropped constraint`,
    );
    assert.ok(
      patternCaseProblems(stripped).some(
        (problem) => problem.startsWith(`${path}:`) && problem.includes("constraint was dropped"),
      ),
      `deleting the pattern at ${path} left the case check green`,
    );
  }
  // The other direction: a brand-new pattern nobody wrote negative cases for.
  const injected = cloneSchema();
  (injected.properties as Record<string, JsonSchema>).operatorId = { type: "string", pattern: "^op_[a-z]+$" };
  assert.ok(
    patternRegistryDriftProblems(injected).some(
      (problem) => problem.startsWith("#/properties/operatorId:") && problem.includes("no registered negative"),
    ),
    "a new pattern with no negative coverage was not reported",
  );
});

test("N6: unhooking a $ref FAILS even though the $def keeps its pattern (regression proof)", () => {
  // A widened pattern is only one way to lose the constraint. The other is to
  // leave `$defs/factRevisionId` intact and stop pointing at it, which the
  // pattern-level check alone cannot see.
  const unhooked = cloneSchema();
  const properties = unhooked.properties as Record<string, JsonSchema>;
  for (const field of ["interactionFactRevisionIds", "outcomeEvidenceRevisionIds"]) {
    properties[field].items = { type: "string" };
  }
  assert.equal(patternCaseProblems(unhooked).length, 0, "the $def itself is untouched, so this check stays quiet");
  const problems = patternWiringProblems(unhooked);
  assert.ok(
    problems.some(
      (problem) => problem.startsWith("#/$defs/factRevisionId:") && problem.includes("no envelope field reaches"),
    ),
    `an unreachable fact-revision pattern was not reported; got ${JSON.stringify(problems)}`,
  );
});

// ---------------------------------------------------------------------------
// N7 — envelope verdicts the HAND-ROLLED validator owes, oracle or no oracle
//
// The reviewer's second finding: `permittedPurposes`' item pattern, the
// `permittedPurposes: []` rejection and the unknown-extra-field rejection were
// asserted ONLY inside the opportunistic oracle test. Deleting
// `permittedPurposes.items.pattern` and setting `minItems` to 0 therefore left
// the suite at 34 pass / 1 skipped whenever the (undeclared, transitive) ajv
// copy was absent. contracts/fact-manifest/README.md promises the oracle is a
// bonus and never a premise, and for those cases the promise was not true.
//
// The fix is structural rather than three extra assertions: this table is the
// single source of envelope verdicts, asserted here by the hand-rolled validator
// and RE-USED by the oracle test below. A case can no longer exist in the oracle
// alone, so this drift cannot come back.
// ---------------------------------------------------------------------------

const EMPTY_OUTCOME_ENVELOPE: Record<string, JsonValue> = {
  ...example,
  outcomeEvidenceRevisionIds: [],
  outcomeEvidenceSetDigest: EMPTY_SET_DIGEST,
};

const ENVELOPE_VERDICT_CASES: Array<readonly [string, Record<string, JsonValue>, boolean]> = [
  ["the illustrative example", example, true],
  ["rightsValidUntil: null", withField("rightsValidUntil", null), true],
  ["empty outcome allowlist with the empty-set digest", EMPTY_OUTCOME_ENVELOPE, true],
  ['sealedAt: ""', withField("sealedAt", ""), false],
  ['sealedAt: "yesterday-ish"', withField("sealedAt", "yesterday-ish"), false],
  ["sealedAt with a +08:00 offset", withField("sealedAt", "2026-07-24T20:00:00+08:00"), false],
  ['rightsValidUntil: ""', withField("rightsValidUntil", ""), false],
  ["marketDateTaipei carrying an instant", withField("marketDateTaipei", "2026-07-24T00:00:00Z"), false],
  ['permittedPurposes: ["BADPURPOSE!!"]', withField("permittedPurposes", ["BADPURPOSE!!"]), false],
  ["permittedPurposes: []", withField("permittedPurposes", []), false],
  ["interactionFactRevisionIds: []", withField("interactionFactRevisionIds", []), false],
  ["interactionFactSetDigest = empty-set digest", withField("interactionFactSetDigest", EMPTY_SET_DIGEST), false],
  [
    "outcome digest forged over an empty allowlist",
    { ...EMPTY_OUTCOME_ENVELOPE, outcomeEvidenceSetDigest: `sha256:${"a".repeat(64)}` },
    false,
  ],
  [
    "empty-set digest with a non-empty outcome allowlist",
    withField("outcomeEvidenceSetDigest", EMPTY_SET_DIGEST),
    false,
  ],
  ["objectUri over plain http", withField("objectUri", "http://panshi.nomadsustaintech.com/bundle.json"), false],
  ["objectUri with path traversal", withField("objectUri", "https://panshi.nomadsustaintech.com/../x.json"), false],
  ['modeDomain: "current"', withField("modeDomain", "current"), false],
  ["an unknown extra field", { ...example, extraField: "x" }, false],
  // The id/digest shapes N6 registers, restated at envelope level so the oracle
  // cross-checks them too rather than only the hand-rolled validator.
  ['manifestHash: "not-a-hash"', withField("manifestHash", "not-a-hash"), false],
  ['manifestId: "fm_"', withField("manifestId", "fm_"), false],
  ['signatureKeyId: "KEY-2026"', withField("signatureKeyId", "KEY-2026"), false],
  [
    'interactionFactRevisionIds: ["../../etc/passwd"]',
    withField("interactionFactRevisionIds", ["../../etc/passwd"]),
    false,
  ],
  ['marketCalendarRevision: "market/calendar"', withField("marketCalendarRevision", "market/calendar"), false],
];

test("N7: the hand-rolled validator alone returns every documented envelope verdict (no oracle involved)", () => {
  const disagreements = ENVELOPE_VERDICT_CASES.filter(
    ([, envelope, expected]) => (errorsFor(envelope).length === 0) !== expected,
  ).map(([label, envelope, expected]) => `${label}: expected ${expected ? "valid" : "invalid"}, errors=${
    JSON.stringify(errorsFor(envelope))
  }`);
  assert.deepEqual(
    disagreements,
    [],
    "an envelope verdict the contract owes is not enforced by the zero-dependency validator, so it would be lost" +
      " the moment the opportunistic ajv oracle is not resolvable.",
  );
});

// ---------------------------------------------------------------------------
// opportunistic oracle — cross-check against a real ajv 2020-12, IF one happens
// to be on disk. package.json declares no ajv, so any copy present is an
// undeclared transitive dependency (remotion -> webpack -> schema-utils hoists
// ajv 8.x, whose dist/2020.js does evaluate 2020-12). It is therefore used as a
// BONUS oracle only: resolution failure skips this test and can never turn the
// suite red, because a dependency nobody declared may vanish on any install.
// ---------------------------------------------------------------------------

type Ajv2020Oracle = {
  modulePath: string;
  version: string;
  compile: (candidate: JsonSchema) => (value: unknown) => boolean;
};

/** Every plausible on-disk location of an `ajv/dist/2020.js`, hoisted or nested. */
function ajv2020Candidates(root: string): string[] {
  const found: string[] = [];
  const consider = (relativeDir: string): void => {
    const entry = `${root}${relativeDir}/dist/2020.js`;
    if (existsSync(entry)) found.push(entry);
  };
  consider("ajv");
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return found;
  }
  for (const name of entries) {
    if (name.startsWith(".") || name === "ajv") continue;
    if (name.startsWith("@")) {
      let scoped: string[] = [];
      try {
        scoped = readdirSync(`${root}${name}`);
      } catch {
        continue;
      }
      for (const inner of scoped) consider(`${name}/${inner}/node_modules/ajv`);
      continue;
    }
    consider(`${name}/node_modules/ajv`);
  }
  return found;
}

/**
 * `oracle` is null when no usable ajv 2020-12 could be resolved — that is a SKIP,
 * never a failure. `compileFailure` is set when a usable ajv WAS resolved but
 * refused to compile this repo's schema, which is the opposite situation: a real
 * validator rejecting the contract must fail loudly, not be mistaken for
 * "no oracle available".
 */
type Ajv2020Lookup = { oracle: Ajv2020Oracle | null; compileFailure: string | null };

function loadAjv2020(): Ajv2020Lookup {
  let root: string;
  try {
    root = fileURLToPath(new URL("../node_modules/", import.meta.url));
  } catch {
    return { oracle: null, compileFailure: null };
  }
  const requireFromHere = createRequire(import.meta.url);
  // `strict: false` + `validateFormats: false` keeps the oracle on the same
  // spec-default footing as this file: `format` is an annotation, and ajv's
  // optional strict-mode opinions are not 2020-12 assertions.
  const options = { strict: false, validateFormats: false };
  let compileFailure: string | null = null;
  for (const entry of ajv2020Candidates(root)) {
    let Ajv: new (opts: typeof options) => { compile: (candidate: unknown) => (value: unknown) => boolean };
    let version: string;
    try {
      const loaded = requireFromHere(entry) as { default?: unknown };
      Ajv = (loaded.default ?? loaded) as typeof Ajv;
      version = String(
        (requireFromHere(entry.replace(/dist[/\\]2020\.js$/, "package.json")) as { version?: unknown }).version ??
          "unknown",
      );
      if (!/^(?:[89]|[1-9]\d)\./.test(version)) continue; // draft 2020-12 landed in ajv 8
      new Ajv(options); // a copy that cannot even be constructed is not an oracle
    } catch {
      continue;
    }
    try {
      new Ajv(options).compile(schema);
    } catch (error) {
      // Resolved a real 2020-12 validator, and it REJECTED our schema. That is a
      // finding about the contract, so remember it instead of silently skipping.
      compileFailure = `ajv ${version} refused to compile schema.json: ${(error as Error).message}`;
      continue;
    }
    return {
      oracle: {
        modulePath: entry.slice(entry.indexOf("node_modules")),
        version,
        compile: (candidate: JsonSchema) => new Ajv(options).compile(candidate),
      },
      compileFailure: null,
    };
  }
  return { oracle: null, compileFailure };
}

test("oracle (opportunistic): a real ajv 2020-12 agrees with this file's hand-rolled validator", (t) => {
  const { oracle, compileFailure } = loadAjv2020();
  assert.equal(compileFailure, null, String(compileFailure));
  if (!oracle) {
    t.skip(
      "no ajv 2020-12 build resolvable under node_modules. package.json declares no ajv, so this cross-check is a" +
        " bonus only and its absence must never fail the suite.",
    );
    return;
  }
  t.diagnostic(`oracle: ajv ${oracle.version} at ${oracle.modulePath}`);
  const validateWithAjv = oracle.compile(schema);

  // Same table N7 asserts against the hand-rolled validator, deliberately not a
  // second private list: a verdict must never live in the oracle alone.
  for (const [label, envelope, expected] of ENVELOPE_VERDICT_CASES) {
    const ajvVerdict = validateWithAjv(envelope);
    const handRolledVerdict = errorsFor(envelope).length === 0;
    assert.equal(ajvVerdict, expected, `ajv disagrees with the documented expectation for ${label}`);
    assert.equal(
      handRolledVerdict,
      ajvVerdict,
      `hand-rolled validator and ajv ${oracle.version} disagree on ${label}` +
        ` (hand-rolled=${handRolledVerdict}, ajv=${ajvVerdict})`,
    );
  }

  // And the value-shape hole this file now guards is not merely a local opinion:
  // a real 2020-12 validator refuses to compile the draft-07 tuple form at all.
  const injected = cloneSchema();
  (injected.properties as Record<string, JsonSchema>).permittedPurposes.items = [
    { type: "string", pattern: "^[a-z][a-z0-9_]{2,63}$" },
  ];
  assert.throws(
    () => oracle.compile(injected),
    /items must be object,boolean|schema is invalid/,
    "ajv accepted draft-07 tuple-form items, so the shape guard's premise needs revisiting",
  );
});

// ---------------------------------------------------------------------------
// N5 — pattern asserts SHAPE, not calendar validity; the gap is a consumer MUST
// ---------------------------------------------------------------------------

test("N5: shape-valid but impossible calendar/clock values pass the schema — honest boundary, not a claim", () => {
  const instant = new RegExp(UTC_INSTANT_PATTERN, "u");
  const date = new RegExp(UTC_DATE_PATTERN, "u");
  // What the contract really enforces: shape only.
  assert.equal(instant.test("2026-02-30T25:61:61Z"), true, "the instant pattern is a syntax match, nothing more");
  assert.equal(date.test("0000-00-00"), true, "the date pattern is a syntax match, nothing more");
  assert.deepEqual(errorsFor(withField("sealedAt", "2026-02-30T25:61:61Z")), []);
  assert.deepEqual(errorsFor(withField("marketDateTaipei", "0000-00-00")), []);
  // What rejects them is the consumer-side real-instant check.
  assert.equal(parsesToRealInstant("2026-02-30T25:61:61Z"), false);
  assert.equal(parsesToRealDate("0000-00-00"), false);
  assert.equal(parsesToRealInstant("2026-02-29T00:00:00Z"), false, "2026 is not a leap year");
  assert.equal(parsesToRealDate("2026-02-29"), false);
  assert.equal(parsesToRealInstant("2026-07-24T12:00:00Z"), true);
  assert.equal(parsesToRealInstant("2024-02-29T00:00:00Z"), true);
  // ...and both documents must say so instead of implying the contract does it.
  assert.ok(
    mustSection().includes("解析成真實瞬時"),
    "README MUST list is missing the calendar-validity item (problem 4)",
  );
  assert.match(adr, /日曆有效性/, "ADR must state plainly that pattern does not check calendar validity");
  assert.match(
    String((schema.properties as Record<string, JsonSchema>).sealedAt.description),
    /LEXICAL SHAPE|lexical shape/,
    "schema must not describe the pattern as asserting RFC 3339 validity",
  );
});

test("N5: every time value in the illustrative example is a real instant / real calendar date", () => {
  // Fields come from TIME_FIELD_KINDS, i.e. from the schema, so a newly added
  // time field is checked here automatically instead of being skipped by a list
  // nobody updated. Presence is asserted explicitly: a field the example never
  // exercises must fail loudly, not stringify to "undefined" and slip past.
  assert.ok(TIME_FIELDS.length > 0, "no time field was derived from the schema — this check would be vacuous");
  for (const field of INSTANT_FIELDS) {
    assert.ok(field in example, `the example does not exercise time field ${field}`);
    const value = example[field];
    if (value === null) continue;
    assert.equal(parsesToRealInstant(String(value)), true, `${field}=${String(value)} is not a real instant`);
  }
  for (const field of DATE_FIELDS) {
    assert.ok(field in example, `the example does not exercise time field ${field}`);
    assert.equal(parsesToRealDate(String(example[field])), true, `${field} is not a real calendar date`);
  }
});

// ---------------------------------------------------------------------------
// example envelope: shape-valid, honestly labelled, not a conformance fixture
// ---------------------------------------------------------------------------

test("the example envelope validates against the schema with every required field present", () => {
  const required = schema.required as string[];
  for (const key of required) {
    assert.ok(Object.prototype.hasOwnProperty.call(example, key), `example is missing required field ${key}`);
  }
  assert.equal(Object.keys(example).length, required.length, "example must carry exactly the required fields");
  assert.deepEqual(errorsFor(example), []);
});

test("the example envelope contains only JCS-safe value types", () => {
  assert.doesNotThrow(() => canonicalize(example));
  for (const [key, value] of Object.entries(example)) {
    const kind = typeOf(value);
    assert.ok(
      ["string", "null", "array"].includes(kind),
      `${key} is a ${kind}; the restricted JCS only covers string/null/array/object`,
    );
  }
});

test("the example is labelled as illustrative, not a conformance fixture", () => {
  assert.match(EXAMPLE_URL.pathname, /not-a-conformance-fixture/);
  assert.match(examplesReadme, /不是 conformance fixture/);
  assert.match(examplesReadme, /placeholder/i);
  for (const key of schema.required as string[]) {
    assert.ok(examplesReadme.includes(key), `examples/README.md must state provenance for ${key}`);
  }
});

test("the unmet real-trading-day acceptance condition is recorded honestly, not claimed as passed", () => {
  for (const [label, text] of [
    ["examples/README.md", examplesReadme],
    ["contracts README", contractReadme],
    ["ADR-0001", adr],
  ] as const) {
    assert.match(text, /未達成/, `${label} must state the real-trading-day condition is unmet`);
  }
  assert.match(examplesReadme, /getLatestMarketTradeDate/);
  assert.match(adr, /order 3/);
});

// ---------------------------------------------------------------------------
// hygiene: no private hosts, local paths or secrets in the contract surface
// ---------------------------------------------------------------------------

test("contract surface leaks no private host, local path or secret", () => {
  const surfaces: Array<readonly [string, string]> = [
    ["schema.json", JSON.stringify(schema)],
    ["contracts README", contractReadme],
    ["examples README", examplesReadme],
    ["ADR-0001", adr],
    ["example envelope", JSON.stringify(example)],
  ];
  const forbidden: Array<readonly [RegExp, string]> = [
    [/\/Users\//, "absolute macOS home path"],
    [/\/home\/[a-z]/, "absolute Linux home path"],
    [/\/mnt\//, "mounted scratch path"],
    [/\b(?:\d{1,3}\.){3}\d{1,3}\b/, "bare IP address"],
    [/\.local\b/, "private mDNS host"],
    [/\bssh\s/, "ssh invocation"],
    [/\b(?:sk|pk|ghp|xox[abpsr])[-_][A-Za-z0-9]{8,}/, "credential-looking token"],
    [/\b(?:password|passwd|secret_key|api[_-]?key)\s*[:=]/i, "inline secret assignment"],
    [/localhost/, "localhost reference"],
  ];
  for (const [label, text] of surfaces) {
    for (const [pattern, description] of forbidden) {
      assert.doesNotMatch(text, pattern, `${label} contains a ${description}`);
    }
  }
});

test("objectUri may only be a credential-free public HTTPS location", () => {
  const node = (schema.properties as Record<string, JsonSchema>).objectUri;
  const pattern = new RegExp(String(node.pattern), "u");
  assert.equal(pattern.test(String(example.objectUri)), true);
  for (const bad of [
    "http://panshi.nomadsustaintech.com/bundle.json",
    "file:///var/data/bundle.json",
    "https://panshi.nomadsustaintech.com/bundle.json?token=abc",
    "https://panshi.nomadsustaintech.com/bundle.json#frag",
    "https://user:pw@panshi.nomadsustaintech.com/bundle.json",
    "https://panshi.nomadsustaintech.com",
    "https://PANSHI.nomadsustaintech.com/bundle.json",
    "https://panshi.nomadsustaintech.com./bundle.json",
  ]) {
    assert.equal(pattern.test(bad), false, `objectUri must reject ${bad}`);
  }
  for (const good of [
    "https://nomadsustaintech.com/bundle.json",
    "https://panshi.nomadsustaintech.com:8443/v1/bundle.json",
    "https://test.nomadsustaintech.com/bundle.json",
  ]) {
    assert.equal(pattern.test(good), true, `objectUri must accept ${good}`);
  }
});

test("objectUri rejects the four private/traversal cases the pattern used to accept", () => {
  const pattern = new RegExp(String((schema.properties as Record<string, JsonSchema>).objectUri.pattern), "u");
  const cases: Array<readonly [string, string]> = [
    // 1. IPv4 literal — the final label must be alphabetic.
    ["192.168.1.5", "IPv4 literal host"],
    ["10.0.0.1:8443", "IPv4 literal host with port"],
    // 2. private-use / special-use final label (mDNS and friends).
    ["panshi.local", "mDNS private host"],
    ["panshi.internal", "private-use TLD"],
    ["boxes.localhost", "loopback name"],
    ["db.lan", "private-use TLD"],
    // 3. single-label host — at least two labels are required.
    ["x", "single-label host"],
    ["intranet", "single-label private name"],
  ];
  for (const [host, label] of cases) {
    const uri = `https://${host}/y`;
    assert.equal(pattern.test(uri), false, `objectUri must reject ${label}: ${uri}`);
  }
  // 4. path traversal, both on a bogus host and on the real producer host.
  for (const bad of [
    "https://a.b/../../etc/passwd",
    "https://panshi.nomadsustaintech.com/../../etc/passwd",
    "https://panshi.nomadsustaintech.com/v1/../secret.json",
  ]) {
    assert.equal(pattern.test(bad), false, `objectUri must reject path traversal: ${bad}`);
  }
  // Bracketed IPv6 literals fall out of the same rule.
  assert.equal(pattern.test("https://[::1]/y"), false);
});

test("objectUri: what the pattern cannot decide is written down as an explicit consumer MUST", () => {
  // Route (b) of problem 1: the claim must not exceed the enforceable range, so
  // the residue (DNS resolution, redirects, homoglyphs, origin allowlist) is a
  // numbered MUST rather than an unenforced promise in a description.
  const section = mustSection();
  assert.ok(section.includes("`objectUri` 必須是生產者的公開發布位址"), "README MUST list is missing the objectUri item");
  for (const residue of ["loopback", "link-local", "redirect", "punycode", "allowlist"]) {
    assert.ok(section.includes(residue), `objectUri MUST item does not cover: ${residue}`);
  }
  const description = String((schema.properties as Record<string, JsonSchema>).objectUri.description);
  assert.match(description, /MECHANICALLY enforces/, "schema must say which half the pattern really enforces");
  assert.match(description, /consumer MUST/, "schema must hand the rest to the consumer explicitly");
  assert.doesNotMatch(
    description,
    /Never an internal host/,
    "schema still makes the blanket claim nobody enforced (problem 1)",
  );
  assert.match(adr, /pattern 判不了的/, "ADR must split enforced vs consumer-MUST for objectUri");
});

test("the envelope never admits character state, narrative, forecast or trade instruction fields", () => {
  const keys = Object.keys(schema.properties as Record<string, JsonSchema>);
  for (const key of keys) {
    assert.doesNotMatch(
      key,
      /(character|persona|narrative|symbol|motif|forecast|prediction|winRate|targetPrice|signal|recommend|buy|sell)/i,
      `forbidden semantic field in the envelope: ${key}`,
    );
  }
  assert.equal(schema.additionalProperties, false, "the envelope must stay fail-closed on unknown fields");
});

// ---------------------------------------------------------------------------
// order 5 — published conformance fixtures
//
// These run this file's OWN zero-dependency validator and its OWN digest
// arithmetic over the bytes the producer actually published, so a fixture that
// drifts from the contract fails here rather than in a consumer's mirror.
//
// Provenance, stated once and not softened: the fixtures were emitted by
// `emitFactManifest()` from SYNTHETIC selections and an INJECTED ingest ledger
// (the local market database is empty and the upstream quote host is
// unreachable here). The bytes are genuinely producer-emitted, so shape and
// hash arithmetic are conformance-grade; the market content is not, and the
// research note's real-trading-day acceptance condition remains unmet. The
// honesty labelling that says so is itself asserted below.
// ---------------------------------------------------------------------------

/**
 * JCS over the FULL value domain. The `canonicalize()` above is deliberately
 * restricted to the types an ENVELOPE may contain (string / null / array /
 * object) so it can never silently diverge; a sealed BUNDLE legitimately carries
 * numbers and booleans (close prices, session counts, ecliptic longitudes,
 * `securityDirectionWeight: 0`), so the byte-identity check below needs the
 * full form. Written independently of the producer's implementation on purpose:
 * a fixture is only conformance evidence if a second implementation agrees.
 */
function canonicalizeAny(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), `${String(value)} has no JCS serialisation`);
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalizeAny).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalizeAny(value[key])}`)
    .join(",")}}`;
}

const FIXTURE_RELEASE = "v0.1.0";
const FIXTURE_ROOT_URL = new URL(`../contracts/fact-manifest/fixtures/${FIXTURE_RELEASE}/`, import.meta.url);
const FIXTURE_ROOT = fileURLToPath(FIXTURE_ROOT_URL);
const CHANGELOG_URL = new URL("../contracts/fact-manifest/CHANGELOG.md", import.meta.url);

const fixturesReadme = readFileSync(new URL("README.md", FIXTURE_ROOT_URL), "utf8");
const changelog = readFileSync(CHANGELOG_URL, "utf8");

type SealedFixture = {
  /** `<marketDate>/<manifest file>`, used as the assertion label. */
  label: string;
  manifestPath: string;
  bundlePath: string;
  manifestBytes: Buffer;
  bundleBytes: Buffer;
  envelope: Record<string, JsonValue>;
  bundle: Record<string, JsonValue>;
};

function loadFixtures(): SealedFixture[] {
  const loaded: SealedFixture[] = [];
  for (const day of readdirSync(FIXTURE_ROOT).sort()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    for (const file of readdirSync(`${FIXTURE_ROOT}/${day}`).sort()) {
      const manifest = /^manifest\.v1(\.r\d+)?\.json$/.exec(file);
      if (!manifest) continue;
      const bundleFile = `bundle.v1${manifest[1] ?? ""}.json`;
      const manifestPath = `${FIXTURE_ROOT}/${day}/${file}`;
      const bundlePath = `${FIXTURE_ROOT}/${day}/${bundleFile}`;
      assert.ok(existsSync(bundlePath), `${day}/${file} has no sibling ${bundleFile}`);
      const manifestBytes = readFileSync(manifestPath);
      const bundleBytes = readFileSync(bundlePath);
      loaded.push({
        label: `${day}/${file}`,
        manifestPath,
        bundlePath,
        manifestBytes,
        bundleBytes,
        envelope: JSON.parse(manifestBytes.toString("utf8")) as Record<string, JsonValue>,
        bundle: JSON.parse(bundleBytes.toString("utf8")) as Record<string, JsonValue>,
      });
    }
  }
  return loaded;
}

const FIXTURES = loadFixtures();

/** Asia/Taipei is a fixed UTC+8 offset with no DST, so this needs no tz database. */
const taipeiDateOf = (instant: string): string =>
  new Date(Date.parse(instant) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

const bundleRevisions = (fixture: SealedFixture): Array<Record<string, JsonValue>> =>
  fixture.bundle.revisions as unknown as Array<Record<string, JsonValue>>;

test("fixtures: the published release carries 3-5 sealed manifests, each with its bundle", () => {
  assert.ok(
    FIXTURES.length >= 3 && FIXTURES.length <= 5,
    `expected 3-5 conformance manifests in ${FIXTURE_RELEASE}, found ${FIXTURES.length}`,
  );
});

test("fixtures: every published manifest validates against the pinned schema", () => {
  for (const fixture of FIXTURES) {
    const required = schema.required as string[];
    for (const key of required) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(fixture.envelope, key),
        `${fixture.label} is missing required field ${key}`,
      );
    }
    assert.equal(
      Object.keys(fixture.envelope).length,
      required.length,
      `${fixture.label} must carry exactly the required fields (additionalProperties is false)`,
    );
    assert.deepEqual(errorsFor(fixture.envelope), [], `${fixture.label} failed schema validation`);
  }
});

test("fixtures: manifestHash, both set digests and objectHash all recompute from the published bytes", () => {
  for (const fixture of FIXTURES) {
    assert.equal(
      manifestHashOf(fixture.envelope),
      fixture.envelope.manifestHash,
      `${fixture.label}: manifestHash does not recompute (rule: exclude only itself, keep objectHash in)`,
    );
    assert.equal(
      setDigest(fixture.envelope.interactionFactRevisionIds as string[]),
      fixture.envelope.interactionFactSetDigest,
      `${fixture.label}: interactionFactSetDigest does not recompute`,
    );
    assert.equal(
      setDigest(fixture.envelope.outcomeEvidenceRevisionIds as string[]),
      fixture.envelope.outcomeEvidenceSetDigest,
      `${fixture.label}: outcomeEvidenceSetDigest does not recompute`,
    );
    assert.equal(
      sha256Prefixed(fixture.bundleBytes),
      fixture.envelope.objectHash,
      `${fixture.label}: objectHash does not match the sealed bundle bytes`,
    );
  }
});

test("fixtures: the published bytes ARE the JCS canonical form (no reformatting step in between)", () => {
  for (const fixture of FIXTURES) {
    assert.equal(
      fixture.bundleBytes.toString("utf8"),
      canonicalizeAny(fixture.bundle as unknown as JsonValue),
      `${fixture.label}: the bundle file is not byte-identical to its JCS canonical form`,
    );
    assert.equal(
      fixture.manifestBytes.toString("utf8"),
      canonicalizeAny(fixture.envelope as unknown as JsonValue),
      `${fixture.label}: the manifest file is not byte-identical to its JCS canonical form`,
    );
  }
});

test("fixtures: every allowlisted id resolves in the bundle, and the two allowlists never overlap", () => {
  for (const fixture of FIXTURES) {
    const interaction = fixture.envelope.interactionFactRevisionIds as string[];
    const outcome = fixture.envelope.outcomeEvidenceRevisionIds as string[];
    const inBundle = bundleRevisions(fixture).map((revision) => revision.factRevisionId as string);

    assert.deepEqual(
      interaction.filter((id) => outcome.includes(id)),
      [],
      `${fixture.label}: an id appears on both allowlists`,
    );
    for (const id of [...interaction, ...outcome]) {
      assert.ok(inBundle.includes(id), `${fixture.label}: ${id} does not resolve inside the sealed bundle`);
    }
    // MUST item 9, other direction: a bundle revision no allowlist names would
    // be usable-looking but unauthorised.
    for (const id of inBundle) {
      assert.ok(
        interaction.includes(id) || outcome.includes(id),
        `${fixture.label}: bundle revision ${id} is on neither allowlist`,
      );
    }
    assert.equal(new Set(inBundle).size, inBundle.length, `${fixture.label}: duplicate fact revision id in bundle`);
    assert.ok(interaction.length > 0, `${fixture.label}: an interaction allowlist is never empty`);
  }
});

test("fixtures: the cross-field MUST invariants the README lists all hold", () => {
  for (const fixture of FIXTURES) {
    const e = fixture.envelope as Record<string, string | null>;
    const at = (field: string): number => Date.parse(e[field] as string);

    // items 1, 2, 4, 5
    assert.ok(at("rightsValidFrom") <= at("sealedAt"), `${fixture.label}: rights not yet in force at sealing`);
    if (e.rightsValidUntil !== null) {
      assert.ok(at("rightsValidFrom") < at("rightsValidUntil"), `${fixture.label}: empty rights window`);
      assert.ok(at("sealedAt") <= at("rightsValidUntil"), `${fixture.label}: rights expired at sealing`);
    }
    assert.ok(
      at("interactionCutoffAt") <= at("evidenceCutoffAt"),
      `${fixture.label}: interactionCutoffAt is later than evidenceCutoffAt`,
    );
    assert.ok(at("evidenceCutoffAt") <= at("sealedAt"), `${fixture.label}: sealed before its evidence cutoff`);

    // item 6
    for (const field of ["interactionCutoffAt", "evidenceCutoffAt"]) {
      assert.ok(
        taipeiDateOf(e[field] as string) >= (e.marketDateTaipei as string),
        `${fixture.label}: ${field} falls before the sealed market date in Asia/Taipei`,
      );
    }

    // item 8 — historical knowability, per revision
    for (const revision of bundleRevisions(fixture)) {
      assert.ok(
        Date.parse(revision.worldPublishedAt as string) <= at("evidenceCutoffAt"),
        `${fixture.label}: ${String(revision.factRevisionId)} was not knowable at the evidence cutoff`,
      );
    }

    // item 16 — every time value is a real instant / real calendar date
    for (const field of INSTANT_FIELDS) {
      const value = e[field];
      if (value === null) continue;
      assert.ok(parsesToRealInstant(value as string), `${fixture.label}: ${field} is not a real instant`);
    }
    for (const field of DATE_FIELDS) {
      assert.ok(parsesToRealDate(e[field] as string), `${fixture.label}: ${field} is not a real calendar date`);
    }
  }
});

test("fixtures: no ranking, direction or salience quantity crossed into any sealed bundle", () => {
  // The generator deliberately puts these distinctive values on its INPUT.
  const rankingValues = ["4.9317", "6.1289", "7.321"];
  const rankingKeys = [
    "categoryScore",
    "salience",
    "dailyChangePercent",
    "volumeRatio",
    "targetPrice",
    "winRate",
    "direction",
    "motif",
  ];
  for (const fixture of FIXTURES) {
    const text = fixture.bundleBytes.toString("utf8");
    for (const value of rankingValues) {
      assert.ok(!text.includes(value), `${fixture.label}: ranking quantity ${value} reached the sealed bundle`);
    }
    for (const key of rankingKeys) {
      assert.ok(!text.includes(key), `${fixture.label}: forbidden key fragment "${key}" reached the sealed bundle`);
    }
    const attestations = fixture.bundle.attestations as unknown as Record<string, JsonValue>;
    assert.equal(attestations.securityDirectionWeight, 0, `${fixture.label}: securityDirectionWeight must be zero`);
    assert.equal(attestations.editorialCategoryUse, "tag-only", `${fixture.label}: category use must stay tag-only`);
    assert.equal(
      attestations.symbolicScope,
      "company-static-natal-longitude-only",
      `${fixture.label}: symbolic scope must stay company-static-longitude-only`,
    );
  }
});

test("fixtures: objectUri names the sibling bundle file, so a mirror can pin the pair", () => {
  for (const fixture of FIXTURES) {
    const bundleFile = fixture.bundlePath.slice(fixture.bundlePath.lastIndexOf("/") + 1);
    const day = fixture.envelope.marketDateTaipei as string;
    assert.ok(
      (fixture.envelope.objectUri as string).endsWith(`/${day}/${bundleFile}`),
      `${fixture.label}: objectUri does not name ${day}/${bundleFile}`,
    );
  }
});

test("fixtures: the release covers the branches a consumer would otherwise never exercise", () => {
  const emptyOutcome = FIXTURES.filter((f) => (f.envelope.outcomeEvidenceRevisionIds as string[]).length === 0);
  assert.ok(emptyOutcome.length >= 1, "no interaction-only fixture: the empty-outcome branch is untested");
  for (const fixture of emptyOutcome) {
    assert.equal(
      fixture.envelope.outcomeEvidenceSetDigest,
      EMPTY_SET_DIGEST,
      `${fixture.label}: an empty outcome allowlist must carry the empty-set digest`,
    );
  }
  assert.ok(
    FIXTURES.some((f) => f.envelope.rightsValidUntil === null),
    "no open-ended-licence fixture: the rightsValidUntil null branch is untested",
  );
  assert.ok(
    FIXTURES.some((f) => (f.envelope.outcomeEvidenceRevisionIds as string[]).length > 0),
    "no fixture releases outcome evidence",
  );

  const corrections = FIXTURES.filter((f) => (f.bundle.manifestRevision as unknown as number) > 1);
  assert.ok(corrections.length >= 1, "no correction fixture: the revision + supersedes branch is untested");
  for (const correction of corrections) {
    const supersedes = correction.bundle.supersedesManifestId as string;
    assert.ok(supersedes, `${correction.label}: a correction must name the manifest it supersedes`);
    const original = FIXTURES.find((f) => f.envelope.manifestId === supersedes);
    assert.ok(original, `${correction.label}: superseded manifest ${supersedes} is not published alongside it`);
    // Not overwritten: the superseded release is still there, under its own id.
    assert.notEqual(original?.envelope.manifestId, correction.envelope.manifestId);
    assert.notEqual(original?.envelope.manifestHash, correction.envelope.manifestHash);
    for (const revision of bundleRevisions(correction)) {
      assert.ok(
        typeof revision.supersedesFactId === "string" && revision.supersedesFactId.length > 0,
        `${correction.label}: ${String(revision.factRevisionId)} must supersede its previous revision`,
      );
    }
  }
});

test("fixtures: the synthetic provenance is stated, not implied, and the unmet condition stays unmet", () => {
  for (const [label, text] of [
    ["fixtures README", fixturesReadme],
    ["CHANGELOG", changelog],
  ] as const) {
    assert.match(text, /合成/, `${label} must state that the fixture inputs are synthetic`);
    assert.match(text, /未達成/, `${label} must keep the real-trading-day condition recorded as unmet`);
  }
  // The identity values themselves must be self-labelling in a consumer's grep.
  for (const fixture of FIXTURES) {
    for (const field of ["signatureKeyId", "marketCalendarRevision", "finalityPolicyRevision", "clockAuthorityRevision", "licenseClass"]) {
      assert.match(
        fixture.envelope[field] as string,
        /synthetic/,
        `${fixture.label}: ${field} must say it is a synthetic conformance identity`,
      );
    }
  }
  // ADR-0001 listed "no version to pin" as an order-5 gap; the CHANGELOG closes
  // it with an explicit semver rule rather than a version number alone.
  for (const rule of ["patch", "minor", "major"]) {
    assert.ok(changelog.includes(rule), `CHANGELOG must state the ${rule} rule`);
  }
  assert.match(changelog, /v0\.1\.0/, "CHANGELOG must publish v0.1.0");
});

test("fixtures: the published bytes leak no private host, local path or secret", () => {
  const forbidden: Array<readonly [RegExp, string]> = [
    [/\/Users\//, "absolute macOS home path"],
    [/\/home\/[a-z]/, "absolute Linux home path"],
    [/\/mnt\//, "mounted scratch path"],
    [/\b(?:\d{1,3}\.){3}\d{1,3}\b/, "bare IP address"],
    [/\.local\b/, "private mDNS host"],
    [/\b(?:sk|pk|ghp|xox[abpsr])[-_][A-Za-z0-9]{8,}/, "credential-looking token"],
    [/localhost/, "localhost reference"],
  ];
  for (const fixture of FIXTURES) {
    for (const [pattern, description] of forbidden) {
      assert.doesNotMatch(
        fixture.manifestBytes.toString("utf8"),
        pattern,
        `${fixture.label} manifest contains a ${description}`,
      );
      assert.doesNotMatch(
        fixture.bundleBytes.toString("utf8"),
        pattern,
        `${fixture.label} bundle contains a ${description}`,
      );
    }
  }
});

test("fixtures: tampering with objectHash breaks manifestHash (the isolation alarm really fires)", () => {
  const [first] = FIXTURES;
  assert.ok(first, "at least one fixture must be published");
  const tampered = { ...first.envelope, objectHash: `sha256:${"0".repeat(64)}` };
  assert.notEqual(
    manifestHashOf(tampered),
    first.envelope.manifestHash,
    "swapping the bundle and its objectHash together must still break manifestHash",
  );
  assert.deepEqual(errorsFor(tampered), [], "the tampered envelope is still SHAPE-valid — only the hash catches it");
});
