import assert from "node:assert/strict";
import test from "node:test";
import { fetchCompanyEventCheck } from "@/lib/company-events";

const originalFetch = globalThis.fetch;

function withFetchCallCounter(response: () => Response) {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return response();
  }) as typeof fetch;
  return () => calls;
}

test("TPEx symbols never hit the TWSE-only sources and never report checked/found", async () => {
  const getCalls = withFetchCallCounter(() => {
    throw new Error("fetch must not be called for a TPEx symbol");
  });
  try {
    const result = await fetchCompanyEventCheck("6488", "2026-07-20", "TPEx");
    assert.equal(result.status, "unavailable");
    assert.equal(result.checks[0].label, "官方公司事件");
    assert.equal(result.checks[0].state, "unavailable");
    assert.notEqual(result.checks[0].state, "checked");
    assert.notEqual(result.checks[0].state, "found");
    assert.match(result.checks[0].detail, /TPEx/);
    assert.match(result.checks[0].detail, /尚未接入/);
    assert.equal(result.items.length, 0);
    assert.equal(getCalls(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("TPEx status is unavailable even when the symbol would otherwise have events nearby", async () => {
  // Regression guard for the exact failure scenario in the audit: a TPEx
  // (over-the-counter) company genuinely has a nearby corporate event, but
  // because the symbol is not in TWSE's dataset, the old code queried TWSE,
  // found nothing, and reported status:"checked" with items:[] — silently
  // telling downstream "no material events" when the event was simply never
  // checked. The new code must never reach the TWSE fetch path at all.
  const getCalls = withFetchCallCounter(() => {
    throw new Error("fetch must not be called for a TPEx symbol");
  });
  try {
    const result = await fetchCompanyEventCheck("6488", "2026-07-20", "TPEx");
    assert.equal(result.status, "unavailable");
    assert.equal(result.items.length, 0);
    assert.equal(getCalls(), 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("TWSE symbols keep querying the four official sources unchanged", async () => {
  const getCalls = withFetchCallCounter(() => new Response(JSON.stringify([]), { status: 200 }));
  try {
    const result = await fetchCompanyEventCheck("2330", "2026-07-20", "TWSE");
    assert.equal(getCalls(), 4);
    assert.equal(result.status, "checked");
    assert.equal(result.checks[0].label, "官方公司事件");
    assert.equal(result.checks[0].state, "checked");
    assert.equal(result.items.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("TWSE symbols still report unavailable per-source when a fetch fails, not full unavailable status", async () => {
  const getCalls = withFetchCallCounter(() => new Response(null, { status: 500 }));
  try {
    const result = await fetchCompanyEventCheck("2330", "2026-07-20", "TWSE");
    assert.equal(getCalls(), 4);
    assert.equal(result.status, "unavailable");
    assert.equal(result.checks[0].state, "unavailable");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
