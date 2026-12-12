# 單元測試與驗證報告（繁體中文）— cad_flow

| 項目 | 內容 |
|---|---|
| 日期 | 2026-12-13 |
| 分支 | `feat/cad-flow-xstate-gcs` |
| 環境 | Windows Server 2025、Node v24.11.0、Python 3.12.16（uv 管理）、Prefect 3.9.8、httpx 0.29.0、2 vCPU |
| 套件版本 | xstate 5.33.5、json-rules-engine 7.3.1、@jscad/modeling 2.13.0、@google-cloud/storage 7.x、CadCraft（@getcadcraft/mcp）0.13.0 |
| 原始紀錄 | `cad_flow/docs/runs/` |

## 1. 總表

| # | 套件 | 模式 | 測試數 | 通過 | 失敗 | 略過 | 時間 | 紀錄 |
|---|---|---|---:|---:|---:|---:|---:|---|
| 1 | Node `npm test` | 含真實 CadCraft | **75** | **75** | 0 | 0 | 15.5 s | `runs/node-tests-with-cadcraft.txt` |
| 2 | Node `npm test` | CI 模式（無 CadCraft） | 75 | 73 | 0 | 2 | 13.1 s | `runs/node-tests-ci-mode.txt` |
| 3 | Prefect `pytest orchestrator/tests` | 含真實 CadCraft | **8** | **8** | 0 | 0 | 58.8 s | `runs/pytest-with-cadcraft.txt` |
| 4 | Prefect `pytest orchestrator/tests` | CI 模式 | 8 | 8 | 0 | 0 | 86.6 s | `runs/pytest-ci-mode.txt` |
| 5 | kbase 回歸：53 個 DXF | 真實服務程式碼、memory store | 53 件 | 45 pass／4 review／4 fail-closed | 0 非預期 | — | 2.0 s | `runs/kbase-dxf.json` |
| 6 | kbase 回歸：53 個**原始 DWG** | 真實 CadCraft 轉檔 | 53 件 | 與 #5 **53／53 相同** | 0 | — | 5.0 s | `runs/kbase-dwg.json` |

第 2 列略過的 2 項是「真實 CadCraft 轉 K1.dwg」與「垃圾 DWG → E_DWG_CONVERT」，需要 73 MB 的引擎（不入庫）；
其周邊邏輯（缺引擎、轉檔崩潰、DWG 路徑）在 `runner.test.js` 以注入轉檔器覆蓋。

## 2. Node 測試明細（75 項）

| 檔案 | 數量 | 驗證重點 |
|---|---:|---|
| `jscad.test.js` | 10 | 迴圈方向正規化；矩形管面積／體積／外框／腔室；K1、1001、K9 端面反求 2D 與原圖＋獨立參考值一致（面積差 < 0.1 %、外框 < 0.01 mm、腔室數相同）；空輸入 fail-closed；產生的 `.jscad.js` 重新執行後體積相同；SVG 形式；**回歸 7cm門檻**（project() 毛刺）；端面高度錯誤會拒絕 |
| `verify.test.js` | 27 | 規則檔有效（12 條）；乾淨 facts → pass；**15 個門檻邊界**（剛好等於門檻不觸發、超過才觸發）；fail 優先於 review；缺 fact 直接報錯不默默通過；無效規則檔載入即拒；K1／1001／K9 真圖 pass 且 kg/m 與參考值差 < 0.1 %；竄改尺寸值 → `V_DIM_VALUE`、移動錨點 → `V_DIM_UNANCHORED`；模型少腔室 → fail |
| `store.test.js` | 8 | memory／file／gcs **同一契約**（get／put 覆寫／putIfAbsent 衝突 409／list／del 冪等）；URL 選後端；GCS 物件名帶 prefix、`ifGenerationMatch: 0`、content-type；GCS 429／503 → retryable、403 → 不重試、404 → null；file 後端路徑不能逃出根目錄、原子寫入；**真實 `@google-cloud/storage` Bucket 具有被呼叫的方法** |
| `machine.test.js` | 7 | 3 個 source → 3 個 import 子 actor＋3 個 model 子 actor（inspect 記錄 actor 建立）；匯入後 context 不含圖檔位元組；fail → `E_VERIFY_FAILED` 不寫檔；review → 暫停 → **快照 JSON 化後在新 actor 恢復**（APPROVE → done、REJECT → rejected，匯入不重跑）；子 actor 失敗 → 整個 job 失敗；persist 重試成功／用盡／不可重試；未提供 actor → `E_ACTOR_MISSING` |
| `runner.test.js` | 16 | job schema 驗證；pass → GCS 內有產物、狀態歷程、結果、無快照；**冪等**（同輸入不寫任何東西）；review → GCS 快照（不含圖檔、< 200 KB）→ **另一個 instance 恢復** → done；REJECT；**兩個 instance 同時核准只有一個成功**；規則變更 → `E_MODULE_DRIFT`；H12 → `E_UNKNOWN_DWG_PATTERN` 422；嚴格規則 → `E_VERIFY_FAILED`；DWG 注入轉檔器／缺引擎 422／引擎崩潰 503；`gs://` 來源；GCS 暫時故障於 actor 內重試成功；故障超過重試 → 503；查詢／產物 404 與名稱驗證；**K11 零厚度隔線 → `V_CAVITY_ZERO_WALL`**；**寫 result 失敗會釋放 claim，可再次核准** |
| `server.test.js` | 4 | `/healthz`；POST pass → 200，SVG／JSCAD 產物可下載且 content-type 正確；review → 202 → events APPROVE → 200 → 再核准 404；錯誤對應 400／422／404 |
| `dwg.test.js` | 3 | DWG 判斷（副檔名／AC10 magic）、DXF 直通、輸入錯誤；**真實 CadCraft：K1.dwg 與 K1.dxf 結果相同**；垃圾 DWG → `E_DWG_CONVERT` 不重試 |

