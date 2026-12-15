# AI 提示詞：透過 MCP 完整測試 Cloud Run 上的 cad-flow（讀＋寫，14 個工具）

這份文件提供一段**可以直接貼給 Claude Code 的提示詞**。Claude 會透過 `.mcp.json` 裡的 `cad-flow-cloudrun` MCP server，把正式的 Cloud Run 服務從讀到寫完整測一遍，最後寫出 zh-TW 測試報告。

同一套流程也有腳本版：`cad_flow/tools/mcp-fullflow.mjs`。腳本版不需要 AI，結果可以重現，適合當作提示詞的對照組，用法見 §6。

| 項目 | 值 |
|---|---|
| 服務 | `https://cad-flow-mlpg3qgwna-de.a.run.app`（私有，`AUTH_MODE=iam`） |
| 專案／區域 | `copper-index-479621-h9`／`asia-east1` |
| 資料存放 | `gs://copper-index-479621-h9-cad-flow/cad-flow` |
| MCP server | `cad-flow-cloudrun`（`node cad_flow/src/mcp-stdio.mjs`，代理模式） |
| 測試公司 | `mcp-e2e`（只給測試用，不要用真的公司） |

---

## 1. 事前準備（只需做一次）

1. **登入 Google 帳號。** 這個帳號要有 Cloud Run 的 `roles/run.invoker`。專案擁有者本來就有這個權限。
   ```bash
   gcloud auth login
   gcloud auth print-identity-token | head -c 20; echo   # 有印出 eyJ… 就表示正常
   ```
2. **確認帳號有權寫入 `mcp-e2e`。** 帳號要列在 GitHub Secret `CAD_PLATFORM_ADMINS` 裡，或者在 `mcp-e2e` 公司裡有 `admin`／`reviewer` 角色。目前部署設定的平台管理員是 deploy service account 加上 `CAD_PLATFORM_ADMINS`。
3. **在 repo 根目錄安裝相依套件並啟動 Claude Code。**
   ```bash
   cd cad_flow && npm ci && cd ..
   claude
   ```
   `.mcp.json` 已經預設指向上面的服務網址，不需要另外設定 `CAD_FLOW_URL`。如果要改連別的環境，再用環境變數覆蓋即可：
   - bash：`export CAD_FLOW_URL=https://…`
   - PowerShell：`$env:CAD_FLOW_URL="https://…"`
4. **核准 MCP server。** 第一次啟動時，Claude Code 會詢問是否核准 `.mcp.json` 裡的 server，選擇核准。之後輸入 `/mcp` 檢查：
   - `cad-flow-cloudrun` 是 **connected**，而且有 **14 個工具**，就可以開始測試。
   - 如果是 connected 但 **0 個工具**，表示沒有安裝 gcloud 或還沒登入，server 的說明文字會寫出原因。執行 `gcloud auth login` 後，在 `/mcp` 重新連線即可。

> **注意：** `cad-flow`（本機）和 `cad-flow-cloudrun`（雲端）的工具名稱完全相同。提示詞裡已經要求 Claude 只能使用 `mcp__cad-flow-cloudrun__*`。

---

## 2. 提示詞（整段複製貼上）

````text
你是 cad-flow 的 QA 工程師。請「只用」MCP server cad-flow-cloudrun 的工具（名稱開頭 mcp__cad-flow-cloudrun__），
完整測試正式 Cloud Run 服務的每一個功能，包含讀取與寫入、成功與失敗路徑。不要使用 mcp__cad-flow__（那是本機），
不要用 Bash/curl 直接打服務，不要修改任何程式碼。

【安全規則 — 一定要遵守】
1. 所有寫入只能用 companyId = "mcp-e2e"。絕對不可以寫入其他公司。
2. 全域設定（沒有 companyId 的 config_set / config_delete）只能 preview:true，絕對不可以正式寫入或刪除。
3. 所有設定寫入都先 preview:true，看到 valid:true 才帶 version 正式寫入。
4. 定義 RUN = 今天的日期時間（例如 1215-1430）。每個 jobId 都要加上 -RUN 尾碼，避免和舊的測試撞名。
5. 測試結束前，要把自己寫的設定（part K11、recipe DOOR-E2E）刪除，回到原狀。
6. 某一步結果不符合預期時，記錄下來，然後「繼續」下一步，不要停下來，也不要自己去修程式。

