# GitHub Actions 自動部署到 Cloud Run：改用 `google-github-actions/deploy-cloudrun@v3`

- **日期**：2026-12-14
- **分支**：`feat/cad-flow-xstate-gcs`
- **參考**：<https://github.com/google-github-actions/deploy-cloudrun>（README 與 `action.yml`、`src/main.ts`）
- **修改的 workflow**：`.github/workflows/cad-flow-deploy.yml`，只動 `cloudrun` job；`test` 和 `fc` job 沒有改
- **新增測試**：`cad_flow/test/deploy-workflow.test.js`（4 項）

---

## 1. 一句話說明

推送 `cad-flow-v*` tag（或手動 Run workflow）之後，流程如下：
1. 跑完整測試，DWG 測試也會跑。
2. 建置 Docker image。
3. **用 Google 官方的 `deploy-cloudrun@v3`** 部署一個不接流量的 canary revision。
4. 用 ID token 對 canary 做 smoke test：K1.dxf 必須通過。
5. 通過後才把 100 % 流量切到**剛剛測過的那個 revision**。

整個過程 GitHub 不保存任何 GCP 金鑰，用的是 Workload Identity Federation。

## 2. 改了什麼

| 項目 | 之前 | 現在 | 原因 |
|---|---|---|---|
| 登入 GCP | `google-github-actions/auth@v2` | `auth@v3` | 跟 deploy-cloudrun README 使用的版本一致 |
| gcloud | `setup-gcloud@v2` | `setup-gcloud@v3` | 官方最新主版本 |
| 部署 | 自己寫的 `gcloud run deploy …` shell | **`google-github-actions/deploy-cloudrun@v3`** | 官方維護，輸入參數有明確定義；會自動加上 `managed-by=github-actions` 和 `commit-sha` 標籤；有 `url` 輸出 |
| revision 名稱 | gcloud 自動產生（例如 `cad-flow-00007-abc`） | `cad-flow-r<執行次數>-<重試次數>-<sha 前 7 碼>`，例如 `cad-flow-r12-1-4309d04` | 看名稱就知道對應哪次執行、哪個 commit；切流量時可以指定這個確切的 revision |
| 切換流量 | `update-traffic --to-latest` | `update-traffic --to-revisions cad-flow-<suffix>=100` | `--to-latest` 可能切到其他人剛好同時部署的 revision；現在只切到 smoke test 測過的那一個 |
| 環境變數 | `--update-env-vars "A=…,B=…"` | `env_vars`（一行一個）＋`env_vars_update_strategy: merge` | 用 merge 才不會清掉在主控台手動設定的值（例如 `CONFIG_TTL_MS`） |
| 標籤 | 無 | `app=cad-flow`、`release=<suffix>`，加上 action 預設的 `managed-by`、`commit-sha` | 在主控台可以按 release 或 commit 篩選 |
| 公開或私有 | `--no-allow-unauthenticated` | **不設定** | 依官方建議，CI 不去動「允許未驗證呼叫」。新服務預設就是私有，既有服務也維持原樣 |

## 3. 完整流程

```
推送 tag cad-flow-v0.2.0 ─► test job
                              npm ci → npm pack @getcadcraft/mcp@0.13.0 → npm test（125 項，DWG 不略過）
                              │
                              ▼
                            cloudrun job（environment: production，可以設定需要人工核准）
  ① checkout
  ② auth@v3                  用 WIF 換成 gh-deployer 服務帳號的短期憑證
  ③ setup-gcloud@v3
  ④ 取得 CadCraft            DWG 引擎打包進 image
  ⑤ docker build/push        asia-east1-docker.pkg.dev/<專案>/cad-flow/cad-flow:<tag>-<sha7>
  ⑥ 判斷是不是第一次部署     gcloud run services describe cad-flow
        ├ 服務已存在 → no_traffic=true，tag=canary，FIRST_DEPLOY=0
        └ 服務不存在 → no_traffic=false，不加 tag，FIRST_DEPLOY=1
           （gcloud 規定 --no-traffic 和 --tag 只能用在已存在的服務上）
  ⑦ deploy-cloudrun@v3       新 revision cad-flow-<suffix>，套用 image、環境變數、標籤、flags
  ⑧ 取得網址                 SVC_URL；CANARY_URL = https://canary---<服務網域>（第一次部署時等於 SVC_URL）
  ⑨ auth@v3（id_token）      取得以服務網址為 audience 的 ID token，內含 email
  ⑩ smoke test               bash cad_flow/tools/smoke.sh：服務必須是私有、/health、DXF 與 DWG 匯入、產出檔案、零件庫、設定、MCP、錯誤對應（詳見第 10 節）
  ⑪ 切換流量                 只在 FIRST_DEPLOY=0 時執行：
                              gcloud run services update-traffic --to-revisions cad-flow-<suffix>=100
  ⑫ 印出部署結果
```

