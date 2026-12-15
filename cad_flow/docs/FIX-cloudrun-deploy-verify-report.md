# Cloud Run 自動部署：問題診斷、修正與全功能驗證報告

- **日期**：2026-12-15
- **專案**：`copper-index-479621-h9`，區域 `asia-east1`
- **服務**：`cad-flow`，網址 <https://cad-flow-mlpg3qgwna-de.a.run.app>（私有，呼叫時需要 Google ID token）
- **分支**：`feat/cad-flow-xstate-gcs`
- **最終狀態**：✅ `cad-flow-v0.2.2` 部署成功。雲端 smoke test 16 項全部通過，100 % 流量在新版本 `cad-flow-r3-1-50dd8e7`

---

## 1. 摘要

| # | 問題 | 嚴重度 | 狀態 |
|---|---|---|---|
| 1 | Cloud Run 保留了結尾是 `z` 的網址路徑，`/healthz` 被 Google 直接回 404，部署 workflow 的 smoke test 因此失敗，流量沒有切換 | 🔴 部署無法完成 | ✅ 已修（v0.2.1） |
| 2 | 同一個原因，**GAS 的 `cadHealth()`** 在 Cloud Run 上也永遠回 404（你的回報裡沒提到，是我全面搜尋時找到的） | 🟠 功能失效 | ✅ 已修 |
| 3 | **你的 email 以明文出現在公開 repo 的部署日誌裡**：`CAD_PLATFORM_ADMINS` 存成 Variable，GitHub 不會遮蔽 Variable 的值 | 🟠 隱私外洩 | ✅ 已修（v0.2.2）；**舊的日誌需要你決定是否刪除**（見第 7 節） |
| 4 | `actions/checkout@v4`、`setup-node@v4` 跑在已淘汰的 Node 20 上，每次執行都有警告 | 🟡 警告 | ✅ 已升級 |
| 5 | 原本的 smoke test 只測 `/healthz` 和一個 DXF，無法確認部署後的服務真的全部能用 | 🟡 驗證不足 | ✅ 改成 16 項檢查，涵蓋所有主要功能 |

三次部署的結果：

| tag | GitHub run | 結果 | 說明 |
|---|---|---|---|
| `cad-flow-v0.2.0` | 49483454491 | ❌ 失敗 | 第一次部署，建立了服務；smoke test 在 `/healthz` 拿到 404 |
| `cad-flow-v0.2.1` | 49486054200 | ✅ 成功 | 修正 `/health` 並擴充 smoke test；canary → 16 項全過 → 切換 100 % 流量 |
| `cad-flow-v0.2.2` | 49487821254 | ✅ 成功 | 管理員名單改從 secret 讀取、升級 action；日誌裡已經沒有 email |

---

## 2. 問題 1：`/healthz` 在 Cloud Run 上回 404

### 2.1 症狀

GitHub run 49483454491 的各步驟結果（從 GitHub API 取得）：

```
cloudrun  ③ auth@v3 ✔  ⑥ Build and push image ✔  ⑧ deploy-cloudrun ✔  ⑨ Resolve URLs ✔  ⑩ ID token ✔
          ⑪ Smoke test ✘   ⑫ Shift 100 % traffic ⏭ skipped
```

image 建置、WIF 登入、部署都成功，只有 smoke test 的第一個請求 `curl $CANARY_URL/healthz` 得到 404。

### 2.2 根本原因

Cloud Run 保留了**結尾是 `z` 的網址路徑**（例如 `/healthz`、`/readyz`、`/livez`）。這類請求不會送進容器，而是由 Google 前端直接回一個 HTML 格式的 404。你在 Cloud Shell 的實測也證實了這一點：

| 路徑 | 結果 | 代表的意思 |
|---|---|---|
| `/healthz` | 404，Google 的 HTML 錯誤頁 | 請求沒有送到程式 |
| `/health`、`/healthz/`、`/v1/companies` | 401 | 請求有送到服務，只是因為沒帶 token 被拒絕，這是正常的 |

本機、Docker 和阿里雲 FC 都沒有這個限制，所以之前的單元測試和 Docker smoke test 都沒有抓到。

### 2.3 修正

