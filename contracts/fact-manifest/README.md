# fact manifest 契約（生產者權威來源）

本目錄是跨產品 fact manifest 契約的唯一權威來源。本 repo 是市場事實的**生產者**；下游消費產品只 pin 已發布的 exact 版本並建立唯讀 mirror，不自行定義契約形狀。裁決與理由見 `docs/adr/0001-fact-manifest-contract-ownership.md`。

- `schema.json` — `fact-manifest/v1`，JSON Schema draft 2020-12，`modeDomain` 只支援 `historical`。
- 遊戲（消費者）側 `panshi-living-market/contracts/sealed-facts/v1/`（commit `217d1f4`）已標記 **superseded / legacy**；同 repo 較新的 `contracts/world-fact-manifest/v1/` 是**未經生產者批准的消費者草稿**（只涵蓋 current 模式）。兩者都不得再作為契約來源。

## 這份 envelope 是什麼、不是什麼

一個 manifest 描述**一個已封存的市場事實發布**：發布身分、授權、三種分離時間、兩組 immutable allowlist，以及 sealed 物件的位置與雜湊。它引用 fact revision，不內嵌事實數值；它不含角色狀態、敘事、象徵、勝率、預測、目標價或任何買賣指令。

與 `docs/STUDIO.md` 每日影片的 **content manifest** 是兩件不同的東西，不要混用名詞。

## 必須遵守的語意（schema 無法單靠型別表達的部分）

- **可知性（historical）**：只看 `world_published_at <= evidenceCutoffAt`。`platform_received_at` 不得提前放行任何事實。
- **兩組 allowlist 不可互相代替**：只有 `interactionFactRevisionIds` 能進 exposure／attention／appraisal／action；`outcomeEvidenceRevisionIds` 只供 paper outcome、更正與盤後 editorial。同一筆 revision 同時合格時，兩條 pipeline 各自引用自己的 ref。`outcomeEvidenceRevisionIds` 為空陣列＝本次不發布 outcome 證據，消費者就不跑 outcome pipeline，不得回頭用 interaction allowlist 代替。
- **三種時間分離**：`interactionCutoffAt` 只裁決消費端 command；`finalityPolicyRevision` 只裁決結算與揭曉；rights validity 只作 build／bind gate，永不充當世界時間。
- **更正**：發新 manifest 並 supersede 舊的，永不覆寫既有 manifest；fact revision 同樣只增不覆寫（`supersedes_fact_id`）。
- **fail closed**：`additionalProperties: false`；未知欄位、未知 `permittedPurposes`、雜湊不符、授權過期或聲稱 `current` 的封包一律隔離告警，不得寬鬆解析。

## 正規化與雜湊慣例（沿用 sealed-fact 既有慣例，未自創）

1. 正規化一律 RFC 8785 JCS（key 排序、緊湊分隔、無多餘空白）；雜湊字串一律 `sha256:<lowercase-hex>`。
2. `manifestHash` — 對**只移除 `manifestHash` 自身**後的 manifest 物件取 JCS bytes 的 SHA-256（雜湊排除自身）。`objectHash` **必須留在被雜湊的 bytes 之內**。理由見下面「完整性目前靠什麼、不靠什麼」。
3. `interactionFactSetDigest` / `outcomeEvidenceSetDigest` — 對該清單的 revision id **去重、按 UTF-8 位元組排序、以單一 `\n` 接合**（無結尾換行）後取 SHA-256；空清單即對空字串取雜湊（`sha256:e3b0c442…b855`）。digest 是集合的函數，與陣列順序無關。
4. `objectHash` — 對 `objectUri` 所指 sealed fact revision bundle 的 JCS bytes 取 SHA-256。因為每筆 revision 自帶 `world_published_at` / `platform_received_at`，證據時間是被這個 digest 釘住的。

## 完整性目前靠什麼、不靠什麼（重要）

本 envelope **沒有簽章值欄位**（只有 `signatureKeyId`，那是金鑰參照，不是簽章）。因此現階段的完整性保證只有一層：**`manifestHash` 覆蓋 `objectHash`**。

