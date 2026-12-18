# cad-flow 部署手冊：Google Cloud Run 與阿里雲函數計算 FC 3.0

> 適用分支：`feat/cad-flow-xstate-gcs`
> 服務程式碼：`cad_flow/`（Node 22 + XState + JSCAD + json-rules-engine + CadCraft）
> 日期：2026-12-13

## 0. 結論

| 問題 | 答案 |
|---|---|
| 部署到哪裡？ | **主推 Google Cloud Run**。程式碼、`deploy.sh`、GCS actor store、GAS 與 Prefect 的 ID token 驗證都已完成，可以直接部署。 |
| 阿里雲 FC 可以嗎？ | 可以，用「自訂容器（Custom Container）」部署同一個 Docker image，但要改 **3 個地方**（見第 3.2 節）。最重要的是新增 OSS actor store，因為目前只支援 `gs://`、`file://`、`memory:`。 |
| 修改後怎麼重新部署？ | 依修改內容分成 4 條路徑，從 20 秒到 5 分鐘不等（見第 4 節）。 |
| 有沒有快速方法？ | 有：<br>① 驗證門檻改放到雲端儲存並掛載進容器，改規則**不必重建 image**。<br>② 自己建 image 並推送後用 `--image` 部署，比 `--source` 快。<br>③ 推送 tag 時由 GitHub Actions 自動部署。<br>④ 本機用 `node --watch` 搭配 `file://` store 開發，完全不用部署。 |

選擇建議：

- **使用者與資料在台灣或海外，搭配 Google Workspace／GAS** → 用 Cloud Run。
- **使用者在中國大陸**，或資料必須留在大陸（需 ICP／資料合規） → 用 FC。兩邊共用同一份程式碼與 image，只差 store 和驗證方式。

---

## 1. 架構回顧

```
 GAS (CadImport.js) ─┐                      ┌── GCS / OSS（actor store）
 Prefect flow ───────┼─ HTTPS + 身分驗證 ──► cad-flow 容器 ──┤   jobs/<id>/snapshot.json   暫停快照
 curl / 其他系統 ────┘     (Cloud Run / FC)                   │   jobs/<id>/state.json      目前狀態
                                                              │   jobs/<id>/result.json     結果
                                                              │   jobs/<id>/artifacts/*     .jscad.js / .svg / verify.json
                                                              └── claims/<pauseId>.json     恢復搶占鎖
```

- **容器本身不保存狀態**：任何 instance 都能接手暫停中的工作，所以可以自動擴縮到 0。
- **actor store 只需要 5 個方法**：get、put、putIfAbsent、del、list。`putIfAbsent` 必須是原子操作，因為恢復搶占要靠它保證只有一個 instance 成功。
  - GCS 用 `ifGenerationMatch: 0` 實作。
  - OSS 對應的是 `x-oss-forbid-overwrite: true`。
- **用環境變數設定，不必改程式碼**：

| 變數 | 預設值 | 說明 |
|---|---|---|
| `PORT` | 8080 | 監聽埠 |
| `STORE_URL` | `memory:` | 狀態存放位置；生產環境必須設定 |
| `CADCRAFT_PKG` | `vendor/cadcraft` | DWG 轉檔引擎的位置 |
| `VERIFY_RULES` | `rules/verify.rules.json` | 驗證規則檔 |
| `AUTH_MODE` | 有 `K_SERVICE`（Cloud Run）時 `iam`，否則 `none` | `none` 只供本機開發：不檢查角色，可用 `x-cad-user` 標頭指定身分 |
| `PLATFORM_ADMINS` | 空 | 平台管理員 email（`;` 或 `,` 分隔） |
| `CONFIG_TTL_MS` | 10000 | 分層設定的快取時間 |
| `MAX_BODY_MB` | 32 | 請求本體上限 |

---

## 2. Google Cloud Run（主推）

### 2.1 一次性準備

```bash
# 本機需要：gcloud CLI（已登入）、bash；DWG 支援還需要 CadCraft 套件
gcloud auth login
gcloud config set project <PROJECT_ID>
```

需要的權限：Owner，或是 Run Admin + Storage Admin + Service Account Admin + Cloud Build Editor。

### 2.2 第一次部署（一行）

```bash
cd cloud-run-sandbox-gas
PROJECT_ID=<PROJECT_ID> REGION=asia-east1 bash cad_flow/deploy.sh
# 沒有設定 CADCRAFT_PKG 時，會自動從 npm 下載 @getcadcraft/mcp@0.13.0（公開套件，Apache-2.0）到 vendor/cadcraft
```

`deploy.sh` 會依序執行下列步驟，每一步都可以重複執行：

