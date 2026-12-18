# PR：Cloud Run 上的 cad-flow MCP server：Claude Code 設定、完整讀寫測試、AI 測試提示詞

- **分支**：`feat/cad-flow-xstate-gcs` → `master`
- **範圍**：`.mcp.json`、`cad_flow/src/mcp-stdio.mjs`、`cad_flow/tools/mcp-fullflow.mjs`（新）、測試、文件
- **線上服務**：`https://cad-flow-mlpg3qgwna-de.a.run.app`（`cad-flow-v0.2.2`，revision `cad-flow-r3-1-50dd8e7`，100 % 流量）

## 1. 摘要

讓 Claude Code 在這個 repo 裡**直接操作正式 Cloud Run 上的 cad-flow**，並且有一套可以重現的方法，證明 14 個 MCP 工具的讀寫在雲端都正常。

1. **`.mcp.json`**：`cad-flow-cloudrun` 的預設網址從 `https://cad-flow-REPLACE.a.run.app` 改成實際的服務網址。clone 下來，執行 `gcloud auth login` 再核准，就能使用，不需要另外設定環境變數。
2. **代理在沒有 gcloud 或沒有登入時不會變成「連線失敗」**：server 會正常啟動，但提供 0 個工具，並在說明裡寫出原因和修正方法。
3. **錯誤碼修正**：連不到服務時，JSON-RPC 錯誤原本顯示 `undefined: fetch failed`，現在是 `E_UPSTREAM: fetch failed`。
4. **新的 `tools/mcp-fullflow.mjs`**：用 Claude Code 的方式啟動 MCP server，依序呼叫 14 個工具，共 43 項檢查、44 次呼叫，包含成功路徑與錯誤路徑。本機和 Cloud Run 都能跑。
5. **新的 `test/mcp-fullflow.test.js`**：在 CI 裡用兩種模式跑上面的腳本，其中代理模式連到 `AUTH_MODE=iam` 的真實 server。另外也驗證沒有角色的使用者會被拒絕。
6. **文件**：
   - `docs/PROMPT-cloudrun-mcp-full-test.md`：可以直接貼給 Claude Code 的完整測試提示詞，附每一步的預期值。
   - 本 PR 報告。
   - 更新 `docs/MCP-claude-code.md`。

## 2. 為什麼需要

| 問題 | 影響 |
|---|---|
| `.mcp.json` 的雲端網址是佔位值 | 每個人都要自己找出 Cloud Run 網址再設定環境變數，`cad-flow-cloudrun` 預設等於沒有作用 |
| 部署後的 smoke test 只透過 MCP 呼叫 4 個請求（initialize、tools/list、app_info、parts_list） | 設定寫入、樂觀鎖、審核、漂移檢查、dsd 配方、組件這些**寫入路徑**，在 MCP 上從來沒有完整驗證過 |
| 沒有安裝 gcloud 時，代理的 `initialize` 直接回 JSON-RPC 錯誤 | Claude Code 只顯示「failed」，看不出是 gcloud 的問題 |
| 給 AI 的測試指示只寫在對話裡 | 無法重複使用，結果也沒有標準可以對照 |

## 3. 變更內容

### 3.1 `.mcp.json`

```diff
     "cad-flow-cloudrun": {
       "type": "stdio",
       "command": "node",
       "args": ["cad_flow/src/mcp-stdio.mjs"],
       "env": {
-        "CAD_FLOW_URL": "${CAD_FLOW_URL:-https://cad-flow-REPLACE.a.run.app}"
+        "CAD_FLOW_URL": "${CAD_FLOW_URL:-https://cad-flow-mlpg3qgwna-de.a.run.app}"
       }
     }
```

- 仍然可以用 `CAD_FLOW_URL` 覆蓋，例如連到測試環境或阿里雲 FC。
- 服務是私有的：沒有 ID token 時，Cloud Run 會直接回 403，所以公開網址不會造成資料外洩。
- 為什麼仍用 stdio 代理，而不是 `"type": "http"`？token 每小時就會過期，http 型別只能寫死 header。stdio 代理會自己執行 `gcloud auth print-identity-token`，並每 45 分鐘更新一次（沿用原本的設計）。