## 3. Prefect 測試明細（8 項）

| # | 測試 | 驗證重點 |
|---|---|---|
| 1 | `load_job` | 本機 DWG 轉成 base64 內嵌、`gs://` 保留為 URI |
| 2 | 批次扇出 | 4 個 job → done 2／review 1／failed 1；告警文字；報告檔；**422 不重試**（共 4 次呼叫） |
| 3 | 503 重試 | 503 兩次後 200 → done，共 3 次呼叫 |
| 4 | 重試用盡 | 一直 503 → `E_TRANSIENT_EXHAUSTED`，共 1＋3 次呼叫 |
| 5 | 審核 flow | APPROVE → done、REJECT → rejected、不存在 → 404、非法 decision → ValueError |
| 6 | 驗證身分 | `--auth` 送出以服務 URL 為 audience 的 Google ID token |
| 7 | 網路錯誤 | `ConnectError` → `TransientCadError` |
| 8 | **端對端** | 啟動**兩個真實 node 服務**共用 `file://` store；Prefect 批次送 K1（pass）、K11（review）、H12（422）、K1.dwg（有 CadCraft → pass；CI → 422 `E_CONVERTER_MISSING`）；store 中有 K11 的 XState 快照；**由第二個服務恢復**並核准；快照刪除、4 個產物、狀態歷程 6 步正確；重送批次 → 快取 |

## 4. kbase 回歸（53 件，與獨立參考值比較）

參考值 `_reference.json` 來自 PrefectcompileAI 的 Python 平面分割路徑（與本 PR 的 JS 匯入器＋JSCAD 完全不同的程式）。

| 指標 | DXF | 原始 DWG |
|---|---:|---:|
| done／pass | 45 | 45 |
| awaitingReview（`V_CAVITY_ZERO_WALL`：K11、K6N、新K6、新K6_2） | 4 | 4 |
| 匯入時 fail-closed（`E_UNKNOWN_DWG_PATTERN`） | 4 | 4 |
| └ 其中參考值也判為模糊（GS-h型間距軌道、H12） | 2／2 | 2／2 |
| └ 參考值可解析但匯入器拒絕（K1L、落地平貼上三軌，見 PR §5） | 2 | 2 |
| 已解析 49 件與參考值面積差 < 0.1 % | **49／49** | **49／49** |
| 最大面積相對差 | 0.0433 % | 0.0433 % |
| 每件時間 中位數／最大 | 21 ms／159 ms | 53 ms／1693 ms（含轉檔） |
| DWG 與 DXF 結果逐件相同 | — | **53／53** |

## 5. 開發中被測試抓到並修正的問題

| 問題 | 如何發現 | 修正 | 回歸測試 |
|---|---|---|---|
| `extrusions.project` 在 7cm門檻產生 0.0099 mm 毛刺，輪廓不閉合 → `E_INTERNAL` | kbase 回歸 | 改由實體端面重建 2D | `jscad.test.js` 7cm門檻 |
| 兩腔室點接觸時串成 8 字環，腔室數少算 | kbase 回歸（K11 等 4 件） | 走訪時保持空腔在右側（取最順時針的邊） | 同上＋`runner.test.js` K11 |
| 零厚度隔線被判 fail | kbase 回歸 | 規則拆成 review `V_CAVITY_ZERO_WALL`／fail `V_CAVITY_MISMATCH` | `verify.test.js` 邊界 |
| 原圖本來就沒貼附的尺寸被判 review | kbase 回歸（8 件） | 只檢查原圖有貼附的尺寸 | `verify.test.js` |
| 暫停回應少了斷面摘要 | kbase 工具 TypeError | `sectionSummary` 共用 | `runner.test.js` K11 |
| 寫 result 失敗後 claim 殘留，永遠無法核准 | 程式審查 | 先寫 result 再刪快照；失敗時釋放 claim | `runner.test.js` claim |
| E2E 測試資料 K11 申報 kg/m 寫錯 | 管線正確地多報 `V_KGPM_DECLARED` | 修正測試資料為 0.424 | — |
| 本機 Prefect 測試卡住 | 臨時伺服器 migration 檔超過 Windows MAX_PATH | venv 改放短路徑 | — |

## 6. 未涵蓋

* 未在真實 GCP 部署、未對真實 GCS bucket 讀寫（本機無 gcloud／docker）；以 fake bucket＋真實 SDK 介面檢查代替，Docker 映像由 CI 建置與 smoke。
* GAS `CadImport.js` 未在 Apps Script 執行（需要部署後的服務 URL）。
