# ADR-0001：fact manifest 契約由生產者擁有，並收斂為單一權威 schema

_2026-07-25｜Accepted｜適用範圍：本 repo（盤勢研究產品）作為市場事實生產者，與任何下游消費產品之間的跨產品契約_

## 背景

《盤勢‧眾生》遊戲側的 `docs/repository-boundary.md`（該 repo 的 ADR-0001，Accepted 2026-07-20，以下稱「邊界 ADR」）已把兩個產品定義成 生產者（本 repo）↔ 消費者（遊戲）的 `FactManifestEnvelope` 契約，並在 `:60` 明文寫「上游擁有 schema 原始碼與 conformance fixtures」。

實際狀況與該明文相反，且規格分岔成多份：

1. 所有既存 `schema.json` 都物理上長在消費者側：`panshi-living-market/contracts/sealed-facts/v1/`（commit `217d1f4`，單筆 atomic fact 形狀，其 README 自承是尚未實作的未來邊界），以及較新、尚未 commit 的 `panshi-living-market/contracts/world-fact-manifest/v1/`（`WorldFactManifestV1` + fact-revision + 合成 fixture + 稽核腳本）。本 repo 直到本次裁決前連 `contracts/` 目錄都沒有，等於生產者從未認領自己該擁有的契約。
2. 欄位規格互不一致：邊界 ADR 的 `FactManifestEnvelope`（20 欄位、單一 `evidenceRevisionIds[]` + `evidenceTimesDigest`）與遊戲 `docs/v5/system-design.md:284-313` 的 `WorldFactManifestV1`（雙 allowlist、另有 `signatureKeyId` 與 `permittedPurposes`、`modeDomain` 鎖 `current`）。
3. 消費者側的 `world-fact-manifest/v1` 只涵蓋 `current` 模式，並在自己的 README 明白寫 historical 屬另一條 contractVersion／modeDomain；也就是說，本次要建立的 historical 契約在任何地方都還沒有權威來源。

不先裁決，下一步只剩兩條路：由消費者繼續自畫契約，或寫一個能同時吃多種形狀的寬鬆 parser。後者直接違反邊界 ADR「契約不相容→隔離告警停 tick，不以寬鬆 parser 繼續」。

## 決策

**(a) schema owner = 本 repo（producer）。** 契約的 schema 原始碼、範例與 conformance fixtures 的唯一權威來源是本 repo 的 `contracts/fact-manifest/`。本次新增 `contracts/fact-manifest/schema.json`（JSON Schema draft 2020-12）作為第一版。消費者只 pin 已發布的 exact 版本、建立唯讀 mirror，不再自行定義契約形狀；消費者側的 `world-fact-manifest/v1` 一併降級為**未經生產者批准的消費者草稿**，不是契約來源。

**(b) 消費者側 `panshi-living-market/contracts/sealed-facts/v1/`（commit `217d1f4`）標記為 superseded / legacy。** 它不再是任何跨產品邊界的規格來源，也不得再演進；既有檔案可留作歷史紀錄。其仍然有價值的原始語意被本 schema 吸收並繼續沿用：`fact_id` 命名空間（`sf_…`，本 schema 的 fact revision id 直接沿用，不另造第二套 id）、RFC 8785 JCS 正規化、`sha256:<hex>` 雜湊字串格式、雜湊排除自身的規則，以及 `supersedes` 只增不覆寫的更正模型。

**(c) 已知多份規格不一致，本裁決收斂為 V5 雙 allowlist 形狀。** 採 `interactionFactRevisionIds[]` + `interactionFactSetDigest` 與 `outcomeEvidenceRevisionIds[]` + `outcomeEvidenceSetDigest`，因為它能表達 interaction 與 outcome 兩種可知性的分離：只有 interaction allowlist 能進 exposure / attention / appraisal / action，outcome allowlist 只供 paper outcome、更正與盤後 editorial 使用；即使同一筆 revision 同時合格，兩條 pipeline 也各自引用自己的明確 ref，不是一份清單加過濾器。欄位語意一律以邊界 ADR 為準，名稱與具體慣例採 V5：