1. 啟用 Run、Cloud Build、Artifact Registry、Storage 這 4 個 API。
2. 建立 bucket `<PROJECT_ID>-cad-flow`：統一存取權限，並禁止公開存取。
3. 建立服務帳號 `cad-flow-runtime`，**只在這個 bucket** 上授予 `roles/storage.objectUser`。
4. 準備 CadCraft：有設定 `CADCRAFT_PKG` 就從該資料夾複製，否則從 npm 下載。放在 `vendor/cadcraft`，這個資料夾在 `.gitignore` 裡，不會進 git。
5. 執行 `gcloud run deploy --source .`：由 Cloud Build 建置 Dockerfile，部署成私有服務。參數如下：

| 參數 | 值 | 原因 |
|---|---|---|
| CPU／記憶體 | 2 vCPU／2 GiB | JSCAD 布林運算加上 CadCraft WASM |
| `concurrency` | 4 | 運算密集，限制每個 instance 同時處理的請求數 |
| `timeout` | 300 秒 | 大型 DWG 轉檔較慢 |
| `min-instances` | 0 | 閒置時不收費 |
| `--cpu-boost` | 開啟 | 縮短冷啟動 |
| `STORE_URL` | `gs://<bucket>/cad-flow` | 狀態存放位置 |
| `AUTH_MODE` | `iam` | 服務自己驗證 `X-Cad-Id-Token` 的 Google 簽章、audience 和期限，再依公司角色授權 |
| `PLATFORM_ADMINS` | 執行 deploy.sh 的 gcloud 帳號 | 平台管理員（`;` 分隔）：建立公司、寫 global 設定 |
| `CONFIG_TTL_MS` | `10000` | 設定快取秒數；resume 一律讀最新版 |

部署完成後會印出服務 URL。驗證方式：

```bash
URL=$(gcloud run services describe cad-flow --region asia-east1 --format 'value(status.url)')
TOKEN=$(gcloud auth print-identity-token)
curl -s -H "Authorization: Bearer $TOKEN" $URL/health    # 不能用 /healthz：Cloud Run 保留結尾是 z 的路徑，會直接回 404

# 送一個 DXF
B64=$(base64 -w0 cad_flow/test/fixtures/K1.dxf)
printf '{"jobId":"smoke-1","material":"AL6063-T5","length":1000,"declared":{"kgPerM":0.707},"sources":{"section":{"name":"K1.dxf","base64":"%s"}}}' "$B64" > job.json
# 先由平台管理員（PLATFORM_ADMINS，預設是執行 deploy.sh 的 gcloud 帳號）建立公司與成員
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H "X-Cad-Id-Token: $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"ACME","members":{"qa@acme.com":"reviewer","dev@acme.com":"member"}}' $URL/v1/companies/acme
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "X-Cad-Id-Token: $TOKEN" -H 'content-type: application/json' --data-binary @job.json $URL/v1/companies/acme/jobs
# 預期：HTTP 200，內容包含 "verdict":"pass"
curl -s -H "Authorization: Bearer $TOKEN" -H "X-Cad-Id-Token: $TOKEN" $URL/v1/companies/acme/jobs/smoke-1/artifacts/section.projection.svg
```

### 2.3 授權呼叫者

服務設定了 `--no-allow-unauthenticated`，所以呼叫者需要 `roles/run.invoker`：

```bash
# GAS 執行者（使用者帳號）
gcloud run services add-iam-policy-binding cad-flow --region asia-east1 \
  --member user:someone@example.com --role roles/run.invoker
# Prefect（Cloud Run Job 使用的服務帳號）
gcloud run services add-iam-policy-binding cad-flow --region asia-east1 \
  --member serviceAccount:prefect-runner@<PROJECT_ID>.iam.gserviceaccount.com --role roles/run.invoker
```

Cloud Run IAM（`roles/run.invoker`）只決定「能不能打到服務」；能對哪間公司做什麼，由 cad-flow 讀 ID token 的 email，再查 `companies/<cid>/company.json` 的角色（member／reviewer／admin）。

GAS 端：在 Script Properties 設定 `CAD_FLOW_URL=<URL>`、`CAD_FLOW_COMPANY=acme`，然後呼叫 `cadImportFromDrive(fileId, 1000)`。

### 2.4 Prefect 編排

在本機或 VM 上執行：

```bash
pip install -r cad_flow/orchestrator/requirements.txt
python -m orchestrator.cad_flows --company acme --inbox ./inbox --service $URL --auth
```

想放到雲端時，把 `orchestrator/` 包成 Cloud Run **Job**，再用 Cloud Scheduler 定時觸發。

### 2.5 費用估算

- 以 asia-east1、2 vCPU／2 GiB、每件約 3 秒計算：
  - 每月 1 萬件約 9 萬 vCPU 秒，大多落在免費額度內。
  - GCS 儲存費用可以忽略。
- 因為 `min-instances=0`，閒置時是 0 元，代價是冷啟動約 2–4 秒。
- 若要消除冷啟動，設定 `--min-instances 1`，每月約多 US$15–30。

---

## 3. 阿里雲函數計算 FC 3.0

### 3.1 對應關係