### 3.2 `cad_flow/src/mcp-stdio.mjs`

**取不到 token 時的行為：**

| 情境 | 之前 | 之後 |
|---|---|---|
| `initialize`／`tools/list`／`ping`，但沒有 gcloud 或沒登入 | JSON-RPC 錯誤，Claude Code 顯示 server failed | 正常回應：`serverInfo: cad-flow-cloudrun`，0 個工具，`instructions` 寫出「取得 ID token 失敗（gcloud auth login，或設定 CAD_FLOW_TOKEN）：…。修好後重新啟動 Claude Code（/mcp）。」 |
| `tools/call` 時取不到 token | 工具錯誤 `E_UNAUTHENTICATED` | 不變 |
| 連不到服務 | `-32000 undefined: fetch failed` | `-32000 E_UPSTREAM: fetch failed` |

`unconfiguredHandler(url, instructions)` 多了一個選填參數 `instructions`。網址還是佔位值時，訊息和原本一樣。

### 3.3 `cad_flow/tools/mcp-fullflow.mjs`（新增）

用 Claude Code 的方式啟動 MCP server：工作目錄是 repo 根目錄，執行 `node cad_flow/src/mcp-stdio.mjs`，用 stdio 傳 JSON-RPC。然後依照下表的順序呼叫工具：

| 區段 | 寫入／讀取 | 內容 |
|---|---|---|
| 握手 | — | initialize，確認 tools/list 有 14 個工具 |
| A 環境 | 讀 | `app_info`。代理模式下必須是 `auth: iam` |
| 清理 | 寫 | 刪除上次中斷時留下的 part K11、recipe DOOR-E2E |
| B 匯入 | 寫 | K1.dxf pass、K1.dwg pass（從 dwg 轉換）、K11 進入等待審核 |
| C 審核 | 讀＋寫 | `job_get` 的歷程、APPROVE、重複審核得到 `E_NOT_FOUND` |
| D 零件庫 | 讀 | `parts_list`、`part_get`、不存在的零件得到 `E_NOT_FOUND` |
| E 設定 | 讀＋寫 | list、get（繼承）、全域只做預覽、resolve 雜湊、預覽、不合法的規則、寫入、舊版本得到 `E_CONFLICT`、雜湊改變、設定生效後 K11 pass、`E_MODULE_DRIFT`、REJECT allowDrift、刪除時的 `E_CONFLICT`、刪除 |
| F 配方 | 寫 | `recipe_from_dsd` 預覽（4 個 instance）、寫入、list、get、resolve |
| G 組件 | 寫＋讀 | 多圖組件 pass（含總重）、BOM 缺件得到 `A_BOM_MISSING`、`assemblies_list`、`assembly_get` |
| H 錯誤 | 讀 | 不存在的工作、不合法的公司 id、不存在的檔案 |
| I 收尾 | 寫＋讀 | 刪除配方，確認全域 flow 的 version 沒有變 |

安全設計：
- 只寫入 `COMPANY`（預設 `mcp-e2e`）。
- 全域設定只做預覽，最後還會確認全域 flow 的 version 沒變。
- 自己寫入的設定，測試結束時會刪除。

輸出：每項檢查印一行 `ok`。失敗時印出 `FAIL <步驟>: <錯誤碼> <訊息>` 和 MCP stderr 的最後幾行，並以 exit code 1 結束。加上 `--json` 會輸出所有呼叫的參數和結果。

### 3.4 測試

| 檔案 | 新增測試 | 驗證內容 |
|---|---|---|
| `test/mcp-fullflow.test.js`（新增） | 本機模式 | 43 項檢查全部通過，並比對關鍵輸出：kg/m、APPROVE、`E_CONFLICT`、雜湊改變、`E_MODULE_DRIFT`、4 個 instance、組件 2.946 kg、`A_BOM_MISSING`、全域設定沒變 |
| 同上 | 代理模式 + `AUTH_MODE=iam` 的真實 server | 同上，另外檢查 `auth iam`、審核者是 token 的身分；沒有角色的人在第一個寫入就得到 `E_FORBIDDEN`，exit code 1 |
| `test/mcp-stdio.test.js` | 有網址但沒有 gcloud | 正常啟動、0 個工具、說明提示 `gcloud auth login`；`tools/call` 得到 `E_UNAUTHENTICATED` |