| 邊界 ADR 欄位 | 本 schema v1 | 處理方式 |
| --- | --- | --- |
| `marketCalendarVersion` | `marketCalendarRevision` | 更名，語意不變 |
| `contentSessionId` | `marketSessionId`（另加 `marketDateTaipei`） | 更名並補上台北交易日 |
| `evidenceRevisionIds[]` | `interactionFactRevisionIds[]` + `outcomeEvidenceRevisionIds[]` | 拆成兩組 immutable allowlist |
| `evidenceTimesDigest` | `objectHash` ＋ `manifestHash` 覆蓋 `objectHash` | 兩個 set digest 只釘 id；證據時間改由 `objectHash` 釘住（對 sealed bundle 的 JCS bytes 取雜湊，每筆 revision 自帶 `world_published_at` / `platform_received_at`）。**這不是等價替換，必須配合下面 (e) 的計算規則才成立**：只有在 `manifestHash` 的計算把 `objectHash` 納入時，「時間被釘住」才防得住替換攻擊 |
| （無） | `signatureKeyId`、`permittedPurposes[]` | 採 V5 新增，皆為必填 |

為避免契約再度分岔，本 schema 直接沿用消費者草稿已經寫死的具體慣例：id 命名空間（`sf_`、`rights_`、`mkts_`）、`permittedPurposes` 字元集、set digest 定義（去重、按 UTF-8 位元組排序、以單一換行接合後取 SHA-256）。**`manifestHash` 的計算範圍是刻意偏離消費者草稿之處，見下面 (e)。** 其餘刻意偏離之處三點，且都是生產者側更嚴、消費者不受害：`manifestId` 用 `fm_` 前綴以免與 current 模式的 `wfm_` 混淆；`interactionFactRevisionIds` 至少一筆（沒有任何可知事實就不封存）；`objectUri` 限公開且不帶憑證的 HTTPS 位址，並明定它是**生產者發布位置**，消費者的 mirror 位置屬消費者內部狀態，不得覆寫此欄。

`objectUri` 這條的「限公開」要精確說清楚**哪一半是 pattern 擋的、哪一半是消費者 MUST**，否則就是宣稱無人強制：pattern 機械擋掉非 https、帶 userinfo／query／fragment、少於兩段的主機、末段非字母的主機（連帶排除 IPv4 字面與方括號 IPv6 字面）、末段為私有／特殊用途名稱（mDNS `local`、`internal`、`intranet`、`lan`、`corp`、`home`、`test`、`example`、`invalid`、`onion`），以及任何位置的 `..`（路徑穿越）。pattern 判不了的——主機實際解析是否落在私有／loopback／link-local／CGNAT 範圍、是否跟隨跨 origin redirect、punycode／同形字還原後是否為已發布 origin、是否命中消費者 pin 的 origin allowlist——一律列為消費者 MUST（`contracts/fact-manifest/README.md` 第 15 條），不得寫成契約層已強制。

三種時間仍嚴格分離：`interactionCutoffAt` 只裁決消費端 command，`finalityPolicyRevision` 只裁決結算與揭曉，rights validity 只作 build／bind gate，不得互相代替，也不得充當世界時間。

**(d) 第一版只支援 `modeDomain = "historical"`。** 可知性只看 `world_published_at <= evidenceCutoffAt`，`platform_received_at` 不得提前放行任何事實。`modeDomain` 在 schema 中是 `const "historical"`，因此聲稱 `current` 的封包會被直接拒絕而不是被寬鬆解析。current 模式（`available_at = max(world_published_at, platform_received_at)`、另需 `<= min(character_world_time, interactionCutoffAt, CognitionInputSealed.occurred_at)`）尚未由生產者批准，加上它屬於改 enum 與改語意，必須升 major。消費者草稿裡的 current 形狀在生產者實際具備當期封存能力前不生效。

**(e) `manifestHash` 只排除自身，`objectHash` 必須納入被雜湊的 bytes。** 消費者草稿的規則是「排除 `manifestHash` 與 `objectHash` 兩欄」，本裁決**不採用**，因為那是真實的 fail-open：本 envelope 只有 `signatureKeyId`（金鑰參照）而**沒有任何簽章值欄位**，所以完整性完全落在 `manifestHash` 上。若 `objectHash` 不在被雜湊的 bytes 內，mirror／CDN／中間人可以同時替換 sealed bundle 與 `objectHash`（例如把某筆 revision 的 `world_published_at` 提前），此時 bundle 對得上 `objectHash`、`objectHash` 又不進 `manifestHash`，重算 `manifestHash` 仍相符 → 消費者三項驗證全過並吃下被改過的證據時間。改成只排除自身後，此替換必然破壞 `manifestHash`。

