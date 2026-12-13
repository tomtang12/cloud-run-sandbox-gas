# PR：cad-flow 多公司隔離 + 三種匯入模式 + 分層設定（GCS）+ dsd 橋接 + MCP 端點

分支：`feat/cad-flow-xstate-gcs`（接在 `0b7a381` 之後）
範圍：`cad_flow/`、`gas/CadImport.js`、`.github/workflows/cad-flow*.yml`

---

## 1. 摘要

| 項目 | 之前 | 這個 PR |
|---|---|---|
| 租戶 | 單一，所有資料在 bucket 根目錄 | **每間公司一個前綴** `companies/<cid>/`：工作、快照、快取、圖庫、設定全部隔離 |
| 匯入模式 | 一張圖 = 一個斷面 | `part`／`assembly_single_dwg`（一張圖多零件）／`huge_assembly_multi_dwg`（多張圖組成一個產品） |
| 失敗處理 | 任何一個失敗 → 整個工作失敗 | **部分成功**：每個零件都跑完，失敗是資料；彙總錯誤碼、`exclude` 排除 |
| 驗證 | 零件規則（`V_*`） | + 組立規則（`A_*`，9 條）：BOM、代號衝突、未標示、2D/3D 干涉、尺寸、重量 |
| 設定 | 映像檔內固定 JSON | **分層設定**：映像預設 → global → company → recipe → part，存在 GCS，`ifGenerationMatch` 樂觀鎖、TTL 快取、sha256 |
| 審核 | 任何呼叫者都能 APPROVE | 角色：member／reviewer／admin（公司內）＋ platform admin；審核者 = ID token 的 email |
| 外部整合 | 只有 REST | + `POST /mcp`（JSON-RPC 2.0，14 個 `cadflow_*` 工具）＋ dsd `assembly.v1` → recipe 轉換 |

**破壞性變更**：舊的 `/v1/jobs…` 路由移除（404），一律改成 `/v1/companies/<cid>/jobs…`。回應裡 `sections` 改為 `parts`（另有 `dwgs`、`counts`、`assembly`）。Prefect、GAS、CI／部署 smoke test 都已同步更新。

---

## 2. 架構

```
Prefect (cad_flows.py --company acme)          GAS (CAD_FLOW_COMPANY)          MCP 客戶端（Claude + dsd_* 工具）
        │ POST /v1/companies/acme/jobs                  │                                │ POST /mcp  cadflow_*
        └──────────────────────────────┬────────────────┴────────────────────────────────┘
                                       ▼
                       server.mjs ── authz.js（ID token → email → companies/<cid>/company.json 角色）
                                       │
                                     api.js（REST 與 MCP 共用同一組操作與權限檢查）
                                       │
                 runner.company(cid) ── config.js（global → company → recipe → part，TTL 快取，版本鎖）
                                       │
           XState cadImport ──spawn──► dwg:<key>（最多 maxParallel 個）──spawn──► part:<id>（最多 partParallel 個）
                │  processing → aggregating → assembling → awaitingReview? → persisting → done
                ▼
      GCS  gs://bucket/cad-flow/companies/<cid>/
             company.json                       角色
             config/{rules,flow,recipe,part}/…  公司層設定（global 層在 config/global/…）
             jobs/<jobId>/{snapshot,claim,state,result}.json, artifacts/…
             cache/dwg/<dk>/index.json, parts/<pid>.json     內容定址的圖面快取
             library/parts/<code>.json, library/assemblies/<code>.json
```

### 2.1 XState：兩層動態 actor

- 根機器 `cadImport` 依佇列 spawn `dwg:<key>` 子機器，同時最多 `maxParallel` 個。預設 part／assembly 為 20，huge 為 4，可被 flow 設定或工作本身覆寫。
- 每個 `dwg:<key>` 先載入（快取命中或轉檔 + `importSection`／`importSheet`），再 spawn `part:<id>` promise actor，同時最多 `partParallel` 個。
- 子 actor 完成就 `stopChild`：持久化的快照**不含圖面位元組**，審核暫停的快照很小，能在另一個 instance 恢復。
- huge 模式會把同一張圖（`kind|uri|base64|text` 相同）去重成 `sameAs`，只讀一次。