| Google Cloud | 阿里雲 | 備註 |
|---|---|---|
| Cloud Run service | FC 3.0 函數（自訂容器）+ HTTP 觸發器 | 同一個 Dockerfile |
| Artifact Registry | ACR 容器鏡像服務（個人版或企業版） | 必須和 FC 在**同一地域** |
| GCS | OSS | **需要新增 store 實作**（見 3.2 ①） |
| 服務帳號 + IAM | RAM 角色（函數角色）+ STS 臨時憑證 | 憑證會以環境變數注入 |
| `--no-allow-unauthenticated` + ID token | 觸發器 `authType: function`（簽名）或自建 Bearer token | GAS 和 Prefect 的驗證都要改 |
| `gcloud run deploy` | Serverless Devs `s deploy`（fc3 元件） | 也可以在主控台操作 |
| GCS FUSE volume | OSS 掛載 | 用來放規則檔（見第 4 節） |

### 3.2 需要修改的程式（3 處）

#### ① 新增 `src/store/oss.js`

這是必要的修改。下面是範例草稿，約 70 行，套用到 repo 時要補單元測試：

```js
'use strict';
// STORE_URL=oss://bucket/prefix   憑證：FC 函數角色注入的 STS（ALIBABA_CLOUD_*）環境變數
const { conflict } = require('./memory');

class OssStore {
  constructor(bucket, prefix = '', opts = {}) {
    const OSS = require('ali-oss');
    const env = process.env;
    this.client = opts.client || new OSS({
      bucket,
      region: env.OSS_REGION,                       // 例：oss-cn-hangzhou
      internal: env.OSS_INTERNAL === '1',           // 同地域走內網：免流量費、較快
      accessKeyId: env.ALIBABA_CLOUD_ACCESS_KEY_ID,
      accessKeySecret: env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
      stsToken: env.ALIBABA_CLOUD_SECURITY_TOKEN,
      refreshSTSTokenInterval: 300000,
      refreshSTSToken: async () => ({
        accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
        accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
        stsToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
      }),
    });
    this.prefix = prefix.replace(/\/+$/, '');
  }
  k(name) { return this.prefix ? `${this.prefix}/${name}` : name; }
  wrap(e) {
    if (e.status === 409 || e.code === 'FileAlreadyExists') return conflict(e.message);
    const retryable = !e.status || e.status === 429 || e.status >= 500;
    return Object.assign(new Error(`OSS: ${e.message}`), { code: 'E_STORE', retryable, status: retryable ? 503 : 500 });
  }
  async get(name) {
    try { return (await this.client.get(this.k(name))).content; }
    catch (e) { if (e.status === 404) return null; throw this.wrap(e); }
  }
  async put(name, data, type = 'application/json') {
    try { await this.client.put(this.k(name), Buffer.from(data), { mime: type }); } catch (e) { throw this.wrap(e); }
  }
  async putIfAbsent(name, data, type = 'application/json') {   // 原子操作：已存在時 OSS 回 409 FileAlreadyExists
    try { await this.client.put(this.k(name), Buffer.from(data), { mime: type, headers: { 'x-oss-forbid-overwrite': 'true' } }); }
    catch (e) { throw this.wrap(e); }
  }
  async del(name) {
    try { await this.client.delete(this.k(name)); } catch (e) { if (e.status !== 404) throw this.wrap(e); }
  }
  async list(pfx) {
    const out = []; let token;
    do {
      const r = await this.client.listV2({ prefix: this.k(pfx), 'continuation-token': token, 'max-keys': 1000 });
      for (const o of r.objects || []) out.push(o.name.slice(this.prefix ? this.prefix.length + 1 : 0));
      token = r.nextContinuationToken;
    } while (token);
    return out;
  }
}
module.exports = { OssStore };
```

再到 `src/store/index.js` 的 `createStore` 加一個分支：

```js
if (u.startsWith('oss://')) { const [bucket, ...p] = u.slice(6).split('/'); return new OssStore(bucket, p.join('/'), opts); }
```

最後執行 `npm i ali-oss`。測試可以照抄 `test/store.test.js` 的 GCS 部分，用假 client 模擬 409、404、503。

#### ② 來源讀取：`src/server.mjs` 的 `makeReadUri`

- 目前只接受**同一個 bucket** 的 `gs://` URI，要再加上 `oss://`，同樣只允許自己的 bucket。
- 上傳超過約 24 MB 的 DWG 時，base64 編碼後會超過 32 MB，這時一定要先放到 OSS 再傳 URI。

#### ③ 呼叫端驗證

FC 不認 Google ID token，二選一：

- **A. 觸發器 `authType: function`**：用阿里雲簽名。Python 端可以用阿里雲 SDK 簽名；GAS 端要自己實作簽名，比較麻煩。
- **B. 觸發器 `authType: anonymous` 加上服務內檢查**（建議，最簡單）：
  - 在 `server.mjs` 開頭檢查 `Authorization: Bearer <CAD_FLOW_TOKEN>`。token 放在 FC 的加密環境變數或 KMS。
  - Prefect：在 `cad_flows.py` 新增 `--auth token` 模式，`TOKEN_FN` 回傳固定 token。
  - GAS：從 `PropertiesService` 讀取 token。

