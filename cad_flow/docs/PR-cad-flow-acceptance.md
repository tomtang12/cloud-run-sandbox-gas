# PR：cad-flow 上線與逐項驗收（DWG／DXF → 3D → 2D 驗證，Cloud Run）

- **分支**：`feat/cad-flow-xstate-gcs` → `master`
- **驗收版本**：`2ef7790`，在隔離的 `git worktree` 裡從 `npm ci` 開始測
- **線上版本**：`cad-flow-v0.2.2`（`50dd8e7`），**還不含**本次的 413 修正

## 結論

**功能檢查全部通過，可以開 PR 審閱。** 驗收中找到 1 個 bug，已修好並加上測試。

合併或對外使用前，還有兩件事沒有完成：

1. **正式 Cloud Run 還沒有跑過完整的 43 項 MCP 讀寫。** 線上只跑過部署時的 16 項 smoke test（v0.2.2，16/16）。
2. **PR 用的 CI（`cad-flow.yml`）從來沒有在 GitHub 上跑過。** 開 PR 就會第一次執行，包括 Docker 映像檔的測試。

## 這個 PR 帶來什麼

| 功能 | 說明 |
|---|---|
| 圖面匯入與驗證 | DWG／DXF → JSCAD 3D → 從實體反求 2D，再與原圖比對，判定 pass／review／fail |
| 三種匯入模式 | 單一零件、一張圖多個零件、多張圖組成一個產品（含 BOM 和總重） |
| 人工審核 | 有疑慮的圖會暫停，可以由另一個服務 instance 核准或退回 |
| 多公司 | 資料、快取、零件庫、設定互相隔離；四種角色 |
| 分層設定 | 預設 → 全域 → 公司 → 配方 → 零件，寫入有樂觀鎖 |
| 使用介面 | HTTP API、MCP（14 個工具）、Google Apps Script、Prefect 批次 |
| 自動部署 | 推 tag → 測試 → canary → smoke test → 切換流量 |

## 逐步驗收結果

| 步驟 | 檢查內容 | 結果 |
|---|---|---|
| 1. 乾淨安裝 | 隔離 worktree 執行 `npm ci` | 成功 |
| 2. 核心功能 | Node 測試，含真實 DWG 引擎 | **133/133** |
| 3. 沒有 DWG 引擎時 | Node 測試，CI 模式 | 130 通過、3 略過、0 失敗 |
| 4. HTTP 與權限 | 26 個路由 × 6 種身分 | **156/156** |
| 5. 隔離、限制、重啟 | 跨公司讀取、路徑穿越、大小上限、重啟後審核、同時核准 | **21/21** |
| 6. MCP | 14 個工具的讀寫，本機與代理（IAM）兩種模式 | **43/43 × 2** |
| 7. 部署後檢查腳本 | `smoke.sh` 對本機 server | 15/15 |
| 8. Google Apps Script | `CadImport.js` 的 6 個公開函式 | 9/9 |
| 9. Prefect 批次 | pytest，含連到真實 node 服務的端對端測試 | 10/10 |
| 10. 真實型錄圖 | `Kbase.dwg`，一張圖 62 個零件 | 52 通過、4 待審核、6 拒絕（與預期相同） |
| 11. workflow | actionlint | 0 錯誤 |
| 12. 線上服務 | 不帶 token 呼叫 4 個路徑 | 全部 403，服務確實是私有的 |

第 10 步的 6 個拒絕是設計行為：圖形有歧義時寧可拒絕，也不猜。

步驟 4、5、8 是這次新寫的檢查，之前沒有這樣逐項驗過。其中 GAS 原本完全沒有自動測試。

### Node 測試涵蓋範圍（133 項）

| 測試檔 | 項數 | 驗證內容 |
|---|---:|---|
| `verify` | 27 | 驗證規則與每個門檻的邊界值 |
| `runner` | 18 | 完整工作流程、公司隔離、快取、GCS 中斷重試、同時核准 |
| `machine` | 13 | XState 流程、平行處理、部分失敗、暫停與恢復 |
| `jscad` | 10 | 3D 建模與 2D 反求的精度 |
| `assembly` | 9 | 組件、BOM、干涉、62 個零件的型錄圖 |
| `config` | 9 | 分層設定、優先順序、樂觀鎖 |
| `store` | 8 | 記憶體、檔案、GCS 三種儲存的行為一致 |
| `server` | 8 | HTTP、角色、錯誤碼 |
| `placement` | 7 | dsd 配方、3D 擺放 |
| `mcp-stdio` | 6 | Claude Code 使用的 MCP 入口 |
| `deploy-workflow` | 4 | 部署步驟與順序 |
| `setup-script` | 4 | GCP 一次性設定 |
| `dwg` | 3 | 真實 DWG 轉換 |
| `smoke-script` | 3 | 部署後檢查，包含該失敗時要失敗 |
| `mcp-fullflow` | 2 | MCP 完整讀寫 |
| `verify-tools` | 2 | 路由 × 角色、GAS（新增） |

### 角色權限（實測）

| 操作 | 外人 | member | reviewer | admin | platform |
|---|:-:|:-:|:-:|:-:|:-:|
| 讀公司資料、匯入圖面、預覽設定 | ✘ | ✔ | ✔ | ✔ | ✔ |
| 核准／退回 | ✘ | ✘ | ✔ | ✔ | ✔ |
| 寫入公司設定、配方 | ✘ | ✘ | ✘ | ✔ | ✔ |
| 寫入全域設定、公司成員 | ✘ | ✘ | ✘ | ✘ | ✔ |
| 讀取、預覽全域設定 | ✔ | ✔ | ✔ | ✔ | ✔ |