- 若 `manifestHash` 的計算排除 `objectHash`（v1 草擬階段曾如此，現已修正），mirror／CDN／中間人可以同時替換 sealed bundle 與 `objectHash`（例如把某筆 revision 的 `world_published_at` 提前），此時 bundle 對得上 `objectHash`、`objectHash` 又不進 `manifestHash`，重算 `manifestHash` 依然相符 → 消費者三項驗證全過並吃下被改過的證據時間。這是真實的 fail-open，所以規則改成只排除自身。
- 這一層**只防得住「envelope 與 bundle 被一起改」**，防不住「掌握發布通道者重新產生一整份自我一致的 envelope」。要防後者需要**對 `manifestHash` 的 detached 簽章值**，那屬**尚未支援**（見下節）。
- 消費者**現階段**該怎麼驗：(a) 用 pin 的 exact schema 版本做結構驗證；(b) 依上面慣例重算 `manifestHash`（只排除自身）並比對；(c) 重算兩個 set digest 並比對；(d) 抓 `objectUri` 的 bundle，取 JCS 雜湊比對 `objectHash`；(e) 跑下一節的跨欄位 MUST 清單；(f) 以上任一不符就隔離＋告警，不得寬鬆解析。**同時要知道 (b)(d) 不等於來源鑑別**——在簽章值欄位發布前，envelope 的來源信任仍完全依賴取得通道本身（pin 的發布來源、TLS），這一點必須寫進消費者的風險紀錄。

## 消費者 MUST 檢查的跨欄位不變式

JSON Schema **無法**表達日期大小比較與跨欄位一致性，本 schema 也沒有假裝有。下列每一條都是消費者側 ingest 時的 MUST，任一條不成立就隔離＋告警（fail closed），不得只記 warning 繼續：

1. `rightsValidFrom <= sealedAt`（授權在封存時已生效）。
2. `rightsValidUntil === null || rightsValidFrom < rightsValidUntil`（有效期間非空）。
3. `rightsValidUntil === null || now <= rightsValidUntil`，其中 `now` 取自消費者自己的權威時鐘，且此檢查**每次 bind 都要重跑**——已過期的 rights 不得再 bind（schema 對「已過期」完全無感）。
4. `interactionCutoffAt <= evidenceCutoffAt`（interaction 截止不得晚於證據截止）。
5. `evidenceCutoffAt <= sealedAt`（不得在證據截止之前就封存）。
6. `interactionCutoffAt` 與 `evidenceCutoffAt` 換算為 Asia/Taipei 後，其日期部分 `>= marketDateTaipei`（兩個截止點不得早於所封存的交易日）。
7. `marketDateTaipei` 依 `marketCalendarRevision` 是**真實交易日**；非交易日一律拒收。
8. bundle 內每一筆被引用的 revision 皆滿足 `world_published_at <= evidenceCutoffAt`（historical 可知性；`platform_received_at` 不得提前放行）。
9. `interactionFactRevisionIds` 與 `outcomeEvidenceRevisionIds` 的每一筆 id 都能在 `objectUri` 的 bundle 內解析到；bundle 內未被任一 allowlist 列出的 revision 不得被使用。
10. 重算 `interactionFactSetDigest` / `outcomeEvidenceSetDigest` 與宣告值相符。（其中「空清單 ⇒ 空集 digest」與「非空清單 ⇒ 不得為空集 digest」兩個方向**已由 schema 的 `if`/`then` 機械強制**，其餘仍須重算。）
11. 重算 `manifestHash`（只排除自身、含 `objectHash`）與宣告值相符；抓 bundle 重算 `objectHash` 相符。
12. `permittedPurposes` 每一筆都在消費者自己的 allowlist 上；出現未知值即停（不得把未識別值當寬鬆）。
13. `licenseClass` 在消費者自己的 allowlist 上。
14. `signatureKeyId` 在消費者 pin 的生產者金鑰參照清單上。
15. **`objectUri` 必須是生產者的公開發布位址**。schema 的 pattern 已機械擋掉：非 https、帶 userinfo／query／fragment（憑證與簽名 URL）、少於兩段的主機名、末段非字母的主機名（連帶排除 IPv4 字面與方括號 IPv6 字面）、末段為私有／特殊用途名稱（mDNS `local`、`internal`、`intranet`、`lan`、`corp`、`home`、`test`、`example`、`invalid`、`onion`），以及任何位置出現 `..`（路徑穿越）。**pattern 判不了、因此屬消費者 MUST 的部分**：(a) 該主機實際解析結果不落在私有／loopback／link-local／CGNAT 位址範圍（防 DNS rebinding 與 SSRF）；(b) 抓取時不跟隨跨 origin 的 redirect；(c) punycode／同形字還原後確實是生產者已發布的 origin；(d) 該值命中消費者自己 pin 的生產者 origin allowlist。任一條不成立即隔離＋告警，不得先抓再判。
16. **每個時間欄位都要能解析成真實瞬時**：`sealedAt`、`interactionCutoffAt`、`evidenceCutoffAt`、`rightsValidFrom`、非 null 的 `rightsValidUntil` 與 `marketDateTaipei`，都必須拒絕 `NaN` 與不存在的日曆日／時鐘值（例如 `2026-02-30T25:61:61Z`、`0000-00-00`、非閏年的 2/29）。schema 的 `pattern` **只斷言 RFC 3339 UTC 的字面形狀，不驗日曆有效性**，上述值都能通過 schema，所以這一層只有消費者能守。實作上不可只看 `Date.parse` 非 `NaN`（它會把不存在的日期滾成隔月），必須把解析結果的年／月／日／時／分／秒回推比對原字串。