| 檔案 | 修改 |
|---|---|
| `cad_flow/src/server.mjs` | 新增 `GET /health`。`/healthz` 保留給本機和 FC 使用，兩者回傳相同內容，也都不需要 token |
| `gas/CadImport.js` | `cadHealth()` 改呼叫 `/health`（**問題 2**） |
| `.github/workflows/cad-flow-deploy.yml` | smoke test 改用新的 `tools/smoke.sh`（第 4 節） |
| `.github/workflows/cad-flow.yml` | Docker smoke test 改用 `/health` 和 `tools/smoke.sh`（DXF only） |
| `cad_flow/orchestrator/tests/test_e2e_real_service.py` | 等待服務啟動時改查 `/health` |
| `cad_flow/deploy.sh` | 部署完成後提示的 curl 指令改成 `/health` |
| `cad_flow/README.md`、`docs/DEPLOY-*.md` | 路由表與範例改用 `/health`，並說明原因 |

**防止再犯**：新增測試 `no client calls a path ending in "z"`，掃描兩個 workflow、`smoke.sh`、`deploy.sh`、GAS、Python 編排、MCP stdio。只要有任何呼叫端打 `/healthz`、`/readyz` 或 `/livez`，測試就會失敗。這個正則先用 4 種寫法驗證過確實抓得到：`"$URL/healthz"`、`"/healthz"`、`f"{url}/healthz"`、`${URL}/healthz`。

---

## 3. 問題 3：email 出現在公開的部署日誌

### 3.1 怎麼發現的

v0.2.1 成功後，我下載了 cloudrun job 的完整日誌，想把雲端實際的 smoke 數字寫進報告。結果在 `deploy-cloudrun` 印出的 gcloud 指令裡看到：

```
--update-env-vars ^,^STORE_URL=...,AUTH_MODE=iam,PLATFORM_ADMINS=***;<你的 email 明文>
```

部署帳號（secret）被遮成 `***`，但 `CAD_PLATFORM_ADMINS` 是 **Variable**，GitHub 不會遮蔽它的值；而這個 repo 是**公開的**，任何人都看得到。完整日誌裡有 2 行包含這個 email。

### 3.2 修正

| 項目 | 修改 |
|---|---|
| workflow | 改讀 `${{ secrets.CAD_PLATFORM_ADMINS }}`。如果 Variable 還在，會顯示一個 warning 提醒搬移，**warning 本身不會印出值** |
| 設定腳本 `setup-github-cloudrun.sh` | 改用 `gh secret set CAD_PLATFORM_ADMINS`，並刪除舊的 Variable |
| 你的 repo 設定 | **我已經幫你搬好**：讀出 Variable，用 repo 的公開金鑰加密（libsodium sealed box，GitHub 規定的格式）後寫成 Secret（HTTP 201，`updated_at 2026-12-15T07:19:53Z`），再刪除 Variable（HTTP 204）。過程中只印出「1 個地址」，email 本身沒有出現在任何指令或輸出裡 |
| 測試 | `setup-script.test.js`：要求 `gh secret set`、`gh variable delete`，且不能有 `gh variable set CAD_PLATFORM_ADMINS`。`deploy-workflow.test.js`：workflow 裡不能出現 `${{ vars.CAD_PLATFORM_ADMINS }}` |

### 3.3 驗證

v0.2.2 的部署日誌：`PLATFORM_ADMINS=***;***`，**找不到任何 email**（0 行）。warning 步驟因為 Variable 已經刪除，所以是 skipped。

---

## 4. 新的部署後檢查：`cad_flow/tools/smoke.sh`

原本的 smoke test 只是一段寫在 workflow 裡的 curl。現在改成獨立腳本，**同一支腳本可以在三個地方執行**：

1. Cloud Run 部署 workflow：對 canary 執行，帶 ID token，`SMOKE_DWG=1`，`EXPECT_PRIVATE=1`
2. PR CI 的 Docker 測試：對容器執行，`SMOKE_DWG=0`
3. 單元測試：對本機真實的 server 程序執行，使用與 Cloud Run 相同的 `AUTH_MODE=iam` 身分處理

