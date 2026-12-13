# 單元測試報告：cad-flow 多公司 + 三種匯入模式 + 分層設定 + dsd／MCP

- 日期：2026-12-13
- 分支：`feat/cad-flow-xstate-gcs`
- 環境：Windows Server 2025、Node 24、Python 3.12（`cad_flow/.venv`）、Prefect 3
- CadCraft：`@getcadcraft/mcp`（本機路徑以 `CADCRAFT_PKG` 指定）

## 1. 總結

| 套件 | 模式 | 測試數 | 通過 | 失敗 | 略過 | 時間 |
|---|---|---:|---:|---:|---:|---:|
| Node `npm test` | CI（沒有 CadCraft） | 121 | 118 | 0 | 3 | 57.8 s |
| Node `npm test` | `CADCRAFT_PKG` 已設定 | 121 | **121** | 0 | 0 | 58.3 s |
| pytest `orchestrator/tests` | CI | 10 | 10 | 0 | 0 | 67 s |
| pytest `orchestrator/tests` | `CADCRAFT_PKG` 已設定 | 10 | 10 | 0 | 0 | 69 s |

CI 模式略過的 3 項都需要真實 DWG 轉檔：`dwg.test.js` 2 項和 `assembly.test.js` 1 項（原始 Kbase.dwg）。設定 CadCraft 後全部通過。

原始紀錄：
- `docs/runs/node-tests-ci-mode.txt`
- `docs/runs/node-tests-with-cadcraft.txt`
- `docs/runs/pytest-ci-mode.txt`
- `docs/runs/pytest-with-cadcraft.txt`
- `docs/runs/kbase-sheet.json`

## 2. 各檔案

| 檔案 | 項數 | 新／改 | 涵蓋 |
|---|---:|---|---|
| `test/machine.test.js` | 13 | 重寫 | 兩層 actor、bounded 並行、部分失敗、exclude、審核暫停與恢復、重試 |
| `test/runner.test.js` | 18 | 重寫 | 公司隔離、GCS 路徑、冪等、跨 instance 恢復、搶審核、漂移、錯誤碼與 HTTP 狀態 |
| `test/assembly.test.js` | 9 | 新 | 組立事實、2D 干涉、真實 Kbase 一圖 62 零件、huge 模式 BOM、增量重算、去重 |
| `test/config.test.js` | 9 | 新 | 版本化 store（memory／file／gcs）、驗證、優先順序、patch、TTL、recipe、零件漂移 |
| `test/placement.test.js` | 7 | 新 | dsd → recipe、3D 擺放、3D 干涉、尺寸檢查、`assembly.jscad.js` 重建、零件預設旋轉 |
| `test/server.test.js` | 8 | 重寫 | iam 模式角色（401／403）、審核者 = token email、設定 REST 版本鎖、MCP、dsd 預覽與寫入、錯誤對應、AUTH_MODE fail closed |
| `test/verify.test.js` | 27 | 不變 | 零件規則邊界值 |
| `test/jscad.test.js` | 10 | 不變 | JSCAD 模型與投影 |
| `test/store.test.js` | 8 | 不變 | store 合約、GCS 重試分類 |
| `test/dwg.test.js` | 3 | 改 | 改用公司 API；真實 CadCraft 轉檔 |
| `test/mcp-stdio.test.js` | 5 | 新 | Claude Code 用的 stdio MCP（`.mcp.json`）：本機模式真實匯入與審核、預設網址、代理到 iam 模式 server、路徑展開；另以 Claude Code 2.1.346 實測（見 `docs/MCP-claude-code.md`） |
| `test/setup-script.test.js` | 4 | 新 | `setup-github-cloudrun.sh` 用假 gcloud／gh 執行：新專案建立的資源、重跑不重建（冪等）、WIF 只信任指定 repo、最小權限（無 owner／editor、無金鑰、無會刪資料的 lifecycle）、gh 未登入時只印出設定值、參數錯誤時不呼叫 gcloud |
| `orchestrator/tests/test_cad_flows.py` | 9 | 改 | 公司路由、job 檔的 `companyId` 優先、組立 findings 告警、沒有公司 → 失敗列且不送請求、403 不重試 |
| `orchestrator/tests/test_e2e_real_service.py` | 1 | 改 | Prefect → 真實 node 服務 ×2 instance（共用 store），審核在另一個 instance 恢復，`companies/acme/` 之外沒有任何資料 |