## 尚未支援（不是漏寫）

- **簽章值欄位**（對 `manifestHash` 的 detached signature，例如 JWS/COSE 或 `signatureValue`）。v1 只有 `signatureKeyId`，因此 v1 **無法**做來源鑑別；補上它是 additive（走 minor），但也會把「消費者必須驗簽」變成硬需求，屬 order 4／order 5 同批工作。在它發布之前，消費者不得對外聲稱本契約提供 authenticity，只能聲稱提供**自洽性**（integrity of the pinned bytes）。
- `modeDomain: "current"` 與其可知性規則（`available_at = max(world_published_at, platform_received_at)`，另需 `<= min(character_world_time, interactionCutoffAt, CognitionInputSealed.occurred_at)`）。加入它會改 enum 與改語意，必須升 major。
- `TW` 以外的 jurisdiction，同樣必須升 major。
- fact revision **記錄本身**的 schema（`sf_…` 加上 `world_published_at` / `platform_received_at` / `observed_at` / `source_revision` / `rights_scope` / 選用 `supersedes_fact_id`）尚未由生產者定義，屬 emit 管線同批工作。

## 現階段不得發布任何 manifest（缺口已從三塊縮到兩塊）

原本列的三塊缺口，第一塊已補：

- ~~`ingest_log` 尚無 `world_published_at` / `platform_received_at`~~ — **已補（order 3）**。`lib/market-db.ts` 現有雙時戳欄位、idempotent migration 與 `getIngestDayRecord()` / `getPublishableIngestDates()` 讀取 API；`lib/market-ingest-policy.ts` 的 `evaluateIngestPublishability()` 給出 fail-closed 判定與具名 `blockedReason`。
- **仍缺**：本 repo 沒有 fact revision 身分之外的**發布身分產生者** —— 簽章金鑰、rights manifest、finality policy、clock authority 都還沒有真正簽發的值。emit 管線（下一節）**要求呼叫端提供**這些值，並且會拒絕任何含 `unissued` / `placeholder` / `todo` / `example` 等佔位字樣的值，所以缺這塊等於封存不成立，而不是用假身分湊一份出來。
- ~~帶 semver 的唯讀契約 artifact、CHANGELOG 與 conformance fixtures 尚未發布~~ — **已補（order 5）**。`CHANGELOG.md`（版本規則沿用 ADR-0001「後果」段）與 `fixtures/v0.1.0/`（五份唯讀 manifest ＋ bundle）已發布，消費者有版本可 pin。**但那批 fixture 的輸入是合成的**（見下段與 `fixtures/v0.1.0/README.md`），釘得住形狀與雜湊算術，釘不住市場內容。

換句話說：管線存在了，但**在上面兩塊補齊前，任何真實發布仍然不成立**。

## 「真實交易日資料通過 schema 驗證」目前**仍未達成**