同時明確記錄本裁決**不聲稱**的事：`manifestHash` 覆蓋 `objectHash` 只提供**自洽性**（pinned bytes 的 integrity），**不提供來源鑑別**（authenticity）——掌握發布通道者仍可重新產生一整份自我一致的 envelope。要防這一層需要對 `manifestHash` 的 detached 簽章值欄位，該欄位屬**尚未支援**（additive，走 minor，與 order 4／order 5 同批）。在它發布前，envelope 的來源信任依賴取得通道本身（pin 的發布來源、TLS），消費者不得對外聲稱本契約提供 authenticity。

**(f) 跨欄位不變式：契約層機械強制的只有一項，其餘列為已知限制。** JSON Schema 無法表達日期大小比較與跨欄位一致性，本裁決不假裝已強制：

- **已機械強制**：`outcomeEvidenceRevisionIds` 為空陣列時，`outcomeEvidenceSetDigest` 被 `if`/`then` 釘死為空集 SHA-256（`sha256:e3b0c442…b855`）；非空時則禁止該值。`interactionFactSetDigest` 同理禁止空集 digest（該清單 `minItems: 1`）。另有 `objectUri` 的 pattern 擋掉上面 (c) 段列出的那一半（scheme、憑證／query、主機段數與末段字元類、私有／特殊用途末段、`..` 穿越）。
- **已知限制（契約層無法機械強制，必須由消費者 ingest 時檢查，任一條不成立即隔離告警）**：`rightsValidFrom <= sealedAt`；`rightsValidUntil` 是否已過期（wall-clock 比較，每次 bind 重跑）；`interactionCutoffAt <= evidenceCutoffAt`；`evidenceCutoffAt <= sealedAt`；兩個截止點換算 Asia/Taipei 後日期 `>= marketDateTaipei`；`marketDateTaipei` 依 `marketCalendarRevision` 確為交易日；bundle 內每筆被引用 revision 的 `world_published_at <= evidenceCutoffAt`；兩個 set digest 與 `manifestHash` / `objectHash` 的完整重算；`permittedPurposes` / `licenseClass` / `signatureKeyId` 對消費者 allowlist 的比對。逐條比較式見 `contracts/fact-manifest/README.md` 的「消費者 MUST 檢查的跨欄位不變式」。
- 時間欄位在 schema 中一律以 `pattern` ＋ `minLength` 斷言 RFC 3339 UTC 的**字面形狀**，**不依賴 `format`**：JSON Schema 2020-12 的 `format` 預設是 annotation 而非 assertion，只寫 `format` 會讓規範預設驗證器接受 `""`、`"yesterday-ish"`、`"not-a-date"`，使「非空封存時間」與 historical 可知性在契約層形同虛設。
- **但「形狀」不等於 RFC 3339 有效**，本裁決不誇大這一點：`pattern` 是純語法比對，擋不掉不存在的日曆日與越界時鐘值——`2026-02-30T25:61:61Z` 與 `marketDateTaipei = 0000-00-00` 都能通過完整 schema 驗證。**日曆有效性因此屬已知限制、列為消費者 MUST**（`contracts/fact-manifest/README.md` 第 16 條：每個時間欄位都要能解析成真實瞬時，拒 `NaN` 與不存在的日曆日；且不可只看 `Date.parse` 非 `NaN`，因為它會把不存在的日期滾成隔月）。契約層只保證「形狀對」，不保證「時間真」。
- 上述兩條的分界由測試釘住：`tests/fact-manifest-contract.test.ts` 一邊斷言 pattern 接受形狀合法但日曆不可能的值（誠實記錄邊界），一邊斷言 README 第 16 條存在、且範例 envelope 自己的每個時間值都能通過真實瞬時檢查。時間欄位守衛本身也改成**從 schema 推導**（收集所有 `format: date-time` / `format: date` 節點）而非硬編欄位清單，避免日後新增的時間欄位繞過守衛。

## 後果

