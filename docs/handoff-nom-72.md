# 公司算盤第一版（NOM-72）

公司算盤支援臺股、美股及公司合盤候選頁。CI 與映像發布見另一個 PR（#14）。

## 啟動

使用 Node.js 24 以上。分支：`claude/nom-72-company-chart-v1`（尚未合併進 `main`）。

```bash
npm ci
npm run dev -- --hostname 127.0.0.1      # http://127.0.0.1:3000
```

行情快取預設為 `data/panshi-market.db`，可用 `MARKET_DB_PATH` 指定其他位置。臺股查詢先讀快取，最多嘗試補抓最近 7 個日曆日，整段補抓有時間上限。較早的歷史資料由 `npm run backfill:market` 回填。

| 頁面或 API | 用途 |
| --- | --- |
| `/?symbol=2330`、`/?symbol=AAPL` | 臺股與美股公司算盤 |
| `/synastry?a=2330&b=NVDA` | 公司合盤候選頁，設為 noindex，主頁暫無入口 |
| `GET /api/company?symbol=…` | 單一公司的命盤、行運與行情 |
| `GET /api/synastry?a=…&aAnchor=listing\|established&b=…&bAnchor=…` | 兩張公司命盤的對照資料 |

## 驗證

```bash
npx tsc --noEmit
npm run lint
npm run test:chart
npm run test:studio
npm test
```

`test:chart` 共 60 項，涵蓋臺股天文黃金樣本、臺股 API 契約、美股名冊、市場時鐘、命盤、行情匯入和合盤。`test:studio` 共 53 項。`npm test` 包含 webpack 正式建置、standalone 產物檢查、2 項本機渲染測試、5 項問盤邏輯測試及 60 項公司算盤測試。

## 臺股

- 上市（TWSE）和上櫃（TPEx）沿用固定 UTC+8。五家公司的本命盤、歷史相位、未來行運和組態都有黃金樣本。
- 上櫃公司的交易盤標籤為「首日上櫃交易」。畫面把日期當作日曆日顯示。只有一筆收盤價時，臺股沿用原本行為（漲跌回傳 `0`）；美股回傳 `null`，畫面顯示「只有一筆行情，無法計算漲跌」。
- `GET /api/company` 新增下列 16 個欄位。契約測試以同一個快取比對上市、上櫃的完整成功回應，略過 `sources.fetchedAt` 的值並另驗上櫃標籤。

| 位置 | 新增欄位 |
| --- | --- |
| `company` | `region`、`issuerId` |
| `market` | `region`、`currencyPrefix`、`sessionOpen`、`priceStatus`、`priceStatusReason`、`basisKey` |
| `anchors.established` | `available`、`timeZone`、`source` |
| `anchors.listing` | `available`、`timeZone`、`source` |
| `sources` | `companyLabel`、`priceLabel` |

公司與合盤 API 遇到非預期錯誤時回傳 HTTP 502 和固定訊息「資料暫時無法取得，請稍後再試。」。錯誤細節記在伺服器日誌。

## 美股