【工作 job 的格式】（工具描述只寫 object，以這裡為準）
job = { jobId (必填), length (必填, mm, 0<length≤12000), sources (必填, { 名稱: { path: "相對於 repo 的路徑" } }),
        mode? ("part" | "assembly_single_dwg" | "huge_assembly_multi_dwg"), material? ("AL6063-T5"),
        declared? ({ kgPerM: { 名稱: 數值 } }), bom? ([{ code, qty?, length? }]),
        assemblyCode? (只能用在組件模式), recipeId? }
sources 的 path 由本機 MCP 讀檔後轉成 base64 送到 Cloud Run，所以可以直接用 repo 裡的圖檔：
cad_flow/test/fixtures/K1.dxf、K1.dwg、K9.dxf、K11.dxf。

【測試步驟】每一步都記下：工具名稱、主要參數、實際結果、預期結果、✔/✘。

A. 環境（讀）
 A1 cadflow_app_info → 預期：auth = "iam"、store 以 gs:// 開頭、tools 有 14 個、modes 有 3 種。

B. 匯入（寫）
 B1 cadflow_job_run：jobId "T-K1-RUN"、length 1000、material "AL6063-T5"、declared {kgPerM:{section:0.707}}、
    sources {section:{path:"cad_flow/test/fixtures/K1.dxf"}}
    → 預期：status done、verdict pass、kgPerM ≈ 0.706954、面積 ≈ 261.90 mm²。
 B2 同上，jobId "T-K1DWG-RUN"、改用 K1.dwg（不帶 declared）
    → 預期：pass，而且 dwgs.section.from = "dwg"（代表 Cloud Run 裡的 CadCraft DWG 引擎可以用）。
 B3 jobId "T-K11-RUN"、K11.dxf、length 1000 → 預期：status awaitingReview（V_CAVITY_ZERO_WALL 要人工審核）。

C. 工作狀態與審核（讀＋寫）
 C1 cadflow_job_get T-K11-RUN → 預期：state.status awaitingReview，歷程 processing>assembling>awaitingReview。
 C2 cadflow_job_review T-K11-RUN APPROVE，note "MCP QA" → 預期：done，review.by 是我的 Google 帳號（iam 身分）。
 C3 再 APPROVE 一次 → 預期：錯誤 E_NOT_FOUND（不能重複審核）。

D. 零件庫（讀）
 D1 cadflow_parts_list mcp-e2e → 預期：包含 K1、K11。
 D2 cadflow_part_get K1 → 預期：latest.verdict pass，有 history。
 D3 cadflow_part_get NOPE → 預期：E_NOT_FOUND。

E. 分層設定（讀＋寫＋樂觀鎖＋生效＋漂移）
 E1 cadflow_config_list mcp-e2e kind part；以及不帶 companyId 的 kind rules → 記錄名稱清單。
 E2 cadflow_config_get mcp-e2e rules/verify → 預期：doc 是 null，帶 inherited 雜湊（繼承上層）。
 E3 cadflow_config_get 全域 flow/default，記下 version → 用 cadflow_config_set 全域 flow/default，
    doc {partParallel:2}、preview:true → 預期：valid:true。（只能 preview，不可以寫入）
 E4 cadflow_config_resolve mcp-e2e codes ["K11"] → 記下 configSetHash（記為 H1）。
 E5 cadflow_job_run jobId "T-DRIFT-RUN"、K11.dxf → 預期：awaitingReview。先不要審核，留到 E11 用。
 E6 cadflow_config_get mcp-e2e part/K11 → 記下 version（新的設定是 "0"）。
 E7 cadflow_config_set mcp-e2e part K11，doc {rules:{verify:{decisions:{V_CAVITY_ZERO_WALL:{disabled:true}}}}}，
    帶 E6 的 version、preview:true → 預期：valid:true、preview:true。
 E8 同上，但規則名稱改成 V_NOT_A_RULE、preview:true → 預期：E_CONFIG_INVALID。
 E9 E7 的內容正式寫入（不帶 preview）→ 預期：回傳新的 version（記為 V1）。
    再用 E6 的舊 version 寫一次 → 預期：E_CONFLICT（樂觀鎖）。
 E10 cadflow_config_resolve 同 E4 → 預期：configSetHash ≠ H1。
     cadflow_job_run jobId "T-K11B-RUN"、K11.dxf → 預期：done / pass（零件層設定已經生效）。
 E11 cadflow_job_review T-DRIFT-RUN APPROVE → 預期：E_MODULE_DRIFT（暫停之後設定被改過）。
     再用 REJECT、allowDrift:true、note "drift test" → 預期：rejected。
 E12 cadflow_config_delete part K11，version "0" → 預期：E_CONFLICT；
     改帶 V1 → 預期：deleted:true。