> Cloud Run 版不需要 ③，因為 Google 前端已經驗證過 ID token。

> **多公司授權（本版新增）之後的注意事項**：B 方案的共用 token 只能證明「是我們的呼叫端」，分不出是哪位使用者，
> 因此無法對應公司角色（member／reviewer／admin）。在 FC 上要做多公司，需要在前面放一個會驗證 JWT 的 API 閘道，
> 再設定 `AUTH_MODE=iam`。服務在 FC（偵測到 `FC_FUNCTION_NAME`）且沒有明確設定 `AUTH_MODE` 時會**拒絕啟動**，
> 避免在沒有驗證的情況下信任偽造的 token，或完全略過角色檢查。

### 3.3 部署步驟

```bash
# 1) 建置並推送 image 到 ACR（以杭州、個人版為例）
docker login --username=<阿里雲帳號> registry.cn-hangzhou.aliyuncs.com
(cd cad_flow && npm pack @getcadcraft/mcp@0.13.0 --silent && mkdir -p vendor/cadcraft && tar xzf getcadcraft-mcp-*.tgz -C vendor/cadcraft --strip-components 1)
docker build -t registry.cn-hangzhou.aliyuncs.com/<namespace>/cad-flow:v1 cad_flow
docker push registry.cn-hangzhou.aliyuncs.com/<namespace>/cad-flow:v1

# 2) 建立 OSS bucket（私有）和 RAM 角色
#    角色信任 fc.aliyuncs.com；權限只給 oss:GetObject/PutObject/DeleteObject/ListObjects，資源限定 acs:oss:*:*:<bucket>/*
#    在 bucket 設定生命週期規則：claims/ 前綴 30 天後刪除

# 3) 安裝 Serverless Devs 並部署
npm i -g @serverless-devs/s
s config add --AccessKeyID <AK> --AccessKeySecret <SK> -a default
cd cad_flow && FC_REGION=cn-hangzhou ALIYUN_UID=<UID> OSS_BUCKET=<bucket> \
  FC_IMAGE=registry-vpc.cn-hangzhou.aliyuncs.com/<namespace>/cad-flow:v1 CAD_FLOW_TOKEN=<token> \
  s deploy -y -t s.yaml
```

`cad_flow/s.yaml` 已經加入 repo，數值從環境變數讀取（`FC_REGION`、`ALIYUN_UID`、`OSS_BUCKET`、`FC_IMAGE`、`CAD_FLOW_TOKEN`）。下面是展開後的內容，正式使用前請用 `s cli fc3 -h` 或官方文件確認欄位名稱：

```yaml
edition: 3.0.0
name: cad-flow
access: default
resources:
  cad-flow:
    component: fc3
    props:
      region: cn-hangzhou
      functionName: cad-flow
      runtime: custom-container
      cpu: 2
      memorySize: 2048
      diskSize: 512
      timeout: 300
      instanceConcurrency: 4            # 對應 Cloud Run 的 --concurrency 4
      role: acs:ram::<UID>:role/cad-flow-runtime
      environmentVariables:
        PORT: "8080"
        STORE_URL: oss://<bucket>/cad-flow
        OSS_REGION: oss-cn-hangzhou
        OSS_INTERNAL: "1"
        MAX_BODY_MB: "32"
        CAD_FLOW_TOKEN: ${env('CAD_FLOW_TOKEN')}
      customContainerConfig:
        image: registry-vpc.cn-hangzhou.aliyuncs.com/<namespace>/cad-flow:v1
        port: 8080
      triggers:
        - triggerName: http
          triggerType: http
          triggerConfig:
            authType: anonymous           # 由服務自己檢查 Bearer token（3.2 ③ B）
            methods: [GET, POST]
```

驗證方式：

```bash
curl -s -H "Authorization: Bearer $CAD_FLOW_TOKEN" https://<觸發器網址>/healthz
```

> 中國大陸地域的預設 `*.fcapp.run` 網域主要用於測試。正式對外服務要綁定已完成 ICP 備案的自訂網域。

### 3.4 FC 注意事項

- **冷啟動**：image 約 400 MB（包含 CadCraft），首次拉取較慢。改善方式：
  - 使用 ACR 企業版的**鏡像加速**。
  - 設定**預留實例**（provisioned）1 個，效果等同 `min-instances 1`。
- **請求大小上限**：HTTP 觸發器有上限，以官方文件為準。大檔一律先上傳到 OSS，再用 `oss://` URI 送出。
- **與 Cloud Run 並存**：同一個 image 可以同時部署到兩邊，只有環境變數 `STORE_URL` 不同。但兩邊的 store **不共用**，同一個 jobId 在兩邊是兩件工作。

---

## 4. 修改後如何重新部署，以及快速方法

先判斷改了什麼，再選擇路徑：