| # | 檢查項目 | 失敗時代表什麼 |
|---|---|---|
| 1 | **服務是私有的**：不帶 token 要被 Cloud Run 拒絕（401 或 403） | 服務被誤設成公開 |
| 2 | `GET /health` 回 200，`ok:true`，DWG 引擎是 `cadcraft` | 服務沒有啟動，或 image 裡沒有 CadCraft |
| 3 | 以平台管理員身分 `PUT` 與 `GET` 公司 `gh-smoke` | IAM 身分解析或 PLATFORM_ADMINS 設定錯誤 |
| 4 | 匯入 `K1.dxf`，必須 pass，並回傳 kg/m 和面積 | 匯入或驗證流程有問題 |
| 5 | 透過 CadCraft 匯入**真實的 `K1.dwg`**，必須 pass | DWG 引擎無法使用 |
| 6 | `GET job`，狀態歷程必須到 `done` | 狀態機或 GCS 寫入有問題 |
| 7 | 下載產出的 `section.projection.svg`，content-type 必須是 `image/svg+xml` | 產出檔案的儲存或下載有問題 |
| 8 | 零件庫 `GET parts`、`GET parts/K1`、`GET assemblies` | 零件庫有問題 |
| 9 | 設定：`config/resolve`、`config/part` 列表、`PUT ?preview=1`（只預覽，不寫入） | 分層設定有問題 |
| 10 | MCP：`initialize`、`tools/list`（14 個工具）、`cadflow_app_info`、`cadflow_parts_list` | `/mcp` 端點有問題 |
| 11 | 錯誤對應：不存在的工作回 404，不合法的公司 id 回 400，而不是 500 | 錯誤處理有問題 |

失敗時會印出 `FAIL <哪一項>: HTTP <碼>`，以及回應內容的前 2000 字，方便直接從 Actions 日誌除錯。同一個 run 按 Re-run 時，工作 id 相同、輸入相同，會直接拿到快取結果，所以可以安全地重跑。

---

## 5. 雲端實際結果（v0.2.2，run 49487821254）

```
cad-flow smoke: https://canary---cad-flow-mlpg3qgwna-de.a.run.app (company gh-smoke, run 49487821254-1, dwg 1)
  ok   private: no token -> 403
  ok   GET /health: app 0.1.0, dwg engine cadcraft
  ok   company gh-smoke created / read
  ok   job K1.dxf: pass, 0.706954 kg/m, area 261.903613 mm2
  ok   job K1.dwg (CadCraft): pass, from dwg
  ok   GET job: processing>assembling>persisting>done
  ok   artifact section.projection.svg (5652 bytes)
  ok   library: parts K1, K1 latest pass
  ok   assemblies list
  ok   config resolve: configSetHash d5a273324596dfa0, rules a57a75c58b242bed
  ok   config preview (nothing written)
  ok   MCP initialize: cad-flow 0.1.0
  ok   MCP tools/list: 14 tools
  ok   MCP cadflow_app_info: auth iam, store gs://copper-index-479621-h9-cad-flow/cad-flow
  ok   MCP cadflow_parts_list: K1 present
  ok   errors: unknown job 404, bad company id 400
cad-flow smoke: all 16 checks passed

Traffic:
  100% cad-flow-r3-1-50dd8e7
         canary: https://canary---cad-flow-mlpg3qgwna-de.a.run.app
deployed: https://cad-flow-mlpg3qgwna-de.a.run.app
  (asia-east1-docker.pkg.dev/copper-index-479621-h9/cad-flow/cad-flow:cad-flow-v0.2.2-50dd8e7, revision cad-flow-r3-1-50dd8e7)
```

由此確認：

- **K1 雲端與本機結果完全一致**：0.706954 kg/m，面積 261.903613 mm²，與本機測試相同。
- **資料寫進真正的 GCS**：store 是 `gs://copper-index-479621-h9-cad-flow/cad-flow`，不是記憶體。
- **DWG 引擎在容器裡可以用**：K1.dwg 經 CadCraft 轉換後通過。
- **服務維持私有**：沒帶 token 的請求被 Cloud Run 回 403。
- **canary 機制正常**：
  - 用服務網址當 audience 取得的 ID token，可以呼叫 `canary---` tag 網址。上一份報告第 7.4 節列為「只有真實部署才能驗證」的項目，這次已驗證。
  - 部署 action 的 `url` 輸出就是 canary 網址。
  - 流量只切到測過的那個 revision。

### 5.1 GitHub Actions 執行時間

| run | test job | cloudrun job | 建置並推送 image | deploy-cloudrun | smoke |
|---|---|---|---|---|---|
| v0.2.0 | 17 s | 71 s | 23 s | 26 s | 失敗 |
| v0.2.1 | 29 s | 85 s | 23 s | 23 s | 14 s |
| v0.2.2 | 15 s | 91 s | 28 s | 27 s | 11 s |

從推送 tag 到上線約 **2 分鐘**。GitHub 上的 test job 也確認跑了完整測試：`# tests 128 / pass 128 / fail 0 / skipped 0`，CadCraft DWG 測試沒有略過。

---