F. dsd 配方（寫）
 F1 讀取 repo 檔案 cad_flow/test/fixtures/dsd/K9_2F2S.json 當作 dsd 參數（這是 dsd_assembly_get 的 data）。
    cadflow_recipe_from_dsd mcp-e2e、recipeId "DOOR-E2E"、profileMap {Z9:"K9", Z9T:"K11"}、version "0"、preview:true
    → 預期：4 個 instance（stile_L、stile_R、rail_top、rail_bot），玻璃 plate 被跳過，BOM K9×2、K11×2。
 F2 同上正式寫入 → 記下 version（記為 RV）。
 F3 cadflow_config_list mcp-e2e recipe → 包含 DOOR-E2E；cadflow_config_get recipe DOOR-E2E → 讀得回來，有 dsd 來源。
 F4 cadflow_config_resolve mcp-e2e recipeId DOOR-E2E → 記錄 configSetHash。

G. 組件（寫＋讀）
 G1 cadflow_job_run jobId "T-ASM-RUN"、mode "huge_assembly_multi_dwg"、assemblyCode "DOOR-E2E"、length 1000、
    material "AL6063-T5"、bom [{code:"K1",qty:2},{code:"K9",qty:2}]、
    sources {k1:{path:".../K1.dxf"}, k9:{path:".../K9.dxf"}}
    → 預期：pass，assembly.totals.kg ≈ 2.946（K1 1.414 + K9 1.532）。
 G2 同上，但 jobId "T-BOM-RUN"、bom 多加 {code:"K77"}、不帶 assemblyCode → 預期：failed，原因 A_BOM_MISSING。
 G3 cadflow_assemblies_list mcp-e2e → 包含 DOOR-E2E；cadflow_assembly_get DOOR-E2E → latest pass，有 totals。

H. 錯誤處理
 H1 cadflow_job_get jobId "does-not-exist" → E_NOT_FOUND。
 H2 cadflow_parts_list companyId "BAD id!" → E_INPUT_SCHEMA。
 H3 cadflow_job_run，sources path "cad_flow/test/fixtures/missing.dwg" → E_INPUT_SCHEMA（找不到檔案）。

I. 收尾與確認
 I1 cadflow_config_delete mcp-e2e recipe DOOR-E2E，帶 RV → deleted:true。
 I2 cadflow_config_get 全域 flow/default → version 必須和 E3 讀到的一樣（證明全域設定沒有被動到）。
 I3 檢查 14 個工具是否都至少呼叫過一次；如果有漏掉的，補呼叫。

【報告】全部做完之後，寫一份 zh-TW Markdown 報告到 cad_flow/docs/MCP-cloudrun-live-test-report.md，內容包含：
 1. 環境：服務網址、app/importer/規則版本、auth、store、測試時間、RUN。
 2. 每一步一列的表格：# | 工具 | 主要參數 | 實際結果 | 預期 | ✔/✘。
 3. 每個工具的呼叫次數，總計要涵蓋 14/14 個工具。
 4. 關鍵數字：K1 kg/m 和面積、DWG 轉換來源、組件總重、每次 configSetHash 的變化、審核者身分。
 5. 不符合預期的地方：重現步驟、實際的錯誤碼與訊息、你判斷的原因（只寫判斷，不要改程式）。
 6. 測試後留在雲端的資料（工作、零件庫、組件庫裡的 mcp-e2e 資料），以及清除的指令。
最後在對話中用 5 行以內摘要：通過幾項／總共幾項，以及有沒有需要處理的問題。
````

---

## 3. 每一步的預期結果（用來核對 AI 的報告）

以下數值來自腳本版在**相同程式碼**上的實際執行結果：本機模式，以及「代理 → 開啟 IAM 驗證的真實 server」。Cloud Run 跑的是同一份程式，數值應該一致。不同的只有審核者身分（Cloud Run 上是你的 Google 帳號）和 store（`gs://…`）。