| 修改內容 | Cloud Run | FC | 耗時 |
|---|---|---|---|
| **A. 只改環境變數**（如 `MAX_BODY_MB`、CPU、記憶體） | `gcloud run services update cad-flow --region asia-east1 --update-env-vars MAX_BODY_MB=48` | `s deploy` 或在主控台修改 | **約 20 秒**，不重建 image |
| **B. 只改驗證門檻**（`rules/verify.rules.json`） | 規則放在 GCS 並掛載（4.1），上傳後執行 `services update` 產生新 revision | 規則放在 OSS 並掛載，上傳後重新部署設定 | **約 30 秒**，不重建 image |
| **C. 改程式碼**（`src/`） | 本機 build 並 push，再執行 `deploy --image`（4.2） | `docker build/push` 後執行 `s deploy` | **1–2 分鐘** |
| **D. 改依賴或 CadCraft 版本** | `deploy.sh`（`--source`，由 Cloud Build 建置） | 重建 image | 3–6 分鐘 |

每次修改都要先在本機跑測試：

```bash
cd cad_flow && npm test                       # 73–75 個 Node 測試，約 10 秒
.venv/Scripts/python -m pytest orchestrator/tests -q   # 8 個 Prefect 測試（有改編排時才需要）
```

### 4.1 快速方法①：規則外置，改門檻不必重建

這個方法**不用改程式碼**，因為 `VERIFY_RULES` 本來就可以指定路徑，而且規則是在啟動時讀取一次。

Cloud Run 一次性設定（把 GCS 掛載為唯讀 volume）：

```bash
gcloud storage cp cad_flow/rules/verify.rules.json gs://<bucket>/rules/verify.rules.json
gcloud run services update cad-flow --region asia-east1 \
  --add-volume name=rules,type=cloud-storage,bucket=<bucket>,readonly=true \
  --add-volume-mount volume=rules,mount-path=/mnt/b \
  --update-env-vars VERIFY_RULES=/mnt/b/rules/verify.rules.json
```

之後每次改門檻：

```bash
# 先在本機確認規則檔有效，並跑回歸測試
VERIFY_RULES=$PWD/my.rules.json npm test
node tools/kbase-verify.js --dir <kbase DXF 資料夾> --ref <reference.json>   # 53 件回歸
gcloud storage cp my.rules.json gs://<bucket>/rules/verify.rules.json
gcloud run services update cad-flow --region asia-east1 --update-env-vars RULES_REV=$(date +%s)   # 產生新 revision，重新讀取規則
```

FC：使用函數的「OSS 掛載」功能，掛到 `/mnt/b`，其餘步驟相同。

> ⚠️ **規則版本漂移**：規則檔的 sha256 前 16 碼會記在 `versions.verifyRules`。改規則之後：
> - **暫停中的工作**再按 APPROVE 會收到 `409 E_MODULE_DRIFT`，這是刻意的保護：暫停時用的是舊門檻。處理方式有兩種：
>   - 重新送出工作（建議）。
>   - 恢復時帶 `allowDrift: true`，強制沿用。
> - **已完成的工作**再次送出時，不會命中快取，會用新規則重算，這也是正確的行為。

### 4.2 快速方法②：自己 build，用 `--image` 部署

`--source` 每次都要把整個資料夾（包含 73 MB 的 CadCraft）上傳到 Cloud Build，從頭建置。改用本機或 CI 的 docker build 可以利用分層快取：

- Dockerfile 已經調整成**依變動頻率排序**：`vendor/` → `rules/` → `src/`。
- 只改 `src/` 時，只會重建最後一層，push 只需幾 KB。

```bash
REPO=asia-east1-docker.pkg.dev/<PROJECT_ID>/cloud-run-source-deploy/cad-flow
TAG=$(git rev-parse --short HEAD)
gcloud auth configure-docker asia-east1-docker.pkg.dev
docker build -t $REPO:$TAG cad_flow && docker push $REPO:$TAG
gcloud run deploy cad-flow --region asia-east1 --image $REPO:$TAG      # 其他設定沿用上一個 revision
```

沒有 docker 時，可以用 Cloud Build 並開啟 kaniko 快取：

```bash
gcloud config set builds/use_kaniko True
gcloud builds submit cad_flow --tag $REPO:$TAG
```

### 4.3 快速方法③：灰度發布與秒級回滾

```bash
# 新版先不接流量，用 tag 網址測試
gcloud run deploy cad-flow --region asia-east1 --image $REPO:$TAG --no-traffic --tag canary
curl -H "Authorization: Bearer $(gcloud auth print-identity-token)" https://canary---cad-flow-xxxx.a.run.app/health
# 確認沒問題後切換全部流量
gcloud run services update-traffic cad-flow --region asia-east1 --to-latest
# 出問題時立刻切回舊版（約 5 秒）
gcloud run revisions list --service cad-flow --region asia-east1
gcloud run services update-traffic cad-flow --region asia-east1 --to-revisions cad-flow-00007-abc=100
```

