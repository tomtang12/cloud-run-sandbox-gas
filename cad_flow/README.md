# cad_flow · DWG／DXF → JSCAD 3D → 由實體反求 2D 並與原圖驗證（Cloud Run + XState + GCS + Prefect）

把 PrefectcompileAI 的 DWG 匯入管線搬上 Google Cloud Run：

```
Prefect（orchestrator/cad_flows.py）      找工作、扇出、只重試暫時性錯誤（503）、審核流程、批次報告
  └─ HTTPS + Google ID token
     Cloud Run：cad-flow（src/server.mjs）   無狀態；一個請求 = 一個 XState actor
       └─ XState v5 cadImportMachine（src/machine.js）
            importing   每個 source 動態產生一個子 actor：DWG→DXF（CadCraft，同行程）＋編譯好的斷面匯入器
            modeling    每個斷面動態產生一個子 actor：JSCAD 擠出 → 由實體端面反求 2D
            verifying   json-rules-engine（rules/verify.rules.json）：pass / review / fail
            awaitingReview ──（快照存 GCS，任何 instance 都能 APPROVE / REJECT）
            persisting  唯一寫入：<key>.jscad.js、<key>.projection.svg、<key>.verify.json、summary.json
       └─ Actor store（src/store/）  STORE_URL = gs://bucket/prefix | file:///dir | memory:
            jobs/<id>/state.json      每次狀態變化的檢查點（含歷程）
            jobs/<id>/snapshot.json   暫停中的 XState 快照（getPersistedSnapshot）
            jobs/<id>/claims/<pause>  恢復權：ifGenerationMatch=0，同一個暫停只有一個 instance 能恢復
            jobs/<id>/result.json     最終結果（冪等：同輸入同版本直接回快取）
            jobs/<id>/artifacts/*
```

## 為什麼選 opt1（Prefect + XState），json-rules-engine 只用在驗證

| | opt1：Prefect + XState | opt2：Prefect + jsonrules-pr 規則引擎 |
|---|---|---|
| 動態子 actor（每個 DWG／每個斷面一個） | 原生 `spawnChild` | 自寫直譯器模擬（`ruleFlowRunner.js` 413 行） |
| 暫停 → 存 GCS → 別的 instance 恢復 | 原生 `getPersistedSnapshot()` / `createActor({ snapshot })` | 需自己維持與 XState 快照位元組相容 |
| 要維護的引擎程式碼 | 0（套件） | 413 行＋等價測試 |
| 非工程師改規則 | 不適合改「流程」 | 適合 |

結論：**流程用 XState**（Cloud Run 上最少自有程式碼、快照原生可攜）；**驗證門檻用 json-rules-engine**（門檻是資料，
不是流程；可用 json-rule-editor 編輯）。Prefect 不放進 Cloud Run 服務（Python＋Node 同映像太重），放在 Cloud Run Job
或 Prefect worker，透過 HTTP 呼叫服務。

## 2D 驗證：比對什麼

由 JSCAD 實體的**端面**（z=0、z=L 的實際多邊形）反求 2D 輪廓，再與原圖匯入結果比較：

| 規則 | 嚴重度 |
|---|---|
| 面積差 > 0.5 % | fail `V_AREA_MISMATCH` |
| 面積差 0.1 %–0.5 % | review `V_AREA_DRIFT` |
| 外框差 > 0.05 mm | fail `V_BBOX_MISMATCH` |
| 模型腔室多於原圖，或腔室少且面積不同 | fail `V_CAVITY_MISMATCH` |
| 腔室少但面積相同（原圖用零厚度線分隔腔室） | review `V_CAVITY_ZERO_WALL` |
| 體積 ≠ 斷面積 × 長度（> 0.1 %） | fail `V_VOLUME_MISMATCH` |
| 兩端面不一致 | fail `V_CAPS_MISMATCH` |
| 原圖尺寸值 ≠ 實量 | review `V_DIM_VALUE` |
| 原圖中貼在幾何上的尺寸，不在模型輪廓上 | review `V_DIM_UNANCHORED` |
| 申報 kg/m 差 > 2 % | review `V_KGPM_DECLARED` |
| 匯入器丟棄圖元 | review `V_DROPPED_ENTITIES` |

## 指令