| 步驟 | 工具 | 預期 |
|---|---|---|
| A1 | `app_info` | auth `iam`，store `gs://copper-index-479621-h9-cad-flow/cad-flow`，14 個工具 |
| B1 | `job_run` K1.dxf | done／pass，**0.706954 kg/m**，面積 **261.903613 mm²** |
| B2 | `job_run` K1.dwg | pass，`from: dwg`（CadCraft） |
| B3 | `job_run` K11.dxf | `awaitingReview` |
| C1 | `job_get` | processing>assembling>awaitingReview |
| C2／C3 | `job_review` | done，by＝你的帳號／第二次審核 `E_NOT_FOUND` |
| D1–D3 | `parts_list`、`part_get` | K1、K11；K1 為 pass；NOPE 回 `E_NOT_FOUND` |
| E2 | `config_get` rules | `inherited a57a75c5…` |
| E3 | 全域 flow 預覽 | `valid:true`，沒有寫入 |
| E4→E10 | `config_resolve` | `6c2e86dc8f9e6d81` 變成 `c344cafc9cfb9d2b`（公司沒有其他設定時） |
| E8 | 不存在的規則 | `E_CONFIG_INVALID` |
| E9 | 舊 version | `E_CONFLICT` |
| E10 | K11 第二次匯入 | done／**pass** |
| E11 | 漂移 | `E_MODULE_DRIFT`，然後 REJECT allowDrift 得到 `rejected` |
| E12 | 刪除 | 舊 version `E_CONFLICT`；正確 version 得到 `deleted:true` |
| F1 | dsd 預覽 | 4 個 instance：stile_L、stile_R、rail_top、rail_bot |
| F4 | 套用配方的 resolve | `a7fa325da1bc32c7` |
| G1 | 組件 | pass，**2.94633 kg**（K1 1.413908 + K9 1.532422） |
| G2 | BOM 缺 K77 | failed，`A_BOM_MISSING` |
| G3 | 組件庫 | DOOR-E2E，latest pass |
| H1–H3 | 錯誤 | `E_NOT_FOUND`、`E_INPUT_SCHEMA`、`E_INPUT_SCHEMA` |
| I2 | 全域 flow | version 不變 |

`config_resolve` 的雜湊會受 `mcp-e2e` 公司既有的設定影響。如果之前的測試中途中斷、留下設定，數值會不同，但「寫入後雜湊改變」這件事一定成立。

---

## 4. 涵蓋範圍：14 個工具 × 讀／寫

| 工具 | 讀／寫 | 步驟 | 成功路徑 | 錯誤路徑 |
|---|---|---|---|---|
| `cadflow_app_info` | 讀 | A1 | ✔ | — |
| `cadflow_job_run` | 寫 | B1–B3、E5、E10、G1、G2、H3 | DXF、DWG、審核、組件 | `A_BOM_MISSING`、找不到檔案 |
| `cadflow_job_get` | 讀 | C1、H1 | ✔ | `E_NOT_FOUND` |
| `cadflow_job_review` | 寫 | C2、C3、E11 | APPROVE、REJECT | 重複審核、`E_MODULE_DRIFT` |
| `cadflow_parts_list` | 讀 | D1、H2 | ✔ | `E_INPUT_SCHEMA` |
| `cadflow_part_get` | 讀 | D2、D3 | ✔ | `E_NOT_FOUND` |
| `cadflow_config_list` | 讀 | E1、F3 | 公司層、全域、配方 | — |
| `cadflow_config_get` | 讀 | E2、E3、E6、F3、I2 | 繼承、版本 | — |
| `cadflow_config_set` | 寫 | E3、E7–E9 | 預覽、寫入 | `E_CONFIG_INVALID`、`E_CONFLICT` |
| `cadflow_config_delete` | 寫 | E12、I1 | ✔ | `E_CONFLICT` |
| `cadflow_config_resolve` | 讀 | E4、E10、F4 | 雜湊變化、配方 | — |
| `cadflow_recipe_from_dsd` | 寫 | F1、F2 | 預覽、寫入 | — |
| `cadflow_assemblies_list` | 讀 | G3 | ✔ | — |
| `cadflow_assembly_get` | 讀 | G3 | ✔ | — |

**權限（角色）**由服務端檢查。如果想測權限，可以用一個**沒有**任何角色的帳號跑同樣的提示詞：A1 可以通過，B1 應該回 `E_FORBIDDEN`。腳本版已經驗證過這一點，見 §6。

---

## 5. 測試後留在雲端的資料

服務沒有提供刪除工作或零件庫的 API，這是刻意的設計，目的是保留可追溯性。所以測試會留下：

- `mcp-e2e` 的工作：T-K1、T-K1DWG、T-K11、T-DRIFT、T-K11B、T-ASM、T-BOM（每次測試加上 RUN 尾碼）
- 零件庫：K1、K11、K9；組件庫：DOOR-E2E
- 設定：測試最後會刪除；設定的歷史版本仍會保留在 GCS

