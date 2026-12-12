# PR：cad_flow — Prefect + XState 動態流程 + GCS actor store，DWG／DXF → JSCAD → 由實體反求 2D 驗證原圖（Cloud Run）

| 項目 | 內容 |
|---|---|
| 分支 | `feat/cad-flow-xstate-gcs` → `master` |
| 日期 | 2026-12-13 |
| 來源專案 | `C:\work\cf\PrefectcompileAI`（DWG 匯入、編譯式匯入器、kbase 圖庫）＋ `jsonrules-pr`（XState → json-rules-engine 轉換） |
| 範圍 | 新增 `cad_flow/`、`gas/CadImport.js`、`.github/workflows/cad-flow.yml`；**未修改**任何既有檔案 |

## 1. 決策：opt1 還是 opt2？

**採用 opt1（Prefect + XState）作為流程引擎；json-rules-engine（opt2 的元件）只用在 2D 驗證門檻。**

| 評估項 | opt1：Prefect + XState | opt2：Prefect + jsonrules-pr |
|---|---|---|
| 動態 actor（每個 DWG、每個斷面各一個子 actor） | XState v5 原生 `spawnChild` | `ruleFlowRunner.js` 自寫 413 行模擬 XState 語意 |
| 暫停 → 快照存 GCS → 任一 Cloud Run instance 恢復 | 原生 `getPersistedSnapshot()`／`createActor({ snapshot })` | 需維持與 XState 快照位元組相容（jsonrules-pr 已證明可行，但要持續維護） |
| Cloud Run 映像要維護的自有引擎程式碼 | 0 | 413 行＋規則鎖、等價測試 |
| 修改「流程」的人 | 工程師（流程很少變） | 非工程師可改 JSON |
| 修改「門檻」的人 | — | 非工程師可改 JSON ← **這部分值得用規則引擎** |

所以最好的組合是：**流程（狀態、子 actor、暫停／恢復）交給 XState；驗證門檻（面積、腔室、尺寸、kg/m）
寫成 json-rules-engine 規則**（`rules/verify.rules.json`，json-rule-editor 格式）。XState 只依 verdict（pass／review／fail）分支，
從不讀門檻值。

Prefect 不放進 Cloud Run 服務：Python + Node 同映像太重、冷啟動變慢。Prefect 跑在 Cloud Run Job（一次性批次）或 Prefect worker，
以 HTTP + Google ID token 呼叫私有的 cad-flow 服務；只有 503／502／504／429／網路錯誤會重試。

## 2. 架構

```
Prefect  cad-import-batch / cad-review （orchestrator/cad_flows.py）
   │  POST /v1/jobs、POST /v1/jobs/:id/events（ID token；422 不重試，503 重試 3 次）
   ▼
Cloud Run cad-flow（src/server.mjs，無狀態，--no-allow-unauthenticated）
   └─ runner（src/runner.js）：一個請求 = 一個 XState actor；所有狀態寫入 actor store
        └─ cadImportMachine（src/machine.js）
             importing ──spawn import:<key> × N──▶ modeling ──spawn model:<key> × N──▶ verifying
             verifying ─ fail ─▶ failed(E_VERIFY_FAILED)
                       ─ review ─▶ awaitingReview（tag paused → snapshot.json → actor.stop → HTTP 202）
                       ─ pass ─▶ persisting ─ E_STORE retryable ─▶ retryWait(backoff) ─▶ persisting ─▶ done
   └─ actor store（src/store/）：gs://（正式）| file://（開發）| memory:（測試）
        state.json（每次狀態變化的檢查點）、snapshot.json、claims/<pauseId>.json、result.json、artifacts/*
```

### 2.1 Actor store 到 Google Cloud Storage（使用者需求：「xstate dynamic flow and actor store to dynamic Google storage service」）

* `STORE_URL` 在執行期選擇後端，三者同一個 5 個方法的契約（`get／put／putIfAbsent／del／list`），同一組測試跑三個後端。
* **恢復權（claim）**：`putIfAbsent` 在 GCS 上是 `ifGenerationMatch: 0` 前置條件。兩個 instance 同時 APPROVE 同一個暫停，
  只有一個成功，另一個得到 409。測試以「兩個 runtime 共用一個 bucket」模擬，並發 `Promise.allSettled` 驗證恰好 1 勝 1 敗。
* **快照不含圖檔位元組**：匯入完成後 context 只保留檔名＋sha256，K1+1001 雙斷面的快照 < 200 KB（測試斷言）。
* **版本漂移**：快照記錄 `app／importer／verifyRules` 版本；恢復時不同 → `E_MODULE_DRIFT`（409），可用 `allowDrift` 覆寫。
* **冪等**：`result.json` 記錄 `inputSha256`（job 正規化 JSON＋模組版本）；Prefect 重送同一批 → 直接回快取，不重跑。
* **寫入順序**：恢復時先寫 result、最後才刪 snapshot；寫 result 失敗會釋放 claim，同一個暫停可再次核准（有測試）。
* **權限最小化**：`deploy.sh` 建立的服務帳號只有該 bucket 的 `roles/storage.objectUser`；bucket 啟用 uniform access 與 public access prevention。

### 2.2 2D 驗證：由實體反求，不是抄輸入

`buildModel` 把匯入斷面擠出成 JSCAD 實體後，**從實體本身的端面多邊形**（z=0 與 z=L）重建 2D：取只被一個端面多邊形使用的邊、
精確串接成環、保持「空腔在右側」的走法（兩腔室點接觸時不會合成 8 字環），逆時針 = 外輪廓、順時針 = 腔室。
再與原圖匯入結果比對面積、外框、腔室數、體積、原圖 DIMENSION（值與錨點）、申報 kg/m。

開發中發現並修正的三件事（都有回歸測試）：