FC 對應的做法：

- 用**版本（version）加別名（alias）**，例如 `prod` 指向 v3，再對 v4 設定灰度權重。
- 回滾就是把 alias 改回舊版本。

這種方法可以安全切換，是因為狀態都在 GCS／OSS：新舊 revision 讀寫的是同一份 store，進行中的工作不會遺失。只有規則或匯入器版本改變時，才會觸發 4.1 提到的漂移保護。

### 4.4 快速方法④：GitHub Actions 自動部署（推送 tag 就部署）

程式碼已經在 GitHub 上時，這是最省事的方法。完整設定步驟見**第 7 節**。設定完成後，發布只要：

```bash
git tag cad-flow-v1.0.1 && git push origin cad-flow-v1.0.1
```

推送後會依序執行：測試 → 建置 image → 部署 Cloud Run（先部署為不接流量的 canary，smoke test 通過後才切換流量）→ 部署 FC（如有啟用）。

### 4.5 快速方法⑤：本機開發，完全不用部署

```bash
cd cad_flow
STORE_URL=file://$PWD/out/store CADCRAFT_PKG=/path/to/@getcadcraft/mcp node --watch src/server.mjs
# 存檔後自動重啟；用 curl 或 Prefect（--service http://localhost:8080 --auth none）測試
```

`file://` store 與 GCS store 的行為由相同的單元測試保證一致，包括 putIfAbsent 的衝突處理。大部分問題在本機就能重現。

---

## 5. 部署檢查清單

| # | 檢查項目 | Cloud Run | FC |
|---|---|---|---|
| 1 | `npm test` 全部通過 | ✅ 必要 | ✅ 必要 |
| 2 | CadCraft 已放入 `vendor/cadcraft`；否則 DWG 會回 422 `E_CONVERTER_MISSING`，但 DXF 仍可處理 | ✅ | ✅ |
| 3 | `STORE_URL` 指向私有 bucket；**生產環境不可以用 `memory:`** | `gs://` | `oss://`（需要 3.2 ①） |
| 4 | 執行身分只對這個 bucket 有物件讀寫權限 | 服務帳號 + `storage.objectUser` | RAM 角色，權限限定該 bucket |
| 5 | 服務不公開；呼叫端已授權 | `run.invoker` | Bearer token 或簽名（3.2 ③） |
| 6 | `claims/` 已設定 30 天生命週期規則 | 建議 | 建議 |
| 7 | `GET /health` 回 200（Cloud Run 上不能用 `/healthz`），`tools/smoke.sh` 全部通過 | ✅ | ✅ |
| 8 | 規則變更前已跑 kbase 53 件回歸（`tools/kbase-verify.js`） | ✅ | ✅ |

## 6. 目前狀態與限制

- Cloud Run：程式碼與腳本已完成，所有單元測試和端對端測試都在本機通過。**還沒有在真實的 GCP 專案部署過**，因為這台機器沒有 gcloud 和 docker。
- 阿里雲 FC：本文件中的 `oss.js`、`s.yaml` 和驗證修改都是**設計稿，尚未實作和測試**。需要的話，我可以補上實作和單元測試（用假 OSS client 模擬 409、404、503），然後提交到同一個分支。
- CI（`cad-flow.yml`）原本有 YAML 語法錯誤：step 名稱中的「`: `」使整個 workflow 無法被 GitHub 解析。已修正，並改成從 npm 取得 CadCraft，所以 CI 現在也會跑真實的 DWG 測試，不再略過。本機用 npm 下載的 0.13.0 實測，`dwg.test.js` 3／3 通過。
- 本文件提到的 Dockerfile 層順序調整（`vendor` → `rules` → `src`）**已經修改**，功能不變。
- 已新增 `.github/workflows/cad-flow-deploy.yml` 和 `cad_flow/s.yaml`。在 GitHub 設定好 Secrets 和 Variables 之前，部署 job 會自動略過，不會失敗。這兩個檔案的 YAML 語法已檢查，但**還沒有在 GitHub 上實際執行過**。

---

## 7. 程式碼已在 GitHub：用 GitHub Actions 更新 Cloud Run 與 FC

### 7.1 流程總覽

檔案：`.github/workflows/cad-flow-deploy.yml`

```
git push tag cad-flow-v*  ──►  test（npm ci → 從 npm 取得 CadCraft → npm test，DWG 測試不略過）
   或手動 Run workflow          │
                                ├─► cloudrun（有設定 GCP_PROJECT_ID 才執行）
                                │     auth@v3（WIF 登入）→ docker build → 推送到 Artifact Registry
                                │     → deploy-cloudrun@v3（新 revision cad-flow-r<執行次數>-<重試次數>-<sha>，
                                │       no_traffic + tag canary；第一次部署直接 100 %）
                                │     → 用 ID token 對 canary 執行 tools/smoke.sh（/health、DXF＋DWG、MCP… 全部功能）
                                │     → update-traffic --to-revisions <剛測過的 revision>=100
                                │       （smoke 失敗就停止，舊版繼續服務）
                                │
                                └─► fc（FC_ENABLED=true 才執行）
                                      docker build → 推送到 ACR → s deploy -t cad_flow/s.yaml
```

