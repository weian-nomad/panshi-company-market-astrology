# fact manifest 契約 CHANGELOG

本檔記錄**契約 artifact 的發布版本**（schema ＋ conformance fixtures），供消費者 pin。版本號是契約自己的 semver，與 `contractVersion: "fact-manifest/v1"`（envelope 內的 major 家族標記）是兩件事：`fact-manifest/v1` 是讀取窗口的名字，本檔的 `vX.Y.Z` 是該窗口內的發布序號。

## 版本規則（沿用 ADR-0001「後果」段，未自創）

- **patch**（`v0.1.0 → v0.1.1`）：不改語意的修正 —— 文件澄清、錯字、補測試、修正不影響任何欄位判定的描述。已發布的 fixture bytes **不得**變動。
- **minor**（`v0.1.0 → v0.2.0`）：additive —— 新增 optional 欄位、新增 fixture、新增 `permittedPurposes` 值。既有 pinned 消費者不需改就能繼續驗過既有 fixture。
- **major**（`v0.x → v1.0`，以及日後的 `v1 → v2`）：刪欄位、改 enum、改時間或金額語意。已知會踩到 major 的變更：加入 `modeDomain: "current"` 及其可知性規則、`TW` 以外的 jurisdiction。
- **讀取窗口**：生產者至少保留當期與前一個 major 的讀取窗口。
- **`additionalProperties: false` 的後果**：pinned 消費者遇到未知欄位就是遇到**未支援版本**，應隔離告警，不是忽略欄位繼續跑。因此「加欄位」對生產者是 minor，對還沒升版的消費者是**硬拒**——升版節奏要先講好再發。
- 已發布的 fixture 目錄是 immutable：檔案權限 `0444`、以 `flag: "wx"` 寫入。修正走**新版本目錄**，不就地編輯。

---

## v0.1.0 — 2026-09-03

第一個可 pin 的發布。在此之前消費者沒有任何版本可 pin（ADR-0001「後果」段列為 order 5 的缺口）。

**新增**

- `fixtures/v0.1.0/` —— 五份 conformance manifest ＋ 對應的 sealed bundle，涵蓋四種分支：完整發布、interaction-only（空 outcome allowlist ＋ 空集 digest）、跨市場日的 revision 1 與其 revision 2 更正（supersedes，不覆寫）、無象徵事實 ＋ 開放式授權（`rightsValidUntil: null`）。逐份說明見 `fixtures/v0.1.0/README.md`。
- `fixtures/v0.1.0/README.md` —— fixture provenance 與消費者用法。
- 本 CHANGELOG。
- 生產者側產生器 `scripts/emit-fact-manifest-fixtures.ts`（`npm run fixtures:fact-manifest`）。

**未變更**

- `schema.json` 一個位元組都沒動。v0.1.0 **不是** schema 的變更，是「把既有 schema 加上可 pin 的 fixture 與版本號一起發布」。

**⚠️ 這批 fixture 是合成輸入封出來的**

四組 `DailyFiveSelection`、ingest ledger 與發布身分都是手寫合成值，ledger 以 `ingestDayLookup` 注入，本機市場庫未被讀取。bytes 本身是 order 4 的 `emitFactManifest()` 真的產出的、未經手改，所以**形狀與雜湊算術**可 conformance；**市場內容不可**。研究筆記 `PANSHI-RESEARCH-x-GAME-CONNECTION-2026-07-23.md:230`「真實交易日資料通過 schema 驗證」**仍未達成**，本批 fixture 不得被引用為該條件的證據（理由與前置條件見 `README.md`）。

**尚未支援（不是漏寫）**

- 簽章值欄位（對 `manifestHash` 的 detached signature）。v1 只有 `signatureKeyId`，因此本發布提供的是 **pinned bytes 的自洽性**，不是來源鑑別。補上它是 additive（minor），但會把「消費者必須驗簽」變成硬需求。
- 真正簽發的發布身分。本批 fixture 的身分值一律帶 `synthetic-conformance` 字樣。