`.mcp.json` 原有的檢查（每個 `${VAR}` 都要有預設值）不需要修改，照樣通過。

### 3.5 文件

| 檔案 | 內容 |
|---|---|
| `docs/PROMPT-cloudrun-mcp-full-test.md`（新增） | 事前準備、可以直接貼上的提示詞（安全規則、job 格式、A–I 共 30 多個步驟、報告格式）、每一步的預期值、14 個工具 × 讀寫的涵蓋表、測試後留在雲端的資料與清除指令、腳本版、常見問題 |
| `docs/PR-cloudrun-mcp-server.md`（新增） | 本報告 |
| `docs/MCP-claude-code.md` | 更新預設網址說明、沒有 gcloud 時的行為、完整測試的方法和測試數量 |
| `docs/runs/mcp-fullflow-local.txt`、`mcp-fullflow-proxy-iam.txt`（新增） | 實際執行紀錄 |
| `README.md` | 更新測試數量 |

## 4. 驗證結果

### 4.1 完整讀寫流程（`tools/mcp-fullflow.mjs`）

| 模式 | 對象 | 結果 |
|---|---|---|
| 本機（`cad-flow`） | 在 MCP 行程內，CadCraft 開啟 | **43/43**，14/14 個工具，44 次呼叫 |
| 代理（`cad-flow-cloudrun` 的程式路徑） | 本機 `node src/server.mjs`，`AUTH_MODE=iam`，平台管理員的 token | **43/43**，14/14 個工具，44 次呼叫 |
| 代理，沒有角色的帳號 | 同上，`stranger@corp.example` | app_info 通過，第一個寫入得到 **`E_FORBIDDEN`**，exit 1（符合預期） |

兩種模式的關鍵數值完全相同：

| 項目 | 值 |
|---|---|
| K1.dxf | done／pass，**0.706954 kg/m**，面積 **261.903613 mm²** |
| K1.dwg | pass，`from: dwg`（CadCraft 轉換） |
| K11 | awaitingReview → APPROVE → done。審核者：本機是 `dev@local`，代理是 token 的身分 |
| 設定 | resolve 雜湊從 `6c2e86dc8f9e6d81` 變成 `c344cafc9cfb9d2b`，K11 之後的匯入變成 pass |
| 漂移 | `E_MODULE_DRIFT`，然後 REJECT allowDrift 得到 `rejected` |
| 樂觀鎖 | 寫入和刪除時帶舊 version，都得到 `E_CONFLICT` |
| dsd 配方 | 4 個 instance：stile_L、stile_R、rail_top、rail_bot |
| 組件 DOOR-E2E | pass，**2.94633 kg**（K1 1.413908 + K9 1.532422） |
| BOM 缺 K77 | failed，`A_BOM_MISSING` |
| 錯誤 | `E_NOT_FOUND`、`E_INPUT_SCHEMA` ×2、`E_CONFIG_INVALID` |

每個工具的呼叫次數：

| 工具 | 次數 |
|---|---|
| `app_info` | 1 |
| `config_get` | 7 |
| `job_run` | 8 |
| `job_get` | 2 |
| `job_review` | 4 |
| `parts_list` | 2 |
| `part_get` | 2 |
| `config_list` | 3 |
| `config_set` | 5 |
| `config_resolve` | 3 |
| `config_delete` | 3 |
| `recipe_from_dsd` | 2 |
| `assemblies_list` | 1 |
| `assembly_get` | 1 |

### 4.2 自動化測試

| 套件 | 結果 |
|---|---|
| Node，含 CadCraft | **131/131** 通過 |
| Node，CI 模式（沒有 CadCraft） | **128 通過、3 略過**（真實 DWG 測試）、0 失敗 |
| `mcp-stdio` + `mcp-fullflow` | 9/9 |
| 真的 Claude Code CLI：`claude mcp list` | `cad-flow`、`cad-flow-cloudrun` 兩個專案層 server 都有讀到，狀態是 Pending approval，代表檔案有效、等待使用者核准 |