研究筆記 `PANSHI-RESEARCH-x-GAME-CONNECTION-2026-07-23.md:230` 的第三條驗收條件（取某一真實交易日的 candidates 驗證 schema 可解析）**到 order 4 完成後依然未達成**，不得記為通過。實測理由（2026-09-03 覆核）：

1. 本機 `data/panshi-market.db` 仍是空庫（`companies` / `daily_prices` / `ingest_log` row count 皆為 0），`getLatestMarketTradeDate()`（`studio/facts.ts:267`）回 `null`，跑不出任何真實交易日的 candidate pool；上游行情主機在本環境也不通，本工作包不得對外抓行情。
2. 因此 order 4 的驗證**全部走 fixture**：`studio/__tests__/fact-manifest.test.ts` 用一份手寫的 `DailyFiveSelection`、合成 evidence 與**注入的** ingest ledger（`ingestDayLookup`），不碰真實市場庫。
3. 實測 fail-closed 佐證：拿同一份 fixture 走 `npm run studio:emit-facts -- <request>.json`（**不注入** ledger，改讀真實 `data/panshi-market.db`）時，管線以
   `fact-manifest seal refused [ledger-day-missing] at $.ingestLog.TWSE.2026-07-24` 退出（exit 1），沒有產出任何 manifest —— 這正是設計要的行為，也再次證明真實交易日 end-to-end 尚未跑通。

**達成前置**（三者到位才算通過，缺一不可）：有真實資料且 `ingest_log` 已回填雙時戳的市場庫 ＋ 真正簽發的發布身分（簽章金鑰 / rights manifest / finality policy / clock authority / licence class / 公開 bundle 發布位址）＋ 該日 `evaluateIngestPublishability()` 判定 publishable。三者到位後才能產出真 envelope 並補上 conformance fixture（order 5）。

`contracts/fact-manifest/examples/` 現有的檔案是**說明性範例，不是 conformance fixture**，不得引用為本條件的證據（逐欄位 provenance 見 `examples/README.md`）。order 4 的 fixture **測試**產出的 manifest 同樣**不是** conformance fixture，也沒有寫進 repo（測試一律封存到暫存目錄）。

`fixtures/v0.1.0/`（order 5）是另一回事：那些檔案**確實寫進 repo**、確實由 `emitFactManifest()` 產出、bytes 未經手改，因此可以當 conformance fixture 用來釘住**形狀、正規化與雜湊算術**。但它們的輸入（`DailyFiveSelection`、ingest ledger、發布身分）**同樣是合成的**，ledger 以 `ingestDayLookup` 注入、市場庫未被讀取，所以**一樣不得**引用為本條件的證據。bundle 內的 `provenanceClass: "real_fact"` 是契約常數，不是對那些檔案的來源聲明。

## 生產者 emit 管線（order 4，`studio/fact-manifest.ts`）

一個**獨立的 artifact 層**：不 import `studio/artifact-integrity.ts`（那是綁影片 bytes 的完整性雜湊）、不 import `studio/store.ts`、不把 `manifest_json` 當跨產品 API。只沿用「JCS + SHA-256、雜湊只排除自身」這個**慣例**，實作各自獨立，兩層可各自演進。有一條測試直接讀本模組原始碼、剝掉註解後斷言這三件事。

**產出檔案**（`contracts/daily-facts/{marketDateTaipei}/`，權限 `0444`，`flag: "wx"` 絕不覆寫）：

| 檔案 | 內容 |
| --- | --- |
| `bundle.v1.json` | sealed fact revision bundle；檔案 bytes **就是** JCS 正規形式，所以 `sha256(檔案)` 等於 envelope 的 `objectHash` |
| `manifest.v1.json` | `FactManifestEnvelope`，同樣以 JCS bytes 落檔 |
| `bundle.v1.r{n}.json` / `manifest.v1.r{n}.json` | 第 n 版修正（n ≥ 2） |

**修正走 revision + supersedes，不覆寫**：`revision ≥ 2` 必須指名 `supersedesManifestId`（否則 `correction-requires-supersedes` 拒絕），bundle 記 `supersedesManifestId`，每筆 fact revision 記 `supersedesFactId`（指向同 id 的 `_r{n-1}` 形式）。同名檔案已存在時一律 `manifest-would-be-overwritten` 拒絕。

