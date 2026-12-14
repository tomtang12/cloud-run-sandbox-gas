# cad-flow MCP 工具清單與實測報告

- **測試日期**：2026-12-14
- **測試方式**：在 Claude Code 裡核准專案的 `.mcp.json` 之後，由 Claude **直接呼叫 MCP 工具**。不是跑單元測試，也沒有修改任何程式碼。
- **對象**：`cad-flow`（本機模式，`node cad_flow/src/mcp-stdio.mjs`）
- **環境**：認證 `auth: none`，呼叫者 `dev@local`；資料存在 `file://…/cad_flow/.cadflow-store`
- **版本**：app `0.1.0`，importer `1.0.0-45f5583515`，verify 規則 `a57a75c58b242bed`，assembly 規則 `1bd3bd16225886bc`
- **測試公司**：`mcptest`（新建）、`othercorp`（用來驗證公司隔離）

## 1. 專案裡的 MCP server

| server | 狀態 | 工具數 | 說明 |
|---|---|---|---|
| `cad-flow` | ✔ 已連線 | 14 | 在本機執行完整 cad-flow，不需要網路與 GCP |
| `cad-flow-cloudrun` | ⏸ 未設定網址 | 0 | 有意的設計：`CAD_FLOW_URL` 還是預設佔位值時，server 照樣啟動，但不提供工具，並在說明中提示要設定 `CAD_FLOW_URL` 和 `gcloud auth login`。設好之後提供的工具與 `cad-flow` 相同 |

server 給 Claude 的使用說明：「設定寫入先 preview 再帶 version；第一次先呼叫 cadflow_app_info。」

## 2. 工具清單（14 個）

**共用參數：**
- `companyId`：公司 id，限小寫英數、`_`、`-`，長度 2–40。設定類工具（`config_*`）省略它時，代表操作全域層。
- `version`：樂觀鎖用的版本號。新建時填 `"0"`，修改或刪除時填 `config_get` 讀到的 version。

### 2.1 資訊

| 工具 | 必填 | 選填 | 用途 |
|---|---|---|---|
| `cadflow_app_info` | — | — | 版本、三種匯入模式、設定層級與優先順序、認證模式、工具清單。建議第一次使用先呼叫 |

### 2.2 設定（版本控管的分層設定）

設定的優先順序：映像檔預設 → global → company → recipe（配方）→ part（零件）。後面的層會蓋過前面的層。

| 工具 | 必填 | 選填 | 用途 |
|---|---|---|---|
| `cadflow_config_list` | `kind` | `companyId` | 列出某一層、某一類設定的名稱 |
| `cadflow_config_get` | `kind`, `name` | `companyId` | 讀一份設定，含 `version` 和 `sha256`。公司層的 rules 若沒設定，會回傳它繼承的上層雜湊 |
| `cadflow_config_set` | `kind`, `name`, `doc`, `version` | `companyId`, `preview` | 寫入設定。建議先用 `preview:true` 驗證，再帶 version 正式寫入 |
| `cadflow_config_delete` | `kind`, `name`, `version` | `companyId` | 刪除一份設定，該項改回使用下一層的值 |
| `cadflow_config_resolve` | `companyId` | `recipeId`, `codes[]` | 送工作前確認實際生效的流程、規則雜湊、每個零件的門檻與擺放位置，並回傳整組設定的 `configSetHash` |
| `cadflow_recipe_from_dsd` | `companyId`, `recipeId`, `dsd`, `version` | `profileMap`, `preview` | 把 dsd 的 `dsd_assembly_get(resolved:true)` 結果轉成 cad-flow 配方：每個型材件一個擺放 instance，另外產生 BOM 並記錄來源版本 |

`kind` 與 `name` 的對應：
- `rules`：`verify` 或 `assembly`
- `flow`：`default`
- `recipe`：配方 id
- `part`：零件代號

`recipe` 和 `part` 只能放在公司層。

### 2.3 工作（匯入與審核）

| 工具 | 必填 | 選填 | 用途 |
|---|---|---|---|
| `cadflow_job_run` | `companyId`, `job` | — | 送出一筆匯入工作，結果是 `done`、`awaitingReview` 或 `failed` |
| `cadflow_job_get` | `companyId`, `jobId` | — | 查工作狀態、狀態歷程、結果，以及審核暫停的 `pauseId` |
| `cadflow_job_review` | `companyId`, `jobId`, `type` | `note`, `allowDrift` | 審核暫停中的工作：`type` 填 `APPROVE` 或 `REJECT`。如果暫停之後設定被改過，會回 `E_MODULE_DRIFT`，除非帶 `allowDrift` |