### 2.2 部分成功與彙總

- 零件或圖面失敗都記在 `parts[id].error`／`dwgs[key].error`，不拋例外。
- 錯誤碼：全部失敗同一個碼就用那個碼，否則用 `E_PARTIAL_FAILURE`；只要有一個 retryable，整個工作就是 retryable（HTTP 503，Prefect 會重試）。
- `exclude: ["sheet.R2C4", "H12", "drawingKey"]` 可以用零件 id、代號或圖面 key 排除。被排除的零件不影響判定、組立檢查和產出物。
- 判定 = worst(計入的零件, 組立)。

### 2.3 增量重算（內容定址快取）

`dk = sha256({srcSha, kind, length, importer, app})`。圖面沒變就直接讀 `cache/dwg/<dk>/parts/*.json`，不轉檔也不重建模型。

- 確定性失敗會快取；暫時性失敗不快取。
- index 最後寫入，中途失敗不會留下半套快取。
- huge 模式裡只改一張圖時，只有那一張會重算（有測試）。

---

## 3. 分層設定（dsd 整合需求）

### 3.1 種類與優先順序

| kind | 內容 | 可放的層 | 合併方式 |
|---|---|---|---|
| `rules`（`verify`／`assembly`） | json-rules-engine 完整規則文件 | global、company | **取代**（後層整份取代前層） |
| `flow`（`default`） | `maxParallel`、`partParallel`、`requireApproval`、`checkInterference` | global、company | 欄位覆寫 |
| `recipe`（`<id>`） | XState 動態配方：`length`、`material`、`bom`、`instances[{id, code, axis, rotateDeg, mirror, position, length}]`、規則 patch | company | 套用在 rules 上的 **patch** |
| `part`（`<code>`） | 單一代號的預設擺放（`rotateDeg`、`axis`、`mirror`）＋規則 patch | company | **patch**（最後套用） |

優先順序：**映像預設 → global → company → recipe → part**。

- patch 只能做三件事：`params` 深合併（例如密度、容差）、`decisions.<CODE>.disabled`、`decisions.<CODE>.type` 或 `conditions` 改寫。
- 寫入時，會先把 patch 套在目前生效的規則上驗證，無效的規則根本寫不進去（`E_CONFIG_INVALID`，400）。
- 擺放（spatial）與門檻（rules）分開：左右立料（K9／K6）的 `mirror`、`rotateDeg`、`position` 放在 recipe 的 instance 或 part 預設；json-rules-engine 只管門檻。

### 3.2 版本與一致性

| 機制 | 做法 |
|---|---|
| 樂觀鎖 | 每次寫入都要帶 `version`：`'0'` = 建立；不是目前版本 → `E_CONFLICT`（409，附 `details.current`）。GCS 用 `ifGenerationMatch`，memory 用計數器，file 用內容雜湊（只在單一行程內有效） |
| 預覽 | `?preview=1`／`preview:true`：回傳 `valid`、`liveVersion`、`versionMatches`、`sha256`、`changed`，不寫入；member 就可以預覽 |
| TTL 快取 | `CONFIG_TTL_MS`（預設 10 s）。其他 instance 的修改最多 TTL 後生效；自己的修改立即生效；**resume 一律讀最新版** |
| 漂移偵測 | 工作暫停時記錄 `{app, importer, verifyRules, assemblyRules, flow, recipe}` 版本和每個零件的 `rulesSha`。恢復時若不同 → `E_MODULE_DRIFT`（409，會指出 `part:<code>`），除非 `allowDrift:true` |
| 雜湊 | 每個 resolved 結果都有 `sha256`；`config/resolve` 回傳 `configSetHash`，可以用來比對兩次設定是否相同 |