## 3. 需求對應

| 需求 | 測試 |
|---|---|
| 多公司：store 路徑、快取、圖庫隔離 | `runner`：company isolation — 同 jobId、同圖面在兩間公司 → 兩份工作、兩份快取、兩份圖庫；e2e：`companies/beta` 不存在 |
| 多公司：規則隔離 | `runner`：verification fail（acme 規則）而 beta 用預設 → done |
| 多公司：審核邊界 | `server`：member APPROVE → 403、reviewer → 200 且 `by` = token email；外部使用者 → 403 |
| `part` | `machine`：part mode；`runner`：pass／review／fail |
| `assembly_single_dwg` | `assembly`：真實 Kbase 62 零件；exclude → review → APPROVE → 圖庫；快取命中 |
| `huge_assembly_multi_dwg` 並行上限 | `machine`：drawings queue behind maxParallel；flow 設定的 `maxParallel`／`partParallel` |
| 部分成功與彙總 | `machine`：partial failure、mixed failures → `E_PARTIAL_FAILURE`、retryable 不快取 |
| 跨圖一致性 | `assembly`：BOM 缺少 → fail、未列 → review、同代號不同幾何 → `A_CODE_CONFLICT`、2D 重疊 |
| 增量重算 | `assembly`：只改一張圖，只重算那一張 |
| 分層 global → company → recipe → part | `config`：precedence、applyPatch、jobs（一個零件 patch 只改變該代號的判定） |
| sha256／E_MODULE_DRIFT | `config`：零件設定在暫停期間改變 → `E_MODULE_DRIFT` 指出零件；`runner`：公司規則漂移 |
| ifGenerationMatch 樂觀鎖 | `config`：三種 store 的 `'0'` 建立、過期 → 409；`server`：REST 與 MCP 的過期寫入 → `E_CONFLICT` |
| TTL 快取 | `config`：其他 instance 的修改在 TTL 後可見、自己的立即可見、resume 讀最新 |
| dsd 唯讀 → recipe | `placement`：真實 K9_2F2S；`server`：MCP 預覽 → 寫入 → resolve |
| 空間 recipe（rotateDeg、position、mirror） | `placement`：每個擺放 box = dsd `at` + `size`；鏡射保持 box；零件預設旋轉 |
| GitHub Actions → Cloud Run 一次性設定 | `setup-script`：4 項（見上） |
| 授權預設安全 | `server`：AUTH_MODE fail closed（Cloud Run → iam、本機 → none、FC 未設定 → 拒絕） |

## 4. 過程中發現並修正的問題

| 問題 | 原因 | 修正 |
|---|---|---|
| 審核快照內含圖面位元組 | 完成的子 actor 連同 input 一起留在 `snapshot.children` | 兩層機器都在完成時 `stopChild` |
| 組立規則載入失敗 | `A_INTERFERENCE_3D` 含數字，代號 regex 不允許 | regex 改為 `[A-Z][A-Z0-9_]*`（verify.js、config.js） |
| 組立重量用 BOM 行，而不是 instance 長度 | 優先順序錯誤 | 改為 placement → BOM → 零件 |
| dsd 轉出的 instance 蓋掉零件預設旋轉 | 明確寫入 `rotateDeg:0`／`mirror:null` | dsd 有提供才輸出 |
| Node 24 執行 `assembly.jscad.js` 時 native crash | `Module._compile` 沒有 filename | 測試改用 `new Function` |
| FC 上 AUTH_MODE 預設為 `none` | 只偵測 `K_SERVICE` | `authModeOf()`：偵測到 FC 而沒有設定時拒絕啟動 |
| `PLATFORM_ADMINS` 在 `gcloud --set-env-vars` 中逗號衝突 | gcloud 用逗號分隔變數 | 也接受 `;` 分隔 |

## 5. 重現

```bash
cd cad_flow
npm ci
npm test                                                        # CI 模式
CADCRAFT_PKG=/path/to/node_modules/@getcadcraft/mcp npm test    # 含真實 DWG
.venv/bin/python -m pytest -v orchestrator/tests                # Windows：.venv/Scripts/python.exe
CADCRAFT_PKG=... node tools/kbase-verify.js --sheet test/fixtures/Kbase.dwg --out docs/runs/kbase-sheet.json
```
