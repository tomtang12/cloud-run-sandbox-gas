# 在 Claude Code 使用 cad-flow MCP（`.mcp.json`）

repo 根目錄的 `.mcp.json` 定義了兩個 MCP server。在這個專案開啟 Claude Code，就能直接用 `cadflow_*` 工具：匯入 DWG／DXF、驗證、審核、讀寫分層設定，以及把 dsd 組件轉成配方。

## 1. 兩個 server

| 名稱 | 模式 | 適合 | 需要 |
|---|---|---|---|
| `cad-flow` | **本機**：整個服務在 MCP 行程內執行（XState + JSCAD + 規則），狀態存在 `cad_flow/.cadflow-store/`（已 gitignore） | 開發、試規則、匯入 repo 裡的圖 | 只要 `cd cad_flow && npm ci` |
| `cad-flow-cloudrun` | **代理**：把每個訊息轉送到 Cloud Run 的 `/mcp`，自動帶 ID token | 操作正式環境（多公司、角色檢查） | 環境變數 `CAD_FLOW_URL`，以及 `gcloud auth login` |

兩個 server 都執行 `node cad_flow/src/mcp-stdio.mjs`，差別只在環境變數：

```json
{
  "mcpServers": {
    "cad-flow":          { "type": "stdio", "command": "node", "args": ["cad_flow/src/mcp-stdio.mjs"],
                           "env": { "CAD_USER": "${CAD_USER:-dev@local}" } },
    "cad-flow-cloudrun": { "type": "stdio", "command": "node", "args": ["cad_flow/src/mcp-stdio.mjs"],
                           "env": { "CAD_FLOW_URL": "${CAD_FLOW_URL:-https://cad-flow-mlpg3qgwna-de.a.run.app}" } }
  }
}
```

設計上的考量：

- **為什麼用 stdio，而不是直接寫 `"type": "http"`？** Cloud Run 服務是私有的，需要 Google ID token，而 token 每小時就會過期。用 http 型別只能寫死 header，過期就失效。stdio 代理會自己執行 `gcloud auth print-identity-token`，並每 45 分鐘更新一次。
- **每個 `${VAR}` 都有預設值。** Claude Code 遇到沒有預設值又沒設定的變數，會整個 `.mcp.json` 都讀不進來。
- **預設網址就是正式的 Cloud Run 服務**（`cad-flow-mlpg3qgwna-de`）。只要 `gcloud auth login` 就能用；要連其他環境，再用 `CAD_FLOW_URL` 覆蓋。
- **沒有 gcloud、沒有登入，或網址是 `REPLACE` 佔位值時**，`cad-flow-cloudrun` 仍會正常啟動，但不提供任何工具，並在說明裡寫出原因與修正方法。這樣 Claude Code 不會只顯示「連線失敗」。

## 2. 使用步驟

```bash
cd cad_flow && npm ci && cd ..
claude                       # 在 repo 根目錄啟動
```

第一次啟動時，Claude Code 會詢問是否信任 `.mcp.json` 裡的 server（專案層 server 必須由使用者核准），選擇核准即可。之後可以用 `/mcp` 查看狀態。

指令列檢查：

```bash
claude mcp list              # 應看到 cad-flow / cad-flow-cloudrun
claude mcp get cad-flow      # Scope: Project config (shared via .mcp.json)
```

連到 Cloud Run 時：

```bash
gcloud auth login
export CAD_FLOW_URL=$(gcloud run services describe cad-flow --region asia-east1 --format 'value(status.url)')
claude
```

Windows PowerShell 要改用 `$env:CAD_FLOW_URL="https://..."`。你的 Google 帳號需要兩種權限：Cloud Run 的 `roles/run.invoker`，以及在公司裡的角色。

## 3. 範例提示

- 「用 cad-flow 匯入 `cad_flow/test/fixtures/K9.dxf`，公司 demo，長度 1000」
- 「把 dsd 的 K9_2F2S 組件轉成 acme 公司的配方，先預覽」：Claude 會先用 `dsd_assembly_get` 取得組件，再呼叫 `cadflow_recipe_from_dsd`，參數帶 `preview:true`
- 「acme 的零件 K1 改成旋轉 90 度」：Claude 會依序呼叫 `cadflow_config_get` 取得 version，再呼叫 `cadflow_config_set`，參數帶 `preview:true`，確認無誤後才帶 version 寫入