`job` 的欄位（工具描述只寫 `object`，以下整理自實測）：

| 欄位 | 必填 | 說明 |
|---|---|---|
| `jobId` | ✔ | 工作 id |
| `length` | ✔ | 長度，單位 mm，範圍 0 < length ≤ 12000。用配方時也必填 |
| `sources` | ✔ | `{ 名稱: 來源 }`。來源可以是 `{uri:"gs://…"}`、`{name, base64}`，或**只有本機 MCP 支援的** `{path:"相對於 repo 的路徑"}` |
| `mode` | | `part`（預設）、`assembly_single_dwg` 或 `huge_assembly_multi_dwg` |
| `material` | | 例如 `AL6063-T5`，用來計算 kg/m |
| `declared` | | 宣告值，例如 `{kgPerM:{K1:0.70}}`，會與實際算出的值比對 |
| `bom` | | `[{code, qty?, length?}]`，組件模式用 |
| `assemblyCode` | | 存進組件庫時的代號。**只能用在組件模式** |
| `recipeId` | | 套用公司配方，配方含擺放位置與 BOM |
| `maxParallel`, `checkInterference` | | 流程參數，覆蓋 flow 設定 |

### 2.4 零件庫與組件庫

| 工具 | 必填 | 用途 |
|---|---|---|
| `cadflow_parts_list` | `companyId` | 已通過或已核准的零件代號 |
| `cadflow_part_get` | `companyId`, `code` | 一個零件的最新結果與歷史，含面積、尺寸、腔數、kg/m、來源 sha256 |
| `cadflow_assemblies_list` | `companyId` | 組件（成品）代號 |
| `cadflow_assembly_get` | `companyId`, `code` | 一個組件的最新結果、零件、BOM、總重與歷史 |

## 3. 實測紀錄（全部經由 Claude Code 的 MCP 呼叫）

### 3.1 資訊與零件匯入

| # | 工具 | 輸入 | 結果 | 判定 |
|---|---|---|---|---|
| 1 | `app_info` | — | 版本、3 種模式、14 個工具、`auth:none`、本機 store | ✔ |
| 2 | `job_run` ×2 | 沒有 `jobId` | `E_INPUT_SCHEMA`：jobId 不合法 | ✔ 錯誤處理正確（見 §4-1） |
| 3 | `job_run` | `T-K9`，路徑 `K9.dxf`，1000 mm，AL6063-T5 | `done` / `pass`。面積 283.78 / 283.81 mm²，誤差 0.0107 %；32×32 mm；2 腔；**0.766 kg/m**；產出 4 個檔案 | ✔ |
| 4 | `job_run` | `T-K11`，路徑 `K11.dxf` | `awaitingReview`，原因是 `V_CAVITY_ZERO_WALL`（腔數 −1，面積誤差 0.028 %） | ✔ |
| 5 | `job_run` | 路徑 `nope/missing.dwg` | `E_INPUT_SCHEMA`：找不到檔案 | ✔ |
| 6 | `job_get` | `T-K11` | 狀態歷程 processing → assembling → awaitingReview，回傳 `pauseId` | ✔ |
| 7 | `job_review` | `T-K11` APPROVE，附備註 | `done`，`review.by = dev@local`，K11 加入零件庫 | ✔ |
| 8 | `job_review` | 同一筆工作再核准一次 | `E_NOT_FOUND`：沒有等待審核的快照 | ✔ 不會重複審核 |

### 3.2 零件庫與公司隔離

| # | 工具 | 輸入 | 結果 | 判定 |
|---|---|---|---|---|
| 9 | `parts_list` | `mcptest` | `["K11","K9"]` | ✔ |
| 10 | `part_get` | K9 | 最新結果與 1 筆歷史，含來源 sha256 | ✔ |
| 11 | `part_get` | `NOPE` | `E_NOT_FOUND` | ✔ |
| 12 | `parts_list` / `job_get` | `othercorp` | 零件清單 `[]`；查 `T-K9` 得到 `E_NOT_FOUND` | ✔ **公司隔離有效** |