沒有 token 時，除了 `/health` 以外全部是 401。「外人」是已登入、但不屬於該公司的人；他們可以讀全域設定，這是目前的設計。

## 找到並修好的 bug

**檔案超過大小上限時，伺服器直接斷線，沒有回 413。**

- **影響**：用戶端只看到 `ECONNRESET`。Prefect 會當成暫時性網路錯誤，重試一個不可能成功的請求。在 Cloud Run 上，Google 自己也有 32 MiB 的請求上限，所以線上較少遇到；本機、Docker 和阿里雲 FC 比較會碰到。
- **原因**：`readBody()` 一超過上限就呼叫 `req.destroy()`，413 還沒送出，連線就沒了。
- **修正**：丟棄多餘的內容，但保持連線，把 413 `E_TOO_LARGE` 送回去（`src/server.mjs`）。
- **驗證**：修正前失敗，修正後連續 6 次都回 413；已加入 `test/verify-tools.test.js`。

另外更正文件：之前寫的「132 項測試」多算了 1 項，因為 `node --test` 不帶檔名時會把 `test/helpers.js` 也算進去。當時正確是 131 項，現在加 2 項成為 133 項。

## 還沒驗證的部分

| 項目 | 原因 | 怎麼補 |
|---|---|---|
| 正式 Cloud Run 的完整 MCP 讀寫 | 這台電腦沒有可用的 gcloud，拿不到 token | 見下方「下一步」 |
| Claude Code 的 `cad-flow-cloudrun` | 同上，目前顯示 0 個工具 | 安裝並登入 gcloud |
| Docker 映像檔（新 commit） | 這台電腦沒有 Docker | 開 PR 後由 CI 執行；v0.2.2 的映像檔已在 GitHub 建置並上線 |
| 真正的 Apps Script 環境 | 這次用模擬的 Google 服務，HTTP 是真的 | 在 GAS 編輯器執行 `cadHealth()` |
| 阿里雲 FC | 沒有部署過 | 要用時再測 |

本機的 IAM 測試用的是測試金鑰簽的 token。從 v0.2.3 起，cad-flow 會自己驗證 ID token 的 Google 簽章、issuer、audience 和期限（`X-Cad-Id-Token` 標頭），不再相信 Cloud Run 轉來的 `Authorization` 內容。

## 已知問題（不影響合併）

1. `npm audit`：5 個 moderate，都來自 `@google-cloud/storage` 間接使用的 `uuid`。修正要升級到 9.x，屬於不相容升級，建議另開 PR。
2. 實際圖檔上限約 24 MB，不是 32 MB，因為 base64 會讓檔案變大約三分之一。MCP 端仍允許讀取到 32 MB。這是從程式碼推算的，沒有實測。
3. `cadflow_job_run` 的參數說明沒有列出必填欄位（`jobId`、`length`、`sources`），AI 第一次呼叫容易出錯。
4. 工作結果的 `versions.verifyRules` 不反映零件層的規則覆寫，追溯時要看 `configSetHash`。
5. 使用配方時仍必須填 `length`，但實際上用不到。
6. v0.2.0、v0.2.1 的公開部署日誌仍含管理員 email，需由擁有者決定是否刪除。

## 下一步的做法比較

要補上正式 Cloud Run 的 43 項檢查，有三種做法：

| 做法 | 優點 | 缺點 |
|---|---|---|
| **A. 加進部署 workflow（建議）** | 不用在任何電腦裝 gcloud；每次部署都自動檢查 | 每次會在正式 bucket 的 `mcp-e2e` 留下測試資料 |
| B. 在 Cloud Shell 跑一次 | 不用改程式，馬上可以做 | 只驗證一次，下次部署要再手動跑 |
| C. 在本機安裝 gcloud | Claude Code 可以直接操作雲端 | 每台電腦都要裝和登入 |

建議順序：開 PR 讓 CI 跑第一次 → 做法 A → 合併 → 推 `cad-flow-v0.2.3`，讓 413 修正上線。

**關於 worktree + Aider**：worktree 很適合拿來驗收，這次就是這樣做，已寫在下面。Aider 這次用不到，因為剩下的工作主要是登入與部署，不是改程式。

## 自己重跑一次

```bash
git worktree add --detach ../cad-flow-verify feat/cad-flow-xstate-gcs
cd ../cad-flow-verify/cad_flow && npm ci
npm test                          # 133 項；沒有 CadCraft 時略過 3 項
node tools/verify-routes.mjs      # 路由 × 角色
node tools/verify-gas.mjs         # Google Apps Script
node tools/mcp-fullflow.mjs       # MCP 14 個工具
cd - && git worktree remove ../cad-flow-verify
```

完整紀錄在 `docs/runs/acceptance-2ef7790/`。

## 審閱清單

- [ ] `cad-flow.yml` 在 GitHub 上通過（第一次執行）
- [ ] `src/server.mjs`：超過上限時回 413
- [ ] 同意「已登入的外人可以讀全域設定」這個設計
- [ ] 決定用哪種做法補上正式 Cloud Run 的 43 項檢查
- [ ] 合併後推 `cad-flow-v0.2.3`

🤖 Generated with [Claude Code](https://claude.com/claude-code)