本機 MCP 額外支援一件事：`cadflow_job_run` 的 `sources` 可以直接給檔案路徑，例如 `{ "path": "相對專案的路徑.dwg" }`。MCP 會讀取檔案並轉成 base64 再送出，代理模式也一樣。

## 4. 環境變數

| 變數 | 模式 | 預設 | 說明 |
|---|---|---|---|
| `CAD_USER` | 本機 | `dev@local` | 記錄為審核者的身分（本機不檢查角色） |
| `STORE_URL` | 本機 | `file://<cad_flow>/.cadflow-store` | 也可以設成 `gs://bucket/prefix`，直接操作 GCS（需要 ADC 權限） |
| `CONFIG_TTL_MS` | 本機 | 10000 | 設定快取時間 |
| `CADCRAFT_PKG` | 本機 | `vendor/cadcraft` | 要匯入 `.dwg` 時需要；DXF 不需要 |
| `CAD_FLOW_URL` | 代理 | — | 服務網址；有設定就進入代理模式 |
| `CAD_FLOW_TOKEN` | 代理 | — | 固定 token。沒有設定時使用 `gcloud auth print-identity-token` |

## 5. 測試結果

`test/mcp-stdio.test.js` 共 5 項，全部通過：

| 測試 | 驗證內容 |
|---|---|
| `.mcp.json` 有效 | 兩個 server 都指向存在的入口檔；每個 `${VAR}` 都有預設值 |
| 本機模式 | 以 Claude Code 的方式啟動（工作目錄是 repo 根目錄，用 stdio 溝通）：<br>• initialize、14 個工具<br>• 用路徑匯入 K1 → pass；K11 → 等待審核 → APPROVE，審核者為 `CAD_USER`<br>• 零件庫有 K1、K11<br>• 找不到檔案 → 工具錯誤 `E_INPUT_SCHEMA`<br>• JSON 格式錯誤 → -32700<br>• **stdout 每一行都是 JSON-RPC**，沒有夾雜任何日誌 |
| 預設網址 | 正常啟動、0 個工具、說明提示要設定 `CAD_FLOW_URL` |
| 代理模式 | 連到真的 server（`AUTH_MODE=iam`）：<br>• member 執行工作 → done／pass<br>• member 寫入設定 → `E_FORBIDDEN`<br>• 外部使用者 → `E_FORBIDDEN`<br>• token 只取一次就快取<br>• 取不到 token → 可讀的工具錯誤 `E_UNAUTHENTICATED` |
| `expandPaths` | 只展開 `cadflow_job_run` 裡含 `path` 的來源，不修改原本的輸入 |

**用真的 Claude Code 2.1.346 實測**：在 repo 根目錄執行 `claude -p … --mcp-config .mcp.json --strict-mcp-config`，Claude 依序呼叫了三個工具：

1. `cadflow_app_info`：auth 為 `none`，store 是本機目錄。
2. `cadflow_job_run`（`path: cad_flow/test/fixtures/K9.dxf`）：done，**pass**。面積 283.81 mm²（與圖面相差 0.0107 %），32 × 32 mm，2 個中空，0.766 kg/m。
3. `cadflow_parts_list`：demo 公司有 K9。

`claude mcp list` 能看到兩個專案層 server，狀態是「Pending approval」。這是正常的：專案層 server 第一次使用前，要由使用者在互動模式中核准。

另外，`test/mcp-stdio.test.js` 也測試「有網址但沒有 gcloud」的情況：server 正常啟動、0 個工具、說明提示 `gcloud auth login`。

整體測試：Node 132 項，有 CadCraft 時全部通過；沒有 CadCraft 時 129 項通過、3 項略過。

## 6. 完整讀寫測試（14 個工具，含 Cloud Run）

- **腳本**：`node cad_flow/tools/mcp-fullflow.mjs`。用 Claude Code 的方式啟動 MCP server，共 43 項檢查、14/14 個工具。設定 `CAD_FLOW_URL`、`CAD_FLOW_TOKEN` 就會對 Cloud Run 執行。`test/mcp-fullflow.test.js` 在 CI 裡跑本機和代理（IAM）兩種模式。
- **給 AI 的提示詞**：`docs/PROMPT-cloudrun-mcp-full-test.md`。可以直接貼給 Claude Code，讓它只用 `cad-flow-cloudrun` 把雲端的每個功能讀寫一遍，最後寫出報告。
- **PR 報告**：`docs/PR-cloudrun-mcp-server.md`。