### 3.3 設定的讀寫、鎖定與生效

| # | 工具 | 輸入 | 結果 | 判定 |
|---|---|---|---|---|
| 13 | `config_resolve` | `mcptest` + K9 | flow `partParallel 4`；K9 有 12 條門檻規則；`configSetHash 81ca8d78…` | ✔ |
| 14 | `config_list` | 全域 rules | `[]`，表示用的是映像檔內建規則 | ✔ |
| 15 | `config_get` | `mcptest` rules/verify | `doc:null`，`inherited: a57a75c5…` | ✔ |
| 16 | `config_get` | `mcptest` part/K9 | `doc:null`，`version "0"` | ✔ |
| 17 | `config_set` 預覽 | part K11 停用 `V_CAVITY_ZERO_WALL` | `valid:true`，`changed:true`，沒有實際寫入 | ✔ |
| 18 | `config_set` 預覽 | 不存在的規則 `V_NOT_A_RULE` | `E_CONFIG_INVALID`：規則不存在於底層 | ✔ |
| 19 | `config_set` | 正式寫入，`version "0"` | 新 version `be9a917d7e9dcc19` | ✔ |
| 20 | `config_set` | 拿舊的 `version "0"` 再寫一次 | `E_CONFLICT` 409，並告知目前版本 | ✔ 樂觀鎖有效 |
| 21 | `config_list` | `mcptest` part | `["K11"]` | ✔ |
| 22 | `config_resolve` | K11 | K11 的 verify 雜湊變成 `b1e3a272…`，門檻清單裡已沒有 `V_CAVITY_ZERO_WALL`，`configSetHash` 變成 `c344cafc…` | ✔ |
| 23 | `job_run` | `T-K11-B`，同一張 K11 | **`pass`**，代表零件層設定已經生效；同一張圖用快取（`cachedDwgs:1`） | ✔ |
| 24 | `config_delete` | 帶錯誤的 `version "0"` | `E_CONFLICT` | ✔ |
| 25 | `config_delete` | 帶正確 version | `deleted:true` | ✔ |
| 26 | `config_get` / `config_set` 預覽 | 全域 flow/default，`partParallel:2` | 讀到 `doc:null`；預覽 `valid:true`（只預覽，沒寫入全域） | ✔ |
| 27 | `config_get` | `companyId:"bad company!"` | `E_INPUT_SCHEMA`，訊息說明 id 格式 | ✔ |

### 3.4 dsd 配方與組件

| # | 工具 | 輸入 | 結果 | 判定 |
|---|---|---|---|---|
| 28 | `recipe_from_dsd` 預覽 | `K9_2F2S`（dsd v2），型材對應 Z9→K9、Z9T→K11 | 4 個擺放 instance：stile_L、stile_R（x 向鏡像）、rail_top、rail_bot；BOM 為 K9×2、K11×2；玻璃以 `plate` 跳過 | ✔ |
| 29 | `recipe_from_dsd` | 正式寫入 | version `83d4437f886f826f` | ✔ |
| 30 | `config_get` / `config_list` | recipe | 讀回配方，並記錄 dsd 來源（id、版本、bbox、型材對應） | ✔ |
| 31 | `job_run` | `T-BOM` 多圖組件，BOM 為 K9×2 + K77 | `failed`：`A_BOM_MISSING`（缺 K77，判 fail），`A_BOM_UNLISTED`（多出 K1，判 review） | ✔ BOM 檢查正確 |
| 32 | `job_run` | `T-ASM` 多圖組件 `DOOR-A`，BOM 為 K9×2 + K1×2 | `done` / `pass`，總重 **2.946 kg**（K9 1.532 + K1 1.414）；兩張圖都用快取 | ✔ |
| 33 | `assemblies_list` | `mcptest` | `["DOOR-A"]` | ✔ |
| 34 | `assembly_get` | `DOOR-A` | 最新結果、BOM、總重、來源 sha256、歷史 | ✔ |
| 35 | `job_run` | `T-DOOR` 帶 `recipeId`，**沒帶** `length` | `E_INPUT_SCHEMA`：length 必填（見 §4-4） | ✔ |
| 36 | `job_run` | `T-DOOR` 帶 `recipeId`，`length` 2193 | `failed`：`A_INTERFERENCE_3D`，4 處各重疊 66.9 mm³；`A_PLACEMENT_SIZE` 4 件（K9 實際深 32，配方要 45）。總重 3.963 kg 按 instance 長度計算 | ✔ 符合預期：K9/K11 不是真正的 Z9 型材，系統正確抓出問題 |
| 37 | `job_run` | 非組件模式帶 `assemblyCode` | `E_INPUT_SCHEMA`：只能用在組件模式 | ✔ |