**smoke test 失敗時**：第 ⑩ 步失敗，第 ⑪ 步不會執行。舊版繼續接 100 % 流量，新 revision 保留下來，可以用 canary 網址除錯。

## 4. `deploy-cloudrun@v3` 的設定

| 輸入 | 值 | 說明 |
|---|---|---|
| `service` | `cad-flow` | |
| `project_id` / `region` | `vars.GCP_PROJECT_ID` / `vars.GCP_REGION`（預設 `asia-east1`） | action 自己的預設 region 是 `us-central1`，所以這裡一定要明確指定 |
| `image` | 第 ⑤ 步推送的 image | 不用 `source:`，因為 image 裡要包含 CadCraft，這樣也能確保測試和部署用的是同一個 image |
| `no_traffic` | 第 ⑥ 步的輸出 `true` 或 `false` | action 只把字串 `true` 當成真 |
| `tag` | `canary`，第一次部署為空字串 | 空字串時 action 不會加 `--tag` |
| `suffix` | `r${run_number}-${run_attempt}-${sha7}` | 加入重試次數，按 Re-run 時才不會撞到已存在的 revision 名稱 |
| `env_vars` | `STORE_URL`、`MAX_BODY_MB=32`、`AUTH_MODE=iam`、`PLATFORM_ADMINS=<部署 SA>;<secret CAD_PLATFORM_ADMINS>` | 一行一個。`PLATFORM_ADMINS` 用 `;` 分隔，避免和 action 的逗號分隔衝突 |
| `env_vars_update_strategy` | `merge` | 改成 `overwrite` 的話，主控台手動設定的變數會被清掉 |
| `labels` | `app=cad-flow`、`release=<suffix>` | |
| `flags` | `--service-account=cad-flow-runtime@… --cpu=2 --memory=2Gi --concurrency=4 --timeout=300 --min-instances=0 --max-instances=10 --cpu-boost` | action 不檢查 flags 的內容，直接傳給 `gcloud run deploy` |

### 4.1 看過官方原始碼後做的三個決定

1. **切換流量不用 action 的 `revision_traffic`。** 看 `src/main.ts` 可知，這個 action 只要被呼叫，就一定會先執行 `gcloud run deploy`，即使只設了 `revision_traffic` 也一樣（`const deployCmdExec = await getExecOutput(...)` 是無條件執行的）。如果沒有給 image，deploy 會失敗；如果給了 image，又會多產生一個沒測過的 revision。所以切換流量改用一行 `gcloud run services update-traffic`。
2. **不用 action 的 `timeout` 輸入。** 它對應的是 `gcloud run deploy --timeout`，也就是請求逾時，不是等待部署完成的時間。這個值已經寫在 `flags` 裡的 `--timeout=300`，重複設定會產生衝突。
3. **保留「第一次部署」判斷。** README 沒有說明服務還不存在時 `no_traffic` 會怎麼處理；而 gcloud 在新服務上使用 `--no-traffic` 會直接報錯。所以由第 ⑥ 步判斷：第一次部署直接接 100 % 流量，再對服務網址做 smoke test。

## 5. 需要的設定（只要做一次）

`cad_flow/setup-github-cloudrun.sh` 已經建立好所有需要的資源和權限，**這次不必修改**。請在 Cloud Shell 執行：