**bundle 形狀**（生產者自有，非 envelope 的一部分）：`bundleVersion` / `marketDateTaipei` / `manifestRevision` / `supersedesManifestId` / `attestations` / `revisions[]`。每筆 revision 帶 `factRevisionId`、`factClass`、`role`、`provenanceClass: "real_fact"`、`worldPublishedAt`、`platformReceivedAt`、`observedAt`、`sourceRevision`、`rightsScope`、`supersedesFactId`、`payload`。

**四種 fact class 與兩組 allowlist**（payload 鍵一律白名單，白名單外的鍵**具名拒絕**）：

| factClass | allowlist | payload 鍵 |
| --- | --- | --- |
| `session_settlement` | interaction | `symbol` / `market` / `marketDateTaipei` / `priceBasis` / `closePrice` / `sessionStatus` |
| `editorial_category_tag` | interaction | `symbol` / `editorialCategory`（**只有 tag**） |
| `company_static_longitude` | interaction | `symbol` / `natalEpochDate` / `longitudesDegrees`（只收七顆古典行星，值須為 `[0, 360)` 的有限數） |
| `evidence_coverage` | outcome | `symbol` / `priceBasis` / `coverageFrom` / `coverageTo` / `sessions` / `requestedMonths` / `receivedMonths` / `studyHorizonSessions` / `studySampleSize` |

`releaseOutcomeEvidence: false` 會封存一份**只有 interaction 的**發布：`outcomeEvidenceRevisionIds` 為空陣列、digest 為空集 digest，消費者就不跑 outcome pipeline。

**五道硬性守門（程式強制，各有負向測試）**：

1. **無方向／目標價／機率／排序**：payload 鍵走白名單，另加一層鍵／值黑名單掃描（`direction`、`targetPrice`、`winRate`、`categoryScore`、`salience`、`return`… 以及「目標價／勝率／看好／翻多」等文案黑名單），並釘死 `attestations.securityDirectionWeight === 0`。`dailyChangePercent`、`volumeRatio20SessionMedian`、`salience.value` 這些**排序量**在結構上就到不了 payload。
2. **命盤只收公司靜態經度（REAL_FACT）**：只有七顆古典行星的靜態黃經可跨界；aspect／orb／tone／**motif** 一律拒絕 —— motif 判定與其版本化永遠留在遊戲端。
3. **五分類只當 tag**：tag payload 只有 `symbol` 與 `editorialCategory` 兩個字串鍵，`categoryScore` 與任何顯著度數值都被具名拒絕。
4. **evidence 未達門檻一律 fail closed**：D+20 樣本 < 5、study 缺失／非 `descriptive-only`／horizon 非 20、coverage 基準錯誤或有缺月、ingest ledger 該日不存在或 `publishable === false`（含 `world_published_at` 為 NULL）—— 任一條成立就拒絕封存。**零幕合法**：寧可不封存，不湊數。
5. **獨立 artifact 層 ＋ 修正不覆寫**：見上。

**歷史可知性**：每筆 revision 都必須 `worldPublishedAt <= evidenceCutoffAt`；`platformReceivedAt` 再早或再晚都不會讓一筆事實提前或延後放行。

**封存前先自我驗證**：envelope 會先過一份零依賴的 2020-12 子集驗證器（`validateEnvelopeAgainstSchema()`，讀的就是本目錄的 `schema.json`，`format` 當 annotation 不當 assertion，遇到未實作的關鍵字**大聲丟例外**而不是靜默略過），再重算 `manifestHash`（只排除自身、含 `objectHash`）、兩個 set digest 與 `objectHash`，任一不符即拒絕。此外，消費者 MUST 清單裡生產者側算得出來的那幾條（rights 視窗、`interactionCutoffAt <= evidenceCutoffAt <= sealedAt`、兩個 cutoff 的 Asia/Taipei 日期不早於 `marketDateTaipei`、時間欄位須解析成真實瞬時）也都在封存前檢查 —— 生產者不該產出一份消費者必須隔離的封包。

## 驗證