重點：

- **CadCraft 不必放進 repo，也不必放在私有 bucket**。它是公開的 npm 套件 `@getcadcraft/mcp`（Apache-2.0），workflow 在建置時用 `npm pack` 取得，版本由 `CADCRAFT_VERSION` 固定為 0.13.0，與本機測試相同。
- **沒有設定的雲端會自動略過**：沒有 `GCP_PROJECT_ID` 就不部署 Cloud Run，`FC_ENABLED` 不是 `true` 就不部署 FC，workflow 不會因此失敗。
- **image tag** 格式為 `<git tag>-<commit 前 7 碼>`，每個版本都能追溯，回滾時直接指定舊的 tag 即可。
- **手動執行**：在 Actions 頁面選 **cad-flow deploy → Run workflow**，`target` 可以選 `cloudrun`、`fc` 或 `both`。
- **部署動作使用官方 [`google-github-actions/deploy-cloudrun@v3`](https://github.com/google-github-actions/deploy-cloudrun)**。詳細說明（各輸入的用法，以及為什麼切換流量改用 gcloud）見 `docs/DEPLOY-github-actions-deploy-cloudrun.md`。

### 7.2 Cloud Run：一次性設定（約 10 分鐘）

Workload Identity Federation（WIF）讓 GitHub 不需要保存任何 GCP 金鑰，是 Google 建議的做法。所有雲端資源由 `cad_flow/setup-github-cloudrun.sh` 一次建立。這支腳本可以重複執行，每一步都會先檢查是否已存在。請在 **Cloud Shell** 執行（已內建 gcloud）：

```bash
git clone https://github.com/<owner>/<repo>.git && cd <repo>
PROJECT_ID=<PROJECT_ID> GH_REPO=<owner>/<repo> REGION=asia-east1 \
PLATFORM_ADMINS="you@example.com" bash cad_flow/setup-github-cloudrun.sh
```

| 建立的資源 | 權限（最小權限） |
|---|---|
| API：run、artifactregistry、storage、iam、iamcredentials、sts | — |
| bucket `gs://<PROJECT_ID>-cad-flow`（私有，uniform access） | — |
| 執行用 SA `cad-flow-runtime` | 只對該 bucket 有 `storage.objectUser` |
| Artifact Registry `<REGION>-docker.pkg.dev/<PROJECT_ID>/cad-flow` | — |
| 部署用 SA `gh-deployer` | `run.admin`、`run.invoker`；只對該映像庫有 `artifactregistry.writer`；只能代表 `cad-flow-runtime`（`serviceAccountUser`）；對自己有 `serviceAccountTokenCreator`（smoke test 需要 ID token） |
| WIF pool／provider `github` | `attribute-condition` 只信任 `assertion.repository == <owner>/<repo>`，其他 repo 即使拿到 token 也無法換成 GCP 憑證 |

沒有建立任何服務帳號金鑰，也沒有使用 owner／editor 角色。

腳本最後會印出要填入 GitHub 的值。如果 Cloud Shell 裡的 `gh` 已登入（`gh auth login`），腳本會直接幫你設定 secrets、variables 和 `production` environment。

接著到 GitHub repo 的 **Settings → Secrets and variables → Actions** 填入下列設定。也可以改用 `gh` CLI，見表格下方的指令。

| 類型 | 名稱 | 值 |
|---|---|---|
| Secret | `GCP_WORKLOAD_IDENTITY_PROVIDER` | 上面印出的 `projects/…/providers/github` |
| Secret | `GCP_DEPLOY_SA` | `gh-deployer@<PROJECT_ID>.iam.gserviceaccount.com` |
| Variable | `GCP_PROJECT_ID` | `<PROJECT_ID>` |
| Variable | `GCP_REGION` | `asia-east1`（選填） |
| Variable | `CAD_FLOW_BUCKET` | 選填，預設為 `<PROJECT_ID>-cad-flow` |
| **Secret** | `CAD_PLATFORM_ADMINS` | 選填，平台管理員 email，以 `;` 分隔（部署 SA 一定是平台管理員）。**必須是 Secret，不能是 Variable**：repo 是公開的，Actions 日誌會印出 Variable 的值 |

```bash
gh secret set GCP_WORKLOAD_IDENTITY_PROVIDER --body "projects/<NUM>/locations/global/workloadIdentityPools/github/providers/github"
gh secret set GCP_DEPLOY_SA --body "gh-deployer@<PROJECT_ID>.iam.gserviceaccount.com"
gh variable set GCP_PROJECT_ID --body "<PROJECT_ID>"
gh variable set GCP_REGION --body "asia-east1"
```

最後在 **Settings → Environments** 建立 `production`。可以勾選 *Required reviewers*，這樣每次部署前都需要有人按核准。

**第一次部署**：不需要先在本機執行 `deploy.sh`。workflow 偵測到服務還不存在時，會直接建立服務並把 100 % 流量給它，smoke test 改打服務本身的網址。之後的部署才走「canary（無流量）→ smoke test → 切換流量」。

觸發方式：
- 推送 tag：`git tag cad-flow-v0.2.0 && git push origin cad-flow-v0.2.0`。tag 指向哪個 commit，就用那個 commit 裡的 workflow，所以功能分支上的 commit 也可以。
- 手動：Actions → **cad-flow deploy** → *Run workflow*。GitHub 規定 workflow 檔要先存在於預設分支（`master`），所以要等 PR 合併後才會出現這個按鈕。

部署完成後，平台管理員（`PLATFORM_ADMINS`，以及部署 SA 本身）建立第一間公司：

```bash
URL=$(gcloud run services describe cad-flow --region asia-east1 --format 'value(status.url)')
curl -X PUT -H "Authorization: Bearer $(gcloud auth print-identity-token)" -H "X-Cad-Id-Token: $(gcloud auth print-identity-token)" -H 'content-type: application/json' \
  -d '{"name":"ACME","members":{"qa@acme.com":"reviewer","dev@acme.com":"member"}}' $URL/v1/companies/acme
```

呼叫者還需要 Cloud Run 的 `roles/run.invoker`（見 2.3 節）。

### 7.3 FC：一次性設定

1. 完成第 3.2 節 ①②③ 的程式修改，**這是前提**：沒有 `oss.js`，`STORE_URL=oss://` 會在啟動時出錯。
2. 在阿里雲主控台建立下列資源：
   - ACR 命名空間。
   - OSS 私有 bucket。
   - RAM 角色 `cad-flow-runtime`：信任 `fc.aliyuncs.com`，權限只限該 bucket。
   - RAM 子帳號 `gh-deployer`：只給 `AliyunFCFullAccess` 和 ACR 推送權限，並為它建立 AK/SK。
3. 在 GitHub 填入下列設定，並建立 Environment `production-cn`：

| 類型 | 名稱 | 值 |
|---|---|---|
| Variable | `FC_ENABLED` | `true` |
| Variable | `ALIYUN_REGION` | `cn-hangzhou` |
| Variable | `ACR_NAMESPACE` | ACR 命名空間 |
| Variable | `ALIYUN_UID` | 主帳號 UID（用於 role ARN） |
| Variable | `OSS_BUCKET` | OSS bucket 名稱 |
| Secret | `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET` | `gh-deployer` 子帳號的 AK/SK |
| Secret | `ACR_USERNAME` / `ACR_PASSWORD` | ACR 登入帳號與固定密碼 |
| Secret | `CAD_FLOW_TOKEN` | 服務的 Bearer token；產生方式：`openssl rand -hex 32` |

> 阿里雲目前不像 GCP 有成熟的 GitHub OIDC 免金鑰流程，所以這裡用權限最小的子帳號 AK/SK，並建議定期輪換。

### 7.4 日常使用：修改 → 推送 → 自動更新

```bash
# 1. 開分支修改，並在本機測試
git switch -c fix/xxx
cd cad_flow && npm test
# 2. 推送並開 PR：cad-flow.yml 會自動跑 Node、Prefect 測試和 Docker smoke test
git push -u origin fix/xxx && gh pr create --fill
# 3. 合併到 master 後打 tag，就會自動部署
git switch master && git pull
git tag cad-flow-v1.0.2 && git push origin cad-flow-v1.0.2
# 4. 查看執行進度
gh run watch
```

| 想做的事 | 做法 |
|---|---|
| 只部署 Cloud Run 或只部署 FC | `gh workflow run cad-flow-deploy.yml -f target=cloudrun`（或 `fc`） |
| 回滾 Cloud Run | 不必重新建置：`gcloud run services update-traffic cad-flow --region asia-east1 --to-revisions <舊 revision>=100` |
| 回滾 FC | 在主控台把 alias 切回舊版本，或重新執行舊 tag 的 workflow |
| 重新部署舊版本 | 在 Actions 頁面找到舊 tag 那次執行，按 **Re-run all jobs** |
| 只改驗證門檻 | 用第 4.1 節的 GCS／OSS 掛載方式，不需要經過 GitHub Actions |
| smoke test 失敗 | 流量不會切換，canary revision 保留以便除錯；舊版繼續服務。修正後打新 tag 即可。 |

### 7.5 改成合併到 master 就自動部署

如果想讓每次合併都自動部署，不必打 tag，把 workflow 開頭的觸發條件改成：

```yaml
on:
  push:
    branches: [master]
    paths: ['cad_flow/**', '.github/workflows/cad-flow-deploy.yml']
```

搭配 `production` Environment 的 *Required reviewers*，就能做到「合併後自動部署，但需要人工核准」。