```bash
git clone https://github.com/tomtang12/cloud-run-sandbox-gas && cd cloud-run-sandbox-gas
PROJECT_ID=<你的專案> GH_REPO=tomtang12/cloud-run-sandbox-gas bash cad_flow/setup-github-cloudrun.sh
```

對照 deploy-cloudrun README 的權限要求：

| README 要求 | 腳本給的權限 |
|---|---|
| Cloud Run Admin（`roles/run.admin`） | ✔ 專案層級，給部署帳號 `gh-deployer` |
| 對 runtime 服務帳號有 Service Account User | ✔ 只給 `cad-flow-runtime`（因為 flags 指定了 `--service-account`，所以不需要 Compute 預設服務帳號） |
| 用 Workload Identity Federation 登入 | ✔ pool/provider 名稱是 `github`，限定 `assertion.repository=='tomtang12/cloud-run-sandbox-gas'` |
| 其他（不是 README 的要求，而是這個 workflow 需要的） | Artifact Registry writer（推送 image）、`run.invoker`（smoke test 呼叫私有服務）、對自己的 Token Creator（簽發 ID token） |

GitHub 端的設定（`gh` 已登入時腳本會自動設定，否則會把值印出來讓你手動填）：

| 種類 | 名稱 | 值 |
|---|---|---|
| Secret | `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/<專案編號>/locations/global/workloadIdentityPools/github/providers/github` |
| Secret | `GCP_DEPLOY_SA` | `gh-deployer@<專案>.iam.gserviceaccount.com` |
| Variable | `GCP_PROJECT_ID` | `<專案>` |
| Variable | `GCP_REGION` | `asia-east1`（可以不設） |
| **Secret** | `CAD_PLATFORM_ADMINS` | 你的 Google 帳號（多個用 `;` 分隔），讓你能建立公司。必須是 Secret：公開 repo 的 Actions 日誌會印出 Variable |
| Environment | `production` | 建議在 Settings → Environments 設定 *Required reviewers*，部署前需要人工核准 |

## 6. 怎麼觸發部署

```bash
# 合併 PR 之後
git checkout master && git pull
git tag cad-flow-v0.2.0 && git push origin cad-flow-v0.2.0
```

也可以在 GitHub 的 **Actions → cad-flow deploy → Run workflow** 手動觸發，`target` 選 `cloudrun`。

| 情境 | 結果 |
|---|---|
| 第一次部署（服務還不存在） | 建立服務，直接接 100 % 流量，再對服務網址做 smoke test |
| 之後的部署 | canary revision（0 % 流量）→ smoke test → 切換到這個 revision |
| smoke test 失敗 | 不切換流量，舊版繼續服務，workflow 顯示紅燈 |
| 回滾 | `gcloud run services update-traffic cad-flow --region asia-east1 --to-revisions cad-flow-r<舊>-…=100`，不需要重新建置 |
| 同一個 tag 重跑（Re-run） | `run_attempt` 會加 1，revision 名稱不會衝突 |

## 7. 驗證

這台機器沒有 gcloud、docker 和 GCP 專案，所以**還沒有真的部署到 Cloud Run**。在這個限制下做了以下檢查：

### 7.1 actionlint（GitHub Actions 靜態檢查）

```
actionlint 1.7.7: .github/workflows/cad-flow-deploy.yml、.github/workflows/cad-flow.yml
Found 0 errors in 2 files
```

actionlint 會檢查 action 的輸入名稱、`${{ }}` 運算式、`steps.*.outputs` 的引用、`needs` 和觸發條件。這台機器沒有 shellcheck，所以 shell 內容由下面的 Node 測試實際執行驗證。紀錄：`docs/runs/actionlint.txt`。

### 7.2 新測試 `test/deploy-workflow.test.js`（4 項，全部通過）

直接讀取 workflow 檔，**取出 cloudrun job 裡的 shell 步驟，用假的 gcloud 實際執行**：