全部清除（無法復原，請確認後再執行）：

```bash
gcloud storage rm -r gs://copper-index-479621-h9-cad-flow/cad-flow/companies/mcp-e2e
```

---

## 6. 腳本版：同一套流程，不經過 AI

`cad_flow/tools/mcp-fullflow.mjs` 啟動 MCP server 的方式跟 Claude Code 完全一樣：在 repo 根目錄執行 `node cad_flow/src/mcp-stdio.mjs`，用 stdio 傳 JSON-RPC。它依照 §2 的步驟逐一呼叫工具並檢查結果，共 43 項檢查、44 次呼叫、涵蓋 14/14 個工具。

```bash
# 對 Cloud Run（Cloud Shell 或任何已登入 gcloud 的機器）
git clone https://github.com/tomtang12/cloud-run-sandbox-gas && cd cloud-run-sandbox-gas
git checkout feat/cad-flow-xstate-gcs && (cd cad_flow && npm ci)
CAD_FLOW_URL=https://cad-flow-mlpg3qgwna-de.a.run.app \
CAD_FLOW_TOKEN=$(gcloud auth print-identity-token) \
  node cad_flow/tools/mcp-fullflow.mjs --json mcp-fullflow-cloudrun.json

# 本機（不需要網路）
node cad_flow/tools/mcp-fullflow.mjs
```

| 環境變數 | 預設 | 說明 |
|---|---|---|
| `CAD_FLOW_URL` | （空白＝本機模式） | 有設定就是代理模式 |
| `CAD_FLOW_TOKEN` | `gcloud auth print-identity-token` | ID token |
| `COMPANY` | `mcp-e2e` | 寫入的公司 |
| `RUN_ID` | 現在時間 | jobId 尾碼 |
| `MCP_DWG` | 代理模式 1；本機模式在有 CadCraft 時為 1 | 是否也測 `.dwg` |
| `--json <檔案>` | — | 輸出每一次呼叫的參數和結果 |

只要有任何一項失敗，腳本就會印出 `FAIL <步驟>: <錯誤碼> <訊息>`，並以 exit code 1 結束。全部通過時，最後一行是 `all 43 checks passed (14/14 tools, 44 calls)`。

已保存的實際執行紀錄：
- `docs/runs/mcp-fullflow-local.txt`：本機模式，43/43。
- `docs/runs/mcp-fullflow-proxy-iam.txt`：代理模式連到 `AUTH_MODE=iam` 的真實 server，43/43。檔案最後一段是用沒有角色的帳號執行，結果被 `E_FORBIDDEN` 擋下。

`test/mcp-fullflow.test.js` 會在 CI 裡跑這兩種模式，每次 push 都會執行。

---

## 7. 常見問題

| 現象 | 原因 | 處理 |
|---|---|---|
| `/mcp` 裡 `cad-flow-cloudrun` 有 0 個工具，說明寫「取得 ID token 失敗」 | 沒有安裝 gcloud 或沒有登入 | 執行 `gcloud auth login`，然後在 `/mcp` 重新連線 |
| 工具回傳 `E_UNAUTHENTICATED`／HTTP 401 | token 過期或 audience 不對 | 重新啟動 MCP（token 每 45 分鐘會自動更新） |
| HTTP 403 是 Google 的 HTML 頁面 | 帳號沒有 `roles/run.invoker` | `gcloud run services add-iam-policy-binding cad-flow --region asia-east1 --member user:<帳號> --role roles/run.invoker` |
| 工具回傳 `E_FORBIDDEN`（cad-flow 的 JSON） | 帳號在 `mcp-e2e` 沒有角色，也不是平台管理員 | 把帳號加進 GitHub Secret `CAD_PLATFORM_ADMINS` 後重新部署；或請平台管理員用 `PUT /v1/companies/mcp-e2e` 加入成員 |
| B2 失敗：`from` 不是 dwg | 映像檔裡沒有 CadCraft | 檢查部署 workflow 的 Vendor CadCraft 步驟 |
| Claude 呼叫成 `mcp__cad-flow__*` | 兩個 server 的工具同名 | 在提示詞裡再強調一次只能用 `cad-flow-cloudrun`，或在 `/mcp` 暫時停用 `cad-flow` |
| 第一次呼叫很慢（10 秒以上） | Cloud Run 冷啟動（`min-instances=0`） | 屬於正常現象 |