### 3.3 dsd 工具對應（唯讀 vs 寫入）

cad-flow **不會呼叫 dsd**，也不會寫回 dsd。資料流是單向的：MCP 客戶端先用 dsd 的唯讀工具取得資料，再交給 cad-flow。

| dsd 工具 | 類型 | 在流程中的用途 |
|---|---|---|
| `dsd_assemblies_list`、`dsd_assembly_get`（`resolved:true`）、`dsd_parts_list`、`dsd_profiles_get`、`dsd_totals_get` | 唯讀 | 取得 `dsd.assembly.v1` → `cadflow_recipe_from_dsd` |
| `dsd_assembly_set`、`dsd_part_set`、`dsd_calcs_set`… | 寫入 | **不使用**。dsd 的寫入由 dsd 自己的 preview → write 流程管理 |
| `cadflow_recipe_from_dsd`（`preview:true`） | cad-flow 唯讀 | 轉換並驗證，不寫入（member） |
| `cadflow_recipe_from_dsd`、`cadflow_config_set`、`cadflow_config_delete` | cad-flow 寫入 | 需要 admin（global 層需要 platform）＋正確的 `version` |

`recipeFromDsd` 的轉換規則：

- 每個型材零件產生一個 instance，`at` 對應 `position`，`size[axis]` 對應長度。
- 板材和群組會略過，並列在 `skipped`（例如 `glass`）。
- BOM 依數量統計，`source.dsd = {id, version, status, bbox, profileMap}`。
- dsd 沒給 `rot`／`mirror` 時**不輸出**，讓零件預設生效（這是修正過的 bug：先前寫死 `rotateDeg:0` 會蓋掉零件預設）。

### 3.4 3D 擺放與干涉

擺放採用 dsd 慣例：

1. 斷面沿 +Z 擠出。
2. `rotateZ(rotateDeg)`。
3. 依軸向旋轉：x 軸 `rotateY(π/2)`，y 軸 `rotateX(-π/2)`。
4. 鏡射（世界座標軸）。
5. 把 bbox 最小角平移到 `position`。

干涉用 JSCAD `booleans.intersect` 加 `measureVolume` 計算。產出的 `assembly.jscad.js` 內嵌同一份 `placeSolid`，所以重新執行會得到完全相同的方塊（有測試）。

實測：dsd K9_2F2S 的橫料兩端各插入立料 2 mm。用實心代替管計算是 4 × 624 mm³，觸發 `A_INTERFERENCE_3D`。換成配合正確的 recipe 後結果為 done。

---

## 4. 組立規則 `rules/assembly.rules.json`

| 代號 | 判定 | 觸發條件 |
|---|---|---|
| `A_BOM_MISSING` | fail | BOM 有、圖面沒有 |
| `A_BOM_UNLISTED` | review | 圖面有、BOM 沒有 |
| `A_CODE_CONFLICT` | review | 同一代號、不同幾何（例：Kbase 的「新K6」R2C2 vs R3C4） |
| `A_UNLABELED` | review | 零件沒有標示 |
| `A_INTERFERENCE` | fail | 2D 重疊 > 0.01 mm² |
| `A_KG_DECLARED` | review | 組立重量與申報相差 > 2 % |
| `A_INSTANCE_MISSING` | fail | recipe 的 instance 找不到零件 |
| `A_PLACEMENT_SIZE` | review | 擺放後尺寸與 recipe 不符 > 0.5 mm |
| `A_INTERFERENCE_3D` | fail | 3D 重疊 > 1 mm³ |

重量行的來源優先順序：placement instance → BOM → 不重複零件。

---

## 5. 授權