### 3.5 審核中途設定被改（E_MODULE_DRIFT）

| # | 工具 | 輸入 | 結果 | 判定 |
|---|---|---|---|---|
| 38 | `job_run` | `T-DRIFT`（K11） | `awaitingReview` | ✔ |
| 39 | `config_set` | 在工作暫停期間寫入 part K11 設定 | 寫入成功 | ✔ |
| 40 | `job_review` | APPROVE | **`E_MODULE_DRIFT` 409**：暫停後 part:K11 已變更 | ✔ |
| 41 | `job_review` | REJECT，帶 `allowDrift:true` | `rejected`，`by dev@local`；被拒絕的工作不寫入零件庫 | ✔ |
| 42 | `config_delete` | 清除測試用設定 | `deleted:true` | ✔ |

**總結：14 個工具全部至少呼叫過一次，共 46 次呼叫，全部符合預期。** 其中 15 次是刻意觸發的錯誤情境（輸入錯誤、找不到、版本衝突、設定不合法、驗證失敗、設定漂移），每一次都回傳了正確的錯誤碼和中文訊息。

| 工具 | 呼叫次數 |
|---|---|
| `app_info` | 1 |
| `config_list` | 3 |
| `config_get` | 5 |
| `config_set` | 6 |
| `config_delete` | 3 |
| `config_resolve` | 2 |
| `recipe_from_dsd` | 2 |
| `job_run` | 12 |
| `job_get` | 2 |
| `job_review` | 4 |
| `parts_list` | 2 |
| `part_get` | 2 |
| `assemblies_list` | 1 |
| `assembly_get` | 1 |

## 4. 觀察與建議（這次只記錄，沒有改程式）

1. **`cadflow_job_run` 的 `job` schema 沒有寫清楚。** 工具描述裡 `job` 只寫 `type: object`。Claude 第一次呼叫時沒帶 `jobId` 和 `length`，因此被拒絕。建議在 inputSchema 裡列出 `jobId`、`length`、`sources` 為必填，並寫上 `mode`、`bom`、`recipeId` 等欄位說明。這是本次影響使用體驗最大的一點。
2. **`E_MODULE_DRIFT` 的 details 看不出差異。** `atPause` 和 `now` 內容一樣，因為 `versions` 裡沒有零件層設定的版本。訊息本身有寫出 `part:K11`，所以仍然看得懂。建議把 part / recipe 的設定版本也放進 details。
3. **工作結果的 `versions.verifyRules` 沒有反映零件層覆寫。** `T-K11-B` 套用了零件層規則，`resolve` 顯示 K11 實際的 verify 雜湊是 `b1e3…`，但工作結果裡仍然記錄公司層的 `a57a…`。追溯時要看 `configSetHash` 或 `part.facts`。建議結果中也記錄每個零件實際用到的規則雜湊。
4. **帶 `recipeId` 時仍然要填 `length`，而且 `mode` 顯示為 `part`。** 配方的每個 instance 已經有自己的長度，實際重量也是按 instance 長度計算，所以這裡的 `length` 等於沒用到。建議有配方時讓 `length` 變成選填，並把 mode 顯示成組件模式。
5. `cad-flow-cloudrun` 尚未設定網址，所以這次沒有實測真實 Cloud Run。轉送邏輯已經在 `test/mcp-stdio.test.js` 裡，用開啟 IAM 驗證的真實 server 測過。

## 5. 測試資料

測試資料留在 `cad_flow/.cadflow-store/companies/mcptest/`（已在 `.gitignore` 裡，不會 commit），包含：
- 工作：T-K9、T-K11、T-K11-B、T-BOM、T-ASM、T-DOOR、T-DRIFT
- 零件：K9、K11、K1
- 組件：DOOR-A
- 配方：K9_2F2S

不需要時可以整個刪除：

```bash
rm -rf cad_flow/.cadflow-store
```