### 4.3 正式 Cloud Run（這次之前已經驗證的部分）

`cad-flow-v0.2.2` 部署後的 smoke test 16/16，詳見 `docs/FIX-cloudrun-deploy-verify-report.md`：
- 透過 HTTP 的 `/mcp` 端點：initialize、tools/list 14 個、`app_info`（auth iam，store `gs://…`）、`parts_list`
- 沒有 token 的請求得到 403

### 4.4 還沒做到的部分（誠實說明）

**43 項的完整讀寫流程還沒有對正式 Cloud Run 跑過。** 原因是這台開發機沒有安裝 gcloud，所以取不到你帳號的 ID token。我也沒有拿 GitHub Actions 的部署 service account 去改正式資料，因為這會寫入正式的 GCS，需要你同意。

Cloud Run 跑的是同一份程式，代理程式碼也一樣，差別只在 token 和 store。請擇一執行：

```bash
# 方法一：腳本（Cloud Shell，約 1 分鐘）
git clone https://github.com/tomtang12/cloud-run-sandbox-gas && cd cloud-run-sandbox-gas
git checkout feat/cad-flow-xstate-gcs && (cd cad_flow && npm ci)
CAD_FLOW_URL=https://cad-flow-mlpg3qgwna-de.a.run.app CAD_FLOW_TOKEN=$(gcloud auth print-identity-token) \
  node cad_flow/tools/mcp-fullflow.mjs --json mcp-fullflow-cloudrun.json
```

方法二是用 AI：在已經登入 gcloud 的機器上啟動 `claude`，貼上 `docs/PROMPT-cloudrun-mcp-full-test.md` §2 的提示詞。

預期最後一行是 `all 43 checks passed (14/14 tools, 44 calls)`，store 應該是 `gs://copper-index-479621-h9-cad-flow/cad-flow`。

## 5. 風險與相容性

| 項目 | 評估 |
|---|---|
| 公開 repo 裡寫了服務網址 | 服務需要 IAM 驗證（沒有 token 會得到 403，已經實測），網址本身也已經寫在部署紀錄和文件裡。如果要換服務，用 `CAD_FLOW_URL` 覆蓋即可 |
| 開發者沒有雲端權限 | `cad-flow-cloudrun` 會顯示 0 個工具並說明原因；本機的 `cad-flow` 不受影響 |
| 測試資料留在正式 GCS | 只會寫入 `mcp-e2e`；設定測試完會刪除；工作和零件庫可以用 `gcloud storage rm -r …/companies/mcp-e2e` 清除 |
| 改動到既有的 API | 沒有：服務端的程式完全沒動，只改了 stdio 代理的錯誤處理 |
| 部署 | 不需要重新部署：這次的改動都在用戶端（MCP 代理）、測試和文件 |

## 6. 審閱清單

- [ ] `.mcp.json`：`cad-flow-cloudrun` 預設指向正式網址，仍可用 `CAD_FLOW_URL` 覆蓋
- [ ] `mcp-stdio.mjs`：取不到 token 時，`initialize`／`tools/list`／`ping` 正常回應；`tools/call` 仍然回 `E_UNAUTHENTICATED`
- [ ] `mcp-fullflow.mjs`：只寫入 `COMPANY`，全域設定只預覽，最後清除自己寫的設定
- [ ] CI：`mcp-fullflow.test.js` 兩種模式都通過（沒有 CadCraft 時自動略過 DWG）
- [ ] 在 Cloud Shell 對正式 Cloud Run 跑一次 §4.4，把結果貼在 PR 留言

## 7. 怎麼使用（給團隊）

```bash
gcloud auth login                  # 一次就好
cd cad_flow && npm ci && cd ..
claude                             # 核准 .mcp.json 的 server，用 /mcp 確認 cad-flow-cloudrun 有 14 個工具
```

接著可以直接說：「用 cad-flow-cloudrun 匯入 `cad_flow/test/fixtures/K9.dxf` 到公司 demo，長度 1000」。

要做完整測試，貼上 `docs/PROMPT-cloudrun-mcp-full-test.md` 的提示詞即可。

🤖 Generated with [Claude Code](https://claude.com/claude-code)