| 角色 | 權限 |
|---|---|
| member | 執行工作，讀取工作、產出物、圖庫、設定；預覽設定 |
| reviewer | + APPROVE／REJECT |
| admin | + 寫入公司設定 |
| platform（`PLATFORM_ADMINS`） | 所有公司 + global 設定 + 公司檔案（成員與角色） |

`AUTH_MODE` 的行為：

- `iam`：讀取 Cloud Run 已驗證過的 ID token（email，沒有就用 sub）。**只能放在 Cloud Run IAM 後面。**
- `none`：本機開發用，不檢查角色，可用 `x-cad-user` 指定身分。
- 預設值會在不安全時拒絕啟動（fail closed）：
  - 有 `K_SERVICE` 時為 `iam`；
  - 本機為 `none`；
  - 偵測到阿里雲 FC（`FC_FUNCTION_NAME`）但沒有明確設定時，**拒絕啟動**，因為 FC 不會驗證 Google token。

---

## 6. MCP 端點 `POST /mcp`

- 無狀態 JSON-RPC 2.0，支援 `initialize`、`ping`、`tools/list`、`tools/call`。
- 通知回 202；不支援 batch（400）。
- 工具錯誤以 `isError:true` 結果回傳，不使用 JSON-RPC error，客戶端可以直接看到 `E_CONFLICT`、`E_FORBIDDEN`。

| 工具 | 用途 |
|---|---|
| `cadflow_app_info` | 版本、優先順序、種類說明 |
| `cadflow_config_list`、`cadflow_config_get`、`cadflow_config_set`、`cadflow_config_delete`、`cadflow_config_resolve` | 分層設定 |
| `cadflow_recipe_from_dsd` | dsd assembly.v1 → recipe（可預覽） |
| `cadflow_job_run`、`cadflow_job_get`、`cadflow_job_review` | 工作 |
| `cadflow_parts_list`、`cadflow_part_get`、`cadflow_assemblies_list`、`cadflow_assembly_get` | 圖庫 |

命名對齊 dsd：`<app>_<名詞>_<動詞>`。

---

## 7. 變更檔案

| 檔案 | 說明 |
|---|---|
| `src/machine.js` | 重寫：`cadImport` + `dwgMachine`，兩層 bounded spawn，彙總，審核，重試 |
| `src/actors.js` | 重寫：`loadDwg`（快取／轉檔／`importSheet`）、`runPart`、`verifyAssembly`、`persistArtifacts`（`summary@2`、`assembly.json`、`assembly.jscad.js`、圖庫） |
| `src/runner.js` | 重寫：`createRuntime().company(cid)`，三種模式的驗證，recipe 編譯，漂移偵測 |
| `src/config.js` | 新增：分層設定 |
| `src/assembly.js` | 新增：組立事實與規則評估 |
| `src/placement.js` | 新增：3D 擺放與干涉 |
| `src/dsd.js` | 新增：dsd 橋接 |
| `src/authz.js` | 新增：授權 |
| `src/api.js` | 新增：REST 與 MCP 共用的操作 |
| `src/mcp.js` | 新增：MCP 端點 |
| `src/server.mjs` | 重寫路由；`authModeOf()` fail closed |
| `src/store/*` | `getV`／`putV`／`delV`（版本化），`scoped()` 公司前綴 |
| `src/verify.js` | `parseRules()` 通用驗證器（`V`／`A` 前綴），`loadAssemblyRules()` |
| `rules/assembly.rules.json` | 新增：9 條組立規則 |
| `orchestrator/cad_flows.py` | `--company`、job 檔的 `companyId`、`parts`／`assembly`／`counts`、報告 `batch-report@2`；審核者改由 token 決定（移除 `--by`） |
| `gas/CadImport.js` | `CAD_FLOW_COMPANY`、`cadImportAssemblyFromDrive`、`cadConfigResolve` |
| `tools/kbase-verify.js` | 改用公司 API；新增 `--sheet`（一張圖多零件） |
| `deploy.sh`、`s.yaml`、workflow | `AUTH_MODE=iam`、`PLATFORM_ADMINS`、`CONFIG_TTL_MS`；smoke test 改走公司路由（部署 SA 是 platform admin，自建 `gh-smoke` 公司） |
| `.mcp.json`、`src/mcp-stdio.mjs`（新） | Claude Code 專案 MCP：`cad-flow`（本機）與 `cad-flow-cloudrun`（代理，自動帶 gcloud ID token）；`cadflow_job_run` 可以直接給 `{path}`。說明見 `docs/MCP-claude-code.md` |
| `setup-github-cloudrun.sh`（新） | GitHub Actions → Cloud Run 一次性設定：API、bucket、runtime／deploy SA、Artifact Registry、WIF（只信任本 repo），可重複執行；`gh` 已登入時自動設定 secrets／variables／environment |
| `.github/workflows/cad-flow-deploy.yml` | 第一次部署時服務不存在 → 直接建立並以服務網址做 smoke test；之後走 canary → smoke → 切流量 |
| `test/fixtures/Kbase.dwg`、`Kbase.dxf.gz`、`dsd/K9_2F2S.json` | 真實型錄圖（62 零件）與真實 dsd 資料 |