`schema.json` 是純資料檔，沒有 runtime 依賴。此 repo 的 `package.json` devDependencies **沒有宣告** `ajv` 或 `ajv-formats`，本工作包也不新增依賴——因此契約的 CI 驗證**不得以任何 ajv 存在為前提**。

> **更正一項先前的錯誤記載。** 本節原本寫「磁碟上僅有 eslint 遞移帶進來的 ajv 6.15.0，只支援 draft-07，無法評估本 2020-12 schema」。這句**不成立**：`node_modules/ajv` 的確是 6.15.0，但 `node_modules/schema-utils/node_modules/ajv` 與 `node_modules/ajv-formats/node_modules/ajv` 都是 **8.20.0**（remotion → webpack → schema-utils 帶入），其 `dist/2020.js` 支援 draft 2020-12。2026-07-25 實測：用它編譯本 `schema.json` 成功，並判定 `examples/` 的說明性 envelope 為 valid；獨立審查者整場就是拿這份 8.20.0 當 oracle。修正這句的意義在於：本契約「沒有第二個驗證器可比對」的說法是假的，所以下面加了交叉驗證。但那仍是**未宣告的遞移依賴**（升 remotion／換 bundler／重裝都可能讓它消失或降版），因此它只能是 bonus，永遠不是前提。

因此 CI 覆蓋由 `tests/fact-manifest-contract.test.ts`（會被既有 `tests/*.test.ts` glob 吃到，即 `npm run test:logic`）以**零依賴**方式提供：內含一個只涵蓋本 schema 實際用到之關鍵字的 2020-12 子集驗證器，並**刻意把 `format` 當 annotation 而非 assertion**，模擬規範預設驗證器的行為——所有字串約束都必須在不開 format assertion 的情況下成立。測試涵蓋：時間欄位 pattern／minLength 存在性與 pattern 字面值防漂移、`""` / `"yesterday-ish"` / `"not-a-date"` / 帶時區偏移值被拒、`rightsValidUntil` 的 null 分支、`manifestHash` 重算（只排除自身）與「bundle＋objectHash 一起被換」的偵測、空／非空 outcome 集的 `if`/`then` 兩個方向、跨欄位 MUST 清單存在性、`objectUri` pattern 對四類惡例（IPv4 字面／私有 TLD／單標籤主機／`..` 穿越）的拒收，以及契約表面無私有主機／本機路徑／秘密。

該測試檔另有四道**針對測試本身**的守衛，因為早期版本的守衛都是手寫清單、可被新欄位或新關鍵字繞過：

- **時間欄位守衛從 schema 推導，不是硬編清單**：走訪整個 schema（含 `$defs` 與 `anyOf`／`allOf` 等分支）收集所有宣告 `format: date-time` 或 `format: date` 的節點，逐一斷言它們都有 `pattern` 與 `minLength` 且 pattern 等於本契約的字面值。附帶一個 meta 測試：把一個沒有 `pattern` 的新時間欄位注入 schema 副本，守衛必須指名該欄位並失敗——所以「從別的新欄位重新引入 fail-open」會被擋住。
- **「哪些欄位是時間欄位」本身也從 schema 推導**：日曆有效性檢查（第 16 條那層）與範例逐欄位檢查讀的欄位清單，不再是測試檔內的手維護陣列，而是走訪每個 top-level property 的子樹（跟隨本地 `$ref`，所以躲在 `$defs` 後面的約束也算）依 `format` 分類得出。並且斷言「schema 推導出的時間欄位集合」與**本檔第 16 條列舉的欄位**完全相等：新增一個時間欄位（即使 `pattern` + `minLength` 都寫對，因此通過上一道守衛）若沒同步第 16 條就會失敗，反之既有欄位的 `format` 被拿掉、導致推導集合悄悄縮小，也會失敗。範例檢查另外要求每個推導出的時間欄位在範例裡真的出現，避免欄位缺席時被 `String(undefined)` 蒙過去。
- **關鍵字覆蓋**：把手刻驗證器實際實作的關鍵字列成白名單，走訪 schema 收集真正用到的每個關鍵字，斷言「用到 ⊆ 已實作」。任何未實作的關鍵字（例如 `propertyNames`、`patternProperties`、`dependentRequired`）出現就指名失敗，而不是被靜默略過造成假綠燈——真正的 2020-12 驗證器會據那些關鍵字做出不同判定。要新增關鍵字，必須先在驗證器實作它，或改用真驗證器。
- **關鍵字「值形狀」覆蓋**：只檢查關鍵字「有沒有被實作」不夠。把 `properties.permittedPurposes.items` 改寫成 draft-07 的 tuple 形式 `[{…}]` 時，`typeof [] === "object"` 也成立，於是每個元素被拿去對「陣列本身」（一個不含任何斷言的 subschema）驗證＝真空通過：整套測試仍全綠，連違反 `^[a-z][a-z0-9_]{2,63}$` 的 `permittedPurposes: ["BADPURPOSE!!"]` 都被接受，而真 ajv 2020 對同一份 schema 是**直接拒絕編譯**（`items must be object,boolean`）。現在每個「已實作」關鍵字的值形狀都被斷言：`items`／`not`／`if`／`then`／`else` 必須是單一 subschema 物件（tuple 形式與布林 subschema 都不支援）、`type` 必須是已知型別名、`minLength` 等必須是非負整數、`pattern` 必須能編成 unicode regex、`allOf`／`anyOf`／`oneOf` 必須是非空 subschema 陣列、`properties`／`$defs` 的每個值必須是物件、`$ref` 只支援本地 `#/…`、`additionalProperties` 只允許 `false`。不支援的形狀一律**指名路徑大聲失敗**：靜態檢查報 `#/properties/permittedPurposes/items: unsupported value shape …`，而 `validate()` 直接丟例外，不再靜默略過——所以任何測試都不可能在「驗證器看不懂的 schema」上報綠。