- **名冊**取自 Wikidata（CC0），以 2026-12-04 的 Nasdaq Trader symbol directory 核對。收錄 1,787 筆 NYSE／NASDAQ 公司代號，對應 1,777 個 Wikidata 發行人。同一實體若在來源資料中出現在兩個交易所，會排除其所有代號。目錄核對排除 1,068 筆不在現行清單、139 筆交易所不符、11 筆 ETF 或測試代號、281 筆發行人名稱不符。名稱核對使用開頭字詞或縮寫。重建指令為 `npm run build:us-registry`，流程已移除 SEC 比對及聯絡 email 環境變數。
- **創立盤**以美東當日中午估算。1,787 筆代號中，242 筆可起盤、27 筆日期矛盾、0 筆日期無效、1,337 筆精度不足、181 筆缺資料。不同日值彼此矛盾，日值與不相容的年月也算矛盾。可口可樂、波克夏、Alphabet 都因日期矛盾暫不起盤。
- **首日交易盤**目前只有 [Apple](https://investor.apple.com/faq/default.aspx)（1980-12-12）、[Microsoft](https://www.microsoft.com/en-us/investor/faq)（1986-03-13）、[NVIDIA](https://investor.nvidia.com/investor-resources/faqs/default.aspx)（1999-01-22）。錨點和一手來源引文收於 `data/us-listing-anchors.json`。以紐約 09:30 為固定代理時間，並按該日的美東時區規則換算。歷史交易所開盤時間及新股首筆成交時間可能不同。
- **未來行運**從紐約的當地日期起算。行情只有一筆、已停更或尚未接入時，仍可查閱可用的命盤與未來行運。日期問盤目前限臺股。

### 匯入日線

由營運者取得授權後匯入。範例中的檔案、來源與授權請換成實際資料。

```bash
npm run import:us-prices -- --symbol AAPL --file ./aapl.csv \
  --source-name "<實際資料來源>" --source-url "https://example.com/data-terms" \
  --licence "<允許此用途的條款>" --basis raw
```

- CSV 需有 `date,open,high,low,close,volume`。日期須存在且不可重複。拒絕週末、晚於紐約市場今天的日期，以及早於已查證首日交易日的日期。尚無美國休市日曆，平日假日要由匯入者確認。
- 開高低收須為有限的正十進位數，且高低價與開收盤須一致。成交量須為可精確表示的非負整數。任一列不合格即拒收整份檔案。
- 來源名稱和授權須填實際內容。來源網址須為公開 HTTPS 網域且不含帳號或密碼。匯入檢查網址格式，來源與授權由匯入者確認。
- 行情和來源紀錄在同一筆 SQLite 交易寫入。依 `US:<代號>` 儲存行情，並在 `price_imports` 記錄來源、授權、SHA-256、日期範圍及價格基準。基準可為 `raw`、`split-adjusted` 或 `split-and-dividend-adjusted`。同系列只能有一種基準，同一檔案不能重複匯入；檢查在取得資料庫寫入鎖之後進行，兩個程序同時匯入時最多只有一個成功（在全新的資料庫上可能兩個都失敗，重跑即可）。
- 每一筆匯入的日線都在 `price_import_rows` 記下它來自哪個檔案。畫面只顯示有這筆紀錄的行情；快取裡沒有來源紀錄的價格一律不顯示。畫面標示最近一次匯入的來源與基準，分次匯入來自不同來源時會註明份數。

## 公司合盤

候選頁並排呈現兩張命盤的相位、分類件數與共同觀察窗口。由同一個請求時點換成兩邊各自市場的日曆日，各掃描後續 120 天，再取相隔 3 天以內的同一行運星窗口。相關係數須同市場、同價格基準且至少有 60 個起訖日一致的報酬區間。兩邊各列行情基準與來源。同一美股發行人的不同股類不能互相比對。臺股與美股的同一發行人以對照表擋下（目前三組），其餘限制見 [公司合盤候選頁說明](synastry-candidate.md)。

## 剩餘阻點

1. **依賴安全稽核已清零。** 2026-12-05 升級 `next`（16.2.6 → 16.5.0）、`eslint-config-next`、`remotion` 與 `@remotion/*`（4.0.489 → 4.0.548）、`zod`（4.3.6 → 4.6.7），並以 `overrides` 釘住 `postcss`、`ws`、`sharp` 的已修補版本；`npm audit` 與 `npm audit --omit=dev --audit-level=high` 皆回報 0 項。Remotion 屬於每日影片引擎，這次只升版、沒有改它的程式；53 項回歸測試通過，但沒有實際渲染影片驗證。對外發布仍須營運者決定並走發布流程。
2. 美股日線需要營運者選定來源並取得使用授權。新增首日交易錨點須附一手來源及不超過 15 個英文單字的引文。
3. 公司合盤的適用範圍、相位、容許度、共同窗口、相關係數和主頁入口仍待定案。
4. 臺股沿用固定 UTC+8。臺灣早年實施夏令時間期間的首日交易盤或成立盤可能相差一小時。
5. 這個分支沒有部署，也沒有變更 DNS 或正式站。部署由營運者另行處理。
6. **每日行情更新由接手維護者負責，這個分支沒有建立排程。** `npm run update:market` 可手動補抓，每次只處理一批日期，失敗的日子記在 `ingest_log`，重跑會再試。2026-12-05 實測：櫃買中心的公開資料正常，證交所的公開端點在部分主機上拒絕連線（HTTP 307 或直接關閉連線），所以不能假設任何主機都抓得到上市股票行情。建議接手維護者改用自己的券商行情 API（例如永豐金證券 Shioaji）當作臺股日線來源：金鑰與憑證只放在自己環境的環境變數或未納入版控的設定檔，不寫進這個公開 repo；接入前先確認該 API 的條款允許把行情展示在公開網站，並沿用現有的價格基準標示（原始收盤價，未還原除權息）。