---

## 8. 真實資料驗證

| 案例 | 結果 |
|---|---|
| Kbase 型錄（一張 DWG，62 零件），透過 CadCraft | 52 pass、4 review（K11、K6N、新K6 ×2：`V_CAVITY_ZERO_WALL`）、6 error（H12、K1L、GS-h型間距軌道、落地平貼上三軌、2 個無標示）→ 工作 `E_UNKNOWN_DWG_PATTERN`，每個零件都有報告。DWG 約 4.6 s（含轉檔），DXF 約 1.9 s，快取重跑約 0.2 s |
| 同上，`exclude` 6 個失敗零件 | review：`A_CODE_CONFLICT`（新K6）、`A_UNLABELED`；APPROVE 後 170 個產出物、48 個圖庫零件 |
| dsd K9_2F2S → recipe → 3D 擺放 | 4 個 instance、`glass` 略過；`A_INTERFERENCE_3D`（4 × 624 mm³） |

`docs/runs/kbase-sheet.json` 是 `node tools/kbase-verify.js --sheet test/fixtures/Kbase.dwg` 的完整輸出。

---

## 9. 已知限制與後續

1. **FC 尚不可用於多公司**：`oss://` store 還沒實作；FC 上需要先放一個會驗證 JWT 的閘道，再設定 `AUTH_MODE=iam`。服務在 FC 沒有設定時會拒絕啟動。
2. `file://` store 的版本鎖只在單一行程內有效，多 instance 請用 GCS。
3. 3D 干涉使用 2D 斷面擠出的實體；dsd 的「插入 2 mm」是設計意圖時，需要在 recipe 的 `position`、`length` 或規則 patch 中處理（例如提高 `volumeTol_mm3` 或停用 `A_INTERFERENCE_3D`）。
4. huge 模式最多 200 張圖；請求本體上限 32 MB，大量圖面請用 `gs://` URI，讓服務直接從 bucket 讀取。
5. MCP 為無狀態 HTTP，沒有 SSE／串流；長工作請用 `cadflow_job_get` 輪詢。
6. 破壞性 API 變更：外部若有直接呼叫 `/v1/jobs` 的客戶端，需要改成公司路由。

---

## 10. 測試

詳見 `docs/TEST-REPORT-cad-flow-multi-company.md`。

| 套件 | 沒有 CadCraft（CI） | 有 CadCraft |
|---|---|---|
| Node `node:test` | 121 項：118 pass、3 skip、0 fail | 121 項：121 pass、0 fail |
| Python pytest（含 Prefect → 真實服務 ×2 instance 端對端） | 10 pass | 10 pass |

🤖 Generated with [Claude Code](https://claude.com/claude-code)