| # | 測試 | 驗證內容 |
|---|---|---|
| 1 | action 輸入 | 用 `auth@v3` 兩次（部署和 ID token）；用 `deploy-cloudrun@v3` 且只用一次；service、project、region、image、no_traffic、tag、suffix、merge 都有設定；env_vars 包含 `AUTH_MODE=iam` 等；沒有 action 的 `timeout` 輸入；flags 有 runtime SA 和 `--timeout=300`；**沒有** `allow-unauthenticated`、`credentials_json`、`revision_traffic` |
| 2 | 步驟順序 | build → 判斷第一次部署 → deploy → 取得網址 → ID token → smoke test → 切換流量。切換流量只在 `FIRST_DEPLOY == '0'` 時執行，而且指定 `cad-flow-${SUFFIX}=100`，不是 LATEST；smoke test 檢查 HTTP 200 和 `verdict: pass` |
| 3 | 既有服務（實際執行 shell） | 輸出 `no_traffic=true`、`tag=canary`；`SUFFIX=r7-2-abcdef1`；CANARY_URL 是 `https://canary---cad-flow-abc123-de.a.run.app`；gcloud 收到的指令是 `run services update-traffic cad-flow --project p1 --region asia-east1 --to-revisions cad-flow-r7-2-abcdef1=100` |
| 4 | 第一次部署（實際執行 shell） | `no_traffic=false`、tag 為空、FIRST_DEPLOY=1；CANARY_URL 等於 SVC_URL；**沒有**呼叫 update-traffic |

紀錄：`docs/runs/deploy-workflow-tests.txt`。

### 7.3 全部測試（確認沒有改壞其他東西）

| 套件 | 環境 | 項目 | 通過 | 失敗 | 略過 |
|---|---|---|---|---|---|
| Node `npm test` | 有 CadCraft | 125 | **125** | 0 | 0 |
| Node `npm test` | CI 模式（沒有 CadCraft） | 125 | 122 | 0 | 3（真實 DWG） |
| pytest（Prefect 編排） | — | 10 | **10** | 0 | 0 |
| actionlint | — | 2 個 workflow | 0 錯誤 | | |

Node 的 125 項 = 原本 121 項 + 新增 4 項。紀錄：`docs/runs/node-tests-with-cadcraft.txt`、`docs/runs/node-tests-ci-mode.txt`。

### 7.4 只有真實部署才能驗證的部分

| 項目 | 原因 | 怎麼確認 |
|---|---|---|
| WIF 換取憑證 | 需要真實的 GCP 專案和 GitHub OIDC | 第一次執行時看 ② 是否成功 |
| `deploy-cloudrun@v3` 實際部署 | 同上 | 看 ⑦ 的日誌和 `url` 輸出 |
| canary 網址格式 | Cloud Run 的 tag 網址是 `https://<tag>---<服務網域>`，測試用的是模擬網址 | ⑧ 會印出 action 的 `url` 輸出，可以對照 |
| 私有服務的 ID token audience | 用服務網址作為 audience 呼叫 tag 網址 | ⑩ 的 `/health` 成功就代表沒問題 |

## 8. 沒有改的部分

- `.github/workflows/cad-flow.yml`（PR 測試與 Docker smoke test）
- `fc` job（阿里雲）
- `setup-github-cloudrun.sh`：權限已經足夠
- 你自己未追蹤的 `.github/workflows/ci.yml`、`deploy.yml`：沒有動，也不會 commit

## 9. 修改的檔案

| 檔案 | 變更 |
|---|---|
| `.github/workflows/cad-flow-deploy.yml` | cloudrun job 改用 `deploy-cloudrun@v3`、`auth@v3`、`setup-gcloud@v3`；revision suffix；只切換到測過的 revision |
| `cad_flow/test/deploy-workflow.test.js` | 新增，4 項 |
| `cad_flow/docs/DEPLOY-github-actions-deploy-cloudrun.md` | 新增，就是本文件 |
| `cad_flow/docs/DEPLOY-cloudrun-vs-aliyun-fc.md` | §7.1 流程圖改成新流程，並連結本文件 |
| `cad_flow/README.md`、`docs/MCP-claude-code.md` | 測試數量 121 → 125 |
| `cad_flow/docs/runs/*` | 新的測試、actionlint 紀錄 |