1. **`extrusions.project` 不可靠**：kbase `7cm門檻` 投影後產生 0.0099 mm 的零面積毛刺，輪廓無法閉合（`E_INTERNAL`）。
   改用端面重建；`7cm門檻.dxf` 納入固定測試。
2. **零厚度隔線**：K11、K6N、新K6、新K6_2 原圖以一條線把空腔分成兩格；實體中零厚度牆不存在，所以模型腔室少 1、面積相同。
   這是圖面問題不是模型錯：規則拆成「腔室少且面積相同 → review `V_CAVITY_ZERO_WALL`」與「其他腔室差 → fail」。
3. **未貼附的尺寸**：8 個零件的某個尺寸在原圖中就沒貼在幾何上（匯入器 `attached:false`）。改為只有「原圖貼附、模型上卻不在輪廓上」才 review；
   原圖本身未貼附者記為資訊 `dimDetachedInDrawing`。

## 3. 驗證結果（詳見 `docs/TEST-REPORT-cad-flow.md`）

| 套件 | 結果 |
|---|---|
| Node `npm test`（含真實 CadCraft） | **75／75 通過** |
| Node `npm test`（CI 模式，無 CadCraft） | 73 通過、2 略過（真實 DWG 測試）、0 失敗 |
| Prefect `pytest orchestrator/tests`（含 Prefect → 真實 node 服務 ×2 instance 端對端） | **8／8 通過**（有／無 CadCraft 兩種模式） |
| kbase 53 個 DXF | 45 pass、4 review（零厚度隔線）、4 匯入時 fail-closed；已解析的 49 件面積與獨立參考值差 ≤ **0.043 %** |
| kbase 53 個**原始 DWG**（CadCraft 轉檔） | 與 DXF 路徑 **53／53 完全相同**（狀態、verdict、findings、面積、kg/m） |

## 4. 檔案

| 檔案 | 說明 |
|---|---|
| `cad_flow/src/machine.js` | XState v5 機器：動態子 actor、verdict 分支、審核閘門、persist 重試 |
| `cad_flow/src/actors.js` | actor 實作注入（匯入、JSCAD、驗證、寫產物）；store／轉檔器／gs 讀取皆可替換 |
| `cad_flow/src/runner.js` | actor ↔ store：檢查點、暫停快照、claim、恢復、冪等、HTTP 狀態對應 |
| `cad_flow/src/store/{index,memory,file,gcs}.js` | actor store 三後端 |
| `cad_flow/src/jscad.js` | 斷面 → JSCAD 實體 → 端面反求 2D；產生 `.jscad.js` 與 SVG |
| `cad_flow/src/verify.js`、`rules/verify.rules.json` | json-rules-engine 驗證（12 條規則，缺 fact 直接報錯，不默默通過） |
| `cad_flow/src/dwg.js` | DWG→DXF：CadCraft 同行程轉檔（不 shell out） |
| `cad_flow/src/server.mjs` | Cloud Run HTTP 服務 |
| `cad_flow/vendor/importer.compiled.js` | PrefectcompileAI 編譯式匯入器 `1.0.0-45f5583515`（原封不動，自含、無 require） |
| `cad_flow/orchestrator/cad_flows.py` | Prefect 3 flows：`cad-import-batch`、`cad-review` |
| `cad_flow/tools/kbase-verify.js` | 圖庫回歸工具 |
| `cad_flow/Dockerfile`、`deploy.sh` | 映像、bucket＋服務帳號＋私有服務部署 |
| `gas/CadImport.js` | Apps Script：從 Drive 送 DWG、查狀態、核准／拒絕 |
| `.github/workflows/cad-flow.yml` | CI：Node 測試、Prefect 測試、Docker build＋容器 smoke |

## 5. 已知限制／後續

* **K1L、落地平貼上三軌**：參考值判為可解析，但沿用的編譯式匯入器 fail-closed（`E_UNKNOWN_DWG_PATTERN`）。這是匯入器既有行為，
  本 PR 刻意不修改匯入器；應在 PrefectcompileAI 調整規則後重新編譯再更新 `vendor/`。
* **未在真實 GCP 上部署**：本機沒有 `gcloud`／`docker`。GCS 後端以符合 `@google-cloud/storage` 介面的 fake 測試
  （generation、412、404、429/5xx），另有一項測試確認真實 SDK 的 `Bucket` 提供被呼叫的方法。Docker 映像由 CI 建置並跑容器 smoke。
* **CadCraft 引擎（73 MB）不入庫**：`deploy.sh` 以 `CADCRAFT_PKG` 複製進映像；CI 中真實 DWG 測試略過，DWG 錯誤路徑以注入轉檔器覆蓋。
* **只支援直擠型材**：其他類型（門片、窗框組立）仍由 PrefectcompileAI 的 frame 管線處理。
* 本機（Windows）Prefect 測試注意：venv 路徑過長會超過 MAX_PATH，Prefect 臨時伺服器的 migration 檔找不到而卡住；請把 venv 放在短路徑（例如 `cad_flow/.venv`）。

## 6. 檢查清單

- [x] opt1／opt2 評估與決策
- [x] XState 動態子 actor（每個 source、每個斷面）
- [x] actor 快照／檢查點存 Google Cloud Storage，跨 instance 恢復，恢復權互斥
- [x] DWG／DXF → JSCAD → 由實體反求 2D → 與原圖驗證（json-rules-engine）
- [x] Prefect 批次＋審核 flow，只重試暫時性錯誤
- [x] Cloud Run 部署腳本（私有服務、最小權限服務帳號）
- [x] 單元測試＋整合測試＋端對端＋kbase 回歸（DXF 與原始 DWG）
- [x] GitHub Actions
- [ ] 實際部署到 GCP 專案（需要專案 ID 與權限）