## 6. 本機驗證

| 套件 | 環境 | 項目 | 通過 | 失敗 | 略過 |
|---|---|---|---|---|---|
| Node `npm test` | 有 CadCraft | 128 | **128** | 0 | 0 |
| Node `npm test` | CI 模式（沒有 CadCraft） | 128 | 125 | 0 | 3（真實 DWG） |
| `deploy-workflow.test.js` + `smoke-script.test.js` | — | 7 | **7** | 0 | 0 |
| `setup-script.test.js` | — | 4 | **4** | 0 | 0 |
| pytest（Prefect 編排，含 e2e） | — | 10 | **10** | 0 | 0 |
| actionlint 1.7.7 | 2 個 workflow | — | 0 錯誤 | | |

Node 測試從 125 增加到 128：
- 新增 `smoke-script.test.js` 共 3 項：
  1. 對正常的服務，16 項全部通過；同一個 run id 重跑也通過。
  2. 各種異常都要明確失敗：非管理員得到 403，沒帶 token 得到 401，服務被設成公開，缺少 DWG 引擎，網址連不上。
  3. 沒有任何呼叫端使用結尾是 z 的路徑。
- `server.test.js` 加入 `/health` 與 `/healthz` 回應相同、`/healthzz` 回 404 的檢查。

**smoke.sh 也確認過不會假通過**：
- 對沒有 CadCraft 的 server 執行時，正確停在 `FAIL DWG engine missing in the image (dwg=missing)`。
- 有 CadCraft 時，本機 16 項中的 15 項通過（不含私有檢查），數字與雲端一致。

---

## 7. 需要你決定或處理的事

| # | 事項 | 原因 | 做法 |
|---|---|---|---|
| 1 | **刪除兩個舊執行紀錄的日誌** | run 49483454491（v0.2.0）和 49486054200（v0.2.1）的日誌裡有你的 email 明文，repo 是公開的。刪除無法復原，所以我沒有直接刪 | 在 Cloud Shell 執行：`gh run delete 49483454491 -R tomtang12/cloud-run-sandbox-gas` 和 `gh run delete 49486054200 -R tomtang12/cloud-run-sandbox-gas`。或者告訴我，我幫你刪 |
| 2 | 開 PR | `cad-flow.yml`（PR 測試 + Docker smoke）不在 master 上，所以還沒在 GitHub 上跑過；開 PR 後會第一次執行。本機已用 actionlint 和 smoke 腳本驗證過 | 用 `cad_flow/docs/PR-cad-flow-multi-company-config.md` 的內容開 PR，或告訴我幫你開 |
| 3 | 在本機試用 MCP `cad-flow-cloudrun` | 需要在這台電腦安裝 gcloud 並登入，才能取得 ID token | 設定 `CAD_FLOW_URL=https://cad-flow-mlpg3qgwna-de.a.run.app`，執行 `gcloud auth login` 後重新啟動 Claude Code |

**之後的部署方式**：

```bash
git tag cad-flow-v0.2.3 && git push origin cad-flow-v0.2.3
```

推送後約 2 分鐘：
- **smoke test 16 項通過**：自動切換到新版本。
- **任何一項失敗**：舊版繼續服務，可以從日誌看到是哪一項失敗。

---

## 8. Commit 與 tag

| commit | 內容 | tag | 部署 |
|---|---|---|---|
| `9335c43` | 新增 `/health`、smoke.sh、GAS 修正與新測試 | `cad-flow-v0.2.1` | ✅ |
| `50dd8e7` | 管理員名單改用 secret、Node 24 版 action、文件 | `cad-flow-v0.2.2` | ✅ 目前上線中 |
| （本報告） | 報告與執行紀錄 | — | 只改文件，不需要部署 |

本次修改的檔案：
- **程式**：`src/server.mjs`、`gas/CadImport.js`
- **腳本**：`tools/smoke.sh`（新增）、`setup-github-cloudrun.sh`、`deploy.sh`
- **workflow**：`.github/workflows/cad-flow-deploy.yml`、`cad-flow.yml`
- **測試**：`test/smoke-script.test.js`（新增）、`test/server.test.js`、`test/deploy-workflow.test.js`、`test/setup-script.test.js`、`orchestrator/tests/test_e2e_real_service.py`
- **文件**：README、`docs/DEPLOY-*.md`、本報告、`docs/runs/*`

你未追蹤的 `.github/workflows/ci.yml`、`deploy.yml` 和兩個對話紀錄檔都沒有動。