此外有一道**機會性 oracle 交叉驗證**（非必要條件）：若磁碟上能解析到 ajv 8+ 的 `dist/2020.js`（目前是 remotion 遞移帶入的 8.20.0），就用它對 18 組合法／惡例 envelope 與手刻驗證器逐一比對判定（並各自比對一份寫死的預期值，避免兩邊一起錯），同時確認它拒絕編譯上述 tuple 形式 `items`。三種結果分開處理：解析不到＝`t.skip`（未宣告的遞移依賴消失時，測試必須 skip，**不得**變紅）；解析得到且編得過＝跑完整比對；解析得到但**編不過本 schema**＝大聲失敗（那是關於契約本身的發現，不能被當成「沒有 oracle」而混過去）。要把它變成硬性條件，得先在 `package.json` 明確宣告 ajv 依賴，那屬另一個工作包的決定。

## 發布的 conformance fixtures（order 5）

`fixtures/v0.1.0/` 是第一個可 pin 的發布：四個合成市場日、五份唯讀 manifest ＋ sealed bundle，涵蓋完整發布、interaction-only（空 outcome allowlist ＋ 空集 digest）、跨市場日的 revision 1 與其 revision 2 更正（supersedes、不覆寫），以及無象徵事實 ＋ 開放式授權（`rightsValidUntil: null`）四種分支。逐份說明與 provenance 見 `fixtures/v0.1.0/README.md`；版本規則與變更紀錄見 `CHANGELOG.md`。

檔案 bytes 就是 JCS 正規形式（`sha256(bundle.v1*.json)` 直接等於同層 manifest 的 `objectHash`），權限 `0444`、以 `flag: "wx"` 寫入，已發布的 fixture 永不覆寫；要改動就是發新版本目錄 ＋ 一條 CHANGELOG。產生器是 `scripts/emit-fact-manifest-fixtures.ts`（`npm run fixtures:fact-manifest`），對已存在的發布再跑一次會以 `manifest-would-be-overwritten` 退出。

`tests/fact-manifest-contract.test.ts` 逐份重跑本檔的驗證器與雜湊算術（含 bytes 與 JCS 正規形式的逐位元組比對、兩組 allowlist 的雙向解析、上面的跨欄位 MUST 清單、排序量未跨界的全文掃描，以及「合成 provenance 有被寫出來」這件事本身）。

消費者側的 pinned 唯讀副本與獨立驗證腳本在遊戲 repo 的 `contracts/fact-manifest-consumer/`；那份副本**不共用本 repo 任何程式碼**，是各自實作、對同一份 bytes 得到相同判定，這才是 conformance 的意義。