- 版本規則沿用邊界 ADR：additive 欄位走 minor，不改語意的修正走 patch，刪欄／改 enum／改時間或金額語意升 major；生產者至少保留當期與前一個 major 的讀取窗口。
- `additionalProperties: false`：未知欄位一律拒絕。pinned 消費者遇到未知欄位就是遇到未支援版本，該隔離告警，不是忽略欄位繼續跑。
- 本 schema 不含也不得含角色狀態、敘事、象徵、勝率、預測、目標價或任何買賣指令；欄位不得出現私有主機、伺服器路徑或秘密。
- 本次不寫任何 emit code。「fact manifest」（本契約）與 `docs/STUDIO.md` 每日影片的「content manifest」是兩件不同的東西，不得混用。
- 生產者尚未具備封存能力，因此**現階段不得發布任何 manifest（fail closed）**，已知缺口：
  - `ingest_log`（`lib/market-db.ts:58-65`）只有 `market` / `date` / `status` / `row_count` / `ingested_at`，沒有 `world_published_at` 與 `platform_received_at`，因此 historical 可知性目前無法被證明（order 3 的前置工作）。
  - 本 repo 目前沒有 fact revision 身分（`sf_…`）、沒有簽章金鑰、rights manifest、finality policy 與 clock authority 的產生者，`DailyFiveSelection`（`studio/selection.ts:369-383`）也不帶這些欄位。emit 管線與這些來源屬 order 4。
  - 生產者側尚未擁有 fact revision **記錄**的 schema（`world_published_at` / `platform_received_at` / `observed_at` / `source_revision` / `rights_scope` / 選用 `supersedes_fact_id`）；`objectHash` 所綁定的 bundle 形狀因此還缺權威定義，應與 emit 管線同批補上。
  - 帶 semver 的唯讀契約 artifact、範例與 conformance fixtures 尚未發布（order 5），在那之前消費者沒有版本可 pin。
- **研究筆記第三條驗收條件（`PANSHI-RESEARCH-x-GAME-CONNECTION-2026-07-23.md:230`「該真實交易日資料通過 schema 驗證」）目前未達成**，不得記為通過。實測：本機 `data/panshi-market.db` 為空庫（`companies` / `daily_prices` / `ingest_log` row count 皆 0，2026-07-25），`getLatestMarketTradeDate()`（`studio/facts.ts:267`）回 `null`，因此產不出真實 `DailyFiveSelection`；且 `DailyFiveSelection`（`studio/selection.ts:369-383`）與本 envelope 的 25 個必填欄位不同構，fact revision 身分／簽章金鑰／rights manifest 在生產端都還沒有來源。達成前置＝**order 3（雙時戳）＋ 有真實交易日資料的市場庫 ＋ order 4（emit 管線）**。
- `contracts/fact-manifest/examples/` 下的檔案是**說明性範例，不是 conformance fixture**（檔名帶 `not-a-conformance-fixture`），逐欄位 provenance 見該目錄 README：真實市場資料衍生的欄位為 0 / 25，其餘為 `const` 常數、依文件演算法算出的 digest，或明示的 placeholder。手填值一律不得被引用為上一條驗收條件的證據。
- 契約在 CI 有覆蓋：`tests/fact-manifest-contract.test.ts` 落在既有 `tests/*.test.ts` glob（`npm run test:logic`）內。它不新增依賴（`package.json` devDependencies 沒有 `ajv` / `ajv-formats`），以零依賴的 2020-12 子集驗證器執行，並刻意把 `format` 當 annotation 以模擬規範預設行為。因為「子集」本身是風險（未實作的關鍵字若被靜默略過，測試會給出假綠燈——真驗證器可能據該關鍵字拒收同一份範例），該檔另含一道**關鍵字覆蓋**斷言：schema 實際用到的關鍵字必須是驗證器已實作關鍵字的子集，出現未實作關鍵字就指名失敗。要在 schema 引入新關鍵字，必須先在驗證器實作它，或改用真驗證器。

## 不做

- 不使用 Git submodule、相對路徑 import、共享資料庫 schema，或同步複製對方的 application source。
- 不在本 repo 讀寫消費者的角色、記憶、關係或私有狀態；消費者也不得回寫本 repo 或修改 fact mirror。
- 不為了讓舊 `sealed-facts/v1`、消費者側 current 草稿或未來的 current 模式相容而放寬任何驗證；不相容就隔離。