```bash
cd cad_flow
npm ci
npm test                                   # 139 項 node:test（沒有 CadCraft 時 3 項真實 DWG 測試會略過）
CADCRAFT_PKG=/path/to/@getcadcraft/mcp npm test     # 含真實 DWG 轉換

# Prefect（Python 3.12）
python -m venv .venv && .venv/bin/pip install -r orchestrator/requirements.txt -r orchestrator/requirements-dev.txt
.venv/bin/python -m pytest -v orchestrator/tests    # 10 項，含「Prefect → 真實 node 服務 × 2 instance」端對端

# 本機服務
STORE_URL=file:///tmp/cadflow AUTH_MODE=none node src/server.mjs
python -m orchestrator.cad_flows --company acme --inbox jobs/ --service http://localhost:8080 --report out/report.json
python -m orchestrator.cad_flows --company acme --review K11-001 --decision APPROVE --note "舊模具" --service http://localhost:8080

# 逐項驗收（對真實 server 行程；不需要網路或 GCP）
node tools/verify-routes.mjs               # 26 個路由 × 6 種角色，加上公司隔離、路徑穿越、大小上限、重啟後審核
node tools/verify-gas.mjs                  # gas/CadImport.js 的每個公開函式
node tools/mcp-fullflow.mjs                # 14 個 MCP 工具的讀寫

# 圖庫回歸（與獨立參考值比較）
node tools/kbase-verify.js --dir <dxf 或 dwg 資料夾> --ref _reference.json --out docs/runs/kbase.json
node tools/kbase-verify.js --sheet test/fixtures/Kbase.dwg --out docs/runs/kbase-sheet.json   # 一張圖多零件

# 部署（建立 bucket、只對該 bucket 有權限的服務帳號、私有 Cloud Run 服務）
PROJECT_ID=my-proj GH_REPO=owner/repo bash setup-github-cloudrun.sh   # GitHub Actions → Cloud Run 一次性設定（Cloud Shell）
PROJECT_ID=my-proj bash deploy.sh      # CadCraft 自動從 npm 取得；詳見 docs/DEPLOY-cloudrun-vs-aliyun-fc.md（Cloud Run / 阿里雲 FC / GitHub Actions）
```

Google Workspace 端：`gas/CadImport.js`（Script Property `CAD_FLOW_COMPANY`；`cadImportFromDrive(fileId, 1000)`、`cadImportAssemblyFromDrive([id1, id2], 1000, {assemblyCode})`、`cadReview(jobId, 'APPROVE')`）。

Claude Code：repo 根目錄的 `.mcp.json` 提供 `cad-flow`（本機）與 `cad-flow-cloudrun`（代理到 Cloud Run）兩個 MCP server，見 `docs/MCP-claude-code.md`。

多公司、三種匯入模式、分層設定（global → company → recipe → part）、dsd 橋接與 MCP 端點：見 `docs/PR-cad-flow-multi-company-config.md`。

## 路由（全部以公司為範圍）

| 方法 | 路徑 | 角色 |
|---|---|---|
| GET | `/health`（本機和 FC 也可以用 `/healthz`；Cloud Run 會自己攔截結尾是 z 的路徑並回 404） | 不需 |
| GET／PUT | `/v1/companies/:cid` | member 讀；platform 寫 |
| POST | `/v1/companies/:cid/jobs` | member |
| GET | `/v1/companies/:cid/jobs/:id`、`…/artifacts/:name` | member |
| POST | `/v1/companies/:cid/jobs/:id/events`（APPROVE／REJECT） | reviewer |
| GET | `/v1/companies/:cid/parts[/:code]`、`/assemblies[/:code]` | member |
| GET／PUT／DELETE | `/v1/companies/:cid/config/:kind[/:name]`（`?preview=1`） | member 讀、預覽；admin 寫 |
| POST | `/v1/companies/:cid/config/resolve`、`/config/recipe/:id/from-dsd` | member（寫入 admin） |
| GET／PUT／DELETE | `/v1/config/:kind[/:name]`（global 層） | 讀：任何人；寫：platform |
| POST | `/mcp`（JSON-RPC 2.0，`cadflow_*` 工具） | 同上 |

舊的 `/v1/jobs` 已移除（404）。

## HTTP 契約

| 回應 | 意義 | Prefect |
|---:|---|---|
| 200 | done／rejected | 記錄 |
| 202 | awaitingReview（快照已存 GCS） | 告警，等 `cad-review` |
| 422 | 確定性失敗（E_UNKNOWN_DWG_PATTERN、E_VERIFY_FAILED、E_CONVERTER_MISSING…） | **不重試** |
| 503 | 暫時性失敗（GCS 5xx/429 用盡 actor 內重試、轉檔引擎崩潰） | 重試 3 次（2s／10s／30s） |
| 409 | 同一暫停已被其他 instance 認領、暫停後模組／設定版本變更（E_MODULE_DRIFT），或設定寫入版本過期（E_CONFLICT） | 記錄 |
| 401／403 | 沒有 ID token／不是該公司成員或角色不足 | **不重試** |
