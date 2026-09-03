# examples/ — 說明性範例（**不是 conformance fixture**）

本目錄目前只有一個檔：

- `illustrative-envelope.not-a-conformance-fixture.json`

它的用途只有兩個：讓讀者看見 `fact-manifest/v1` envelope 的**形狀**，以及讓 `tests/fact-manifest-contract.test.ts` 有一個 shape-valid 的正例可以打（正例通過、負例被拒）。

## 它不是什麼（先講清楚，避免被誤引）

- **它不是 conformance fixture。** conformance fixtures 必須由生產者連同帶 semver 的唯讀契約 artifact 一起發布（ADR-0001 後果段列為 order 5），現在還沒有。檔名帶 `not-a-conformance-fixture` 就是為了讓任何人 grep 到它時不會誤用。
- **它不代表「真實交易日端到端驗證通過」。** 研究筆記 `PANSHI-RESEARCH-x-GAME-CONNECTION-2026-07-23.md:230` 的驗收條件「該真實交易日資料通過 schema 驗證」**目前未達成**，前置條件見下節。本檔任何欄位都不得被引用為該條件的證據。
- **它不是可下載的 sealed bundle。** `objectUri` 指向的 bundle **不存在**，`objectHash` 是對一段固定字面字串取的雜湊（見下表），不是對任何真實 bundle 取的雜湊。

## 「真實交易日」條件為何未達成（實測，非推測）

1. 本機 `data/panshi-market.db` 是空庫：`companies`、`daily_prices`、`ingest_log` 三張表 row count 皆為 **0**（2026-07-25 實測）。因此 `getLatestMarketTradeDate()`（`studio/facts.ts:267`）回傳 `null`，`createDailyCandidatePool()`（`studio/facts.ts:296`）跑不出任何真實交易日的 candidate pool，`DailyFiveSelection` 也就產不出來。
2. 即使市場庫有資料，`DailyFiveSelection`（`studio/selection.ts:369-383`）的形狀與本 envelope 的 25 個必填欄位**不同構**：fact revision 身分（`sf_…`）、簽章金鑰、rights manifest、finality policy、clock authority 在生產端**都還沒有來源**，`ingest_log`（`lib/market-db.ts:58-65`）也還沒有 `world_published_at` / `platform_received_at`。
3. 因此達成該條件的前置是：**order 3（雙時戳）落地 ＋ 市場庫有真實交易日資料 ＋ order 4（emit 管線與上述五類身分來源）**。三者到位後才能用真實交易日資料產出真 envelope，並把 conformance fixture 補進本目錄。

在那之前，正確做法是承認未達成；把手填的 25 個值謊稱為「真實交易日通過驗證」會讓下游 pin 到一個沒有生產者背書的形狀。

## 逐欄位 provenance

**真實市場資料衍生的欄位數：0 / 25。** 空市場庫下沒有任何欄位能從真實市場資料導出。下表把 25 個值分成三類：

- `PLACEHOLDER` — 手填的形狀合法值，無來源，**不得**被當成事實。
- `CONVENTION` — 由契約本身寫死的常數（`const`）。
- `COMPUTED` — 用 README 記載的演算法，對本檔的 placeholder 輸入實際算出來的值（可重算驗證；`tests/fact-manifest-contract.test.ts` 每次都重算比對）。

| 欄位 | 類別 | 來源／備註 |
| --- | --- | --- |
| `contractVersion` | CONVENTION | schema `const "fact-manifest/v1"` |
| `modeDomain` | CONVENTION | schema `const "historical"` |
| `jurisdiction` | CONVENTION | schema `const "TW"` |
| `manifestId` | PLACEHOLDER | 手填；生產端尚無 manifest id 產生者 |
| `manifestHash` | COMPUTED | 對「移除 `manifestHash` 後（`objectHash` 保留在內）」的物件取 JCS bytes 的 SHA-256 |
| `signatureKeyId` | PLACEHOLDER | 值刻意寫成 `…-unissued`；生產端尚無簽章金鑰。**本 envelope 也還沒有簽章值欄位**（not-yet-supported） |
| `sealedAt` | PLACEHOLDER | 手填時戳，非真實封存事件 |
| `marketSessionId` | PLACEHOLDER | 手填；生產端尚無 session id 產生者 |
| `marketDateTaipei` | PLACEHOLDER | 手填的**形狀合法日期**；**未**對交易日曆驗證過（空市場庫、且 `marketCalendarRevision` 尚無來源），不得視為已確認的交易日 |
| `marketCalendarRevision` | PLACEHOLDER | `…-unissued`；交易日曆版本管理尚未建立 |
| `interactionCutoffAt` | PLACEHOLDER | 手填；已刻意滿足 README 的跨欄位不變式（`<= evidenceCutoffAt`） |
| `evidenceCutoffAt` | PLACEHOLDER | 手填；已刻意滿足 `<= sealedAt` |
| `finalityPolicyRevision` | PLACEHOLDER | `…-unissued` |
| `clockAuthorityRevision` | PLACEHOLDER | `…-unissued` |
| `rightsManifestId` | PLACEHOLDER | 手填；生產端尚無 rights manifest |
| `licenseClass` | PLACEHOLDER | `…-unissued`；授權分類法尚未定義 |
| `rightsValidFrom` | PLACEHOLDER | 手填；刻意滿足 `<= sealedAt` |
| `rightsValidUntil` | PLACEHOLDER | 手填非 null 值，用來示範非 null 時仍須符合 pattern；`null`（開放式授權）同樣合法，由測試另行覆蓋 |
| `permittedPurposes` | PLACEHOLDER | 單一值 `contract_shape_illustration`，明示本檔只供形狀示意 |
| `interactionFactRevisionIds` | PLACEHOLDER | 兩筆 `sf_placeholder_interaction_…`，不對應任何真實 fact revision |
| `interactionFactSetDigest` | COMPUTED | 對上列 id 去重、按 UTF-8 位元組排序、以單一 `\n` 接合後取 SHA-256 |
| `outcomeEvidenceRevisionIds` | PLACEHOLDER | 一筆 `sf_placeholder_outcome_…`；刻意非空，以便測試同時覆蓋空／非空兩個 `if/then` 分支 |
| `outcomeEvidenceSetDigest` | COMPUTED | 同上演算法 |
| `objectUri` | PLACEHOLDER | 形狀合法的公開 HTTPS 位址（沿用 schema `$id` 既有的公開網域，不揭露新主機）；**該位址沒有檔案** |
| `objectHash` | PLACEHOLDER | 對固定字面字串 `panshi-fact-manifest-illustrative-placeholder-bundle` 的 UTF-8 bytes 取 SHA-256，以免看起來像亂編的 hex。**不是**任何真實 bundle 的雜湊 |

## 重算方式

`manifestHash`、`interactionFactSetDigest`、`outcomeEvidenceSetDigest` 三個 COMPUTED 值，全部由 `tests/fact-manifest-contract.test.ts` 在每次執行時依 `../README.md` 記載的慣例重算並斷言相符。若有人改動本檔而沒有重算，測試會失敗。
