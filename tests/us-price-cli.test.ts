import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

const projectRoot = new URL("../", import.meta.url);
const header = "date,open,high,low,close,volume";
const syntheticRow = "2025-03-07,10,12,9,11,100";
const syntheticSource = "https://fixtures.example.com/test";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "panshi-price-cli-"));
  const dbPath = join(dir, "market.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  function csv(name: string, ...rows: string[]) {
    const path = join(dir, name);
    writeFileSync(path, [header, ...rows, ""].join("\n"));
    return path;
  }

  function run(file: string, basis = "raw", source = syntheticSource) {
    // Execute the same plain Node entry point as npm run import:us-prices.
    const result = spawnSync(process.execPath, [
      "--import", "./scripts/register-path-alias.mjs", "scripts/import-us-prices.ts",
      "--symbol", "AAPL", "--file", file,
      "--source-name", "Synthetic test fixture", "--source-url", source,
      "--licence", "Synthetic data for testing only", "--basis", basis,
    ], {
      cwd: projectRoot,
      encoding: "utf8",
      env: { ...process.env, MARKET_DB_PATH: dbPath },
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result;
  }

  return { dir, dbPath, csv, run };
}

test("CLI imports synthetic bars and provenance together and refuses bad, duplicate and mixed-basis files", (t) => {
  const { dbPath, csv, run } = setup(t);
  const original = csv("synthetic-raw.csv", syntheticRow);
  const accepted = run(original);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stderr, "");
  assert.deepEqual(JSON.parse(accepted.stdout), {
    priceKey: "US:AAPL", rows: 1, from: "2025-03-07", to: "2025-03-07", basis: "raw",
  });

  const bad = run(csv("synthetic-bad.csv", "2025-03-10,20,22,19,21,100", "2025-02-30,20,22,19,21,100"));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /第 3 行：日期必須是存在的 YYYY-MM-DD/);

  const duplicate = run(original);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /這個檔案已經匯入過/);

  const mixed = run(csv("synthetic-adjusted.csv", "2025-03-10,20,22,19,21,100"), "split-adjusted");
  assert.equal(mixed.status, 1);
  assert.match(mixed.stderr, /同一系列只能有一種基準/);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const bars = db.prepare("SELECT symbol, date, close FROM daily_prices").all();
    assert.deepEqual(bars.map((row) => ({ ...row })), [{ symbol: "US:AAPL", date: "2025-03-07", close: 11 }]);
    const imports = db.prepare("SELECT price_key, basis, source_url, row_count FROM price_imports").all();
    assert.deepEqual(imports.map((row) => ({ ...row })), [{
      price_key: "US:AAPL", basis: "raw", source_url: syntheticSource, row_count: 1,
    }]);
  } finally {
    db.close();
  }
});

test("CLI rejects a source hostname with a reserved suffix and a final DNS root dot", (t) => {
  const { csv, run } = setup(t);
  const result = run(csv("synthetic-raw.csv", syntheticRow), "raw", "https://fixtures.invalid./test");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /資料來源網址必須是公開網域/);
});

test("CLI rejects synthetic prices that overflow and volumes that lose integer precision", (t) => {
  const { csv, run } = setup(t);
  const oversizedPrice = "9".repeat(330);
  const price = run(csv("synthetic-overflow.csv", `2025-03-07,${oversizedPrice},${oversizedPrice},9,11,100`));
  assert.equal(price.status, 1);
  assert.match(price.stderr, /開高低收超出可表示的數值範圍/);

  const volume = run(csv("synthetic-unsafe-volume.csv", "2025-03-07,10,12,9,11,9007199254740993"));
  assert.equal(volume.status, 1);
  assert.match(volume.stderr, /成交量超出可精確表示的整數範圍/);
});

test("CLI reports an unexpected file failure without publishing its path", (t) => {
  const { dir, run } = setup(t);
  const result = run(join(dir, "missing.csv"));
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), "無法匯入行情，請確認檔案可讀取且資料庫可寫入。");
});
