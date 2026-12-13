// MCP endpoint (POST /mcp): stateless JSON-RPC 2.0, one request per POST, JSON response (MCP streamable-HTTP without
// SSE). Tools are named like the dsd MCP (cadflow_<noun>_<verb>) so an agent uses both side by side:
//
//   dsd (product model, calcs)                      cad-flow (import, acceptance, flow config)
//   dsd_assembly_get resolved:true  ──────────────▶ cadflow_recipe_from_dsd   (preview, then write with version)
//   dsd_part_set / dsd_assembly_set (geometry)      cadflow_config_set kind=part | recipe   (thresholds, placement, flow)
//   dsd_calcs_* (formulas stay in dsd)              cadflow_config_resolve    (what a job would run with)
//
// Writes follow the dsd convention: `preview: true` validates and reports without writing; `version` is the
// optimistic lock ('0' = create). Every tool goes through api.js, i.e. the same permission checks as REST.
'use strict';

const S = {
  companyId: { type: 'string', description: '公司 id（小寫英數 _ -）；config 工具省略 = 全域層' },
  kind: { type: 'string', enum: ['rules', 'flow', 'recipe', 'part'], description: 'rules: verify|assembly 規則；flow: default；recipe: 產品配方；part: 零件／型材設定' },
  name: { type: 'string', description: 'rules → verify | assembly；flow → default；recipe → recipeId；part → 零件代號' },
  version: { type: ['string', 'number'], description: '樂觀鎖：get 讀到的 version；新建用 "0"' },
  preview: { type: 'boolean', description: 'true = 只驗證與預覽，不寫入' },
};
const obj = (props, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });

const TOOLS = [
  ['cadflow_app_info', '環境資訊：版本、匯入模式、設定層、認證模式、工具清單。第一次使用 cad-flow 先呼叫它。', obj({}), (api) => api.health().then((h) => ({ ...h, modes: ['part', 'assembly_single_dwg', 'huge_assembly_multi_dwg'], configKinds: { rules: ['global', 'company'], flow: ['global', 'company'], recipe: ['company'], part: ['company'] }, precedence: 'image default → global → company → recipe → part', tools: TOOLS.map((t) => t[0]) }))],
  ['cadflow_config_list', '列出某層某類設定的名稱。', obj({ companyId: S.companyId, kind: S.kind }, ['kind']), (api, who, a) => api.configList(who, a)],
  ['cadflow_config_get', '讀一份設定（含 version 與 sha256）；公司層 rules 未設定時回傳繼承的雜湊。', obj({ companyId: S.companyId, kind: S.kind, name: S.name }, ['kind', 'name']), (api, who, a) => api.configGet(who, a)],
  ['cadflow_config_set', '寫一份設定（不存在就新增）：先 preview:true 驗證，再帶 version 寫入。rules=完整 json-rules-engine 文件；recipe/part 的 rules 為 patch（params、decisions.{CODE}.{disabled|type|conditions}）。', obj({ companyId: S.companyId, kind: S.kind, name: S.name, doc: { type: 'object' }, version: S.version, preview: S.preview }, ['kind', 'name', 'doc', 'version']), (api, who, a) => api.configSet(who, a)],
  ['cadflow_config_delete', '刪除一份設定（回到下一層的值）；需帶 version。', obj({ companyId: S.companyId, kind: S.kind, name: S.name, version: S.version }, ['kind', 'name', 'version']), (api, who, a) => api.configDelete(who, a)],
  ['cadflow_config_resolve', '某公司（＋配方、零件代號）實際生效的流程、規則雜湊、門檻與擺放；送工作前用來確認。', obj({ companyId: S.companyId, recipeId: { type: 'string' }, codes: { type: 'array', items: { type: 'string' } } }, ['companyId']), (api, who, a) => api.configResolve(who, a)],
  ['cadflow_recipe_from_dsd', '把 dsd_assembly_get(resolved:true) 的 data 轉成 cad-flow 配方（每個型材件一個擺放 instance、BOM、來源版本）；preview:true 只看結果。', obj({ companyId: S.companyId, recipeId: { type: 'string' }, dsd: { type: 'object', description: 'dsd_assembly_get 回傳的 data' }, profileMap: { type: 'object', description: 'dsd 型材 → cad-flow 零件代號' }, version: S.version, preview: S.preview }, ['companyId', 'recipeId', 'dsd', 'version']), (api, who, a) => api.recipeFromDsd(who, a)],
  ['cadflow_job_run', '送一筆匯入工作（sources 建議用 gs:// uri）。回傳 done / awaitingReview / failed。', obj({ companyId: S.companyId, job: { type: 'object' } }, ['companyId', 'job']), (api, who, a) => api.runJob(who, a).then((r) => r.body)],
  ['cadflow_job_get', '讀工作狀態、歷程與結果。', obj({ companyId: S.companyId, jobId: { type: 'string' } }, ['companyId', 'jobId']), (api, who, a) => api.getJob(who, a)],
  ['cadflow_job_review', '審核暫停中的工作：APPROVE 或 REJECT（需 reviewer）。設定在暫停後變更會回 E_MODULE_DRIFT，除非 allowDrift。', obj({ companyId: S.companyId, jobId: { type: 'string' }, type: { type: 'string', enum: ['APPROVE', 'REJECT'] }, note: { type: 'string' }, allowDrift: { type: 'boolean' } }, ['companyId', 'jobId', 'type']), (api, who, a) => api.reviewJob(who, a).then((r) => r.body)],
  ['cadflow_parts_list', '公司零件庫：已通過（或核准）的零件代號。', obj({ companyId: S.companyId }, ['companyId']), (api, who, a) => api.listParts(who, a)],
  ['cadflow_part_get', '零件庫的一個零件：最新結果與歷史。', obj({ companyId: S.companyId, code: { type: 'string' } }, ['companyId', 'code']), (api, who, a) => api.getPart(who, a)],
  ['cadflow_assemblies_list', '公司組件／成品庫。', obj({ companyId: S.companyId }, ['companyId']), (api, who, a) => api.listAssemblies(who, a)],
  ['cadflow_assembly_get', '組件庫的一個組件：最新結果、零件、重量與歷史。', obj({ companyId: S.companyId, code: { type: 'string' } }, ['companyId', 'code']), (api, who, a) => api.getAssembly(who, a)],
];
const BY_NAME = new Map(TOOLS.map((t) => [t[0], t]));

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

// -> { status, body } (body null for a notification)
async function handleMcp(msg, { api, who, version }) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return { status: 400, body: rpcError(msg && msg.id, -32600, 'invalid JSON-RPC 2.0 request (batches are not supported)') };
  const { id, method, params = {} } = msg;
  if (id === undefined) return { status: 202, body: null }; // notifications (notifications/initialized, …)
  const ok = (result) => ({ status: 200, body: { jsonrpc: '2.0', id, result } });
  switch (method) {
    case 'initialize':
      return ok({ protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'cad-flow', version }, instructions: 'cad-flow：DWG/DXF → JSCAD → 2D 驗證（多公司）。設定寫入先 preview 再帶 version；第一次先呼叫 cadflow_app_info。' });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS.map(([name, description, inputSchema]) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const t = BY_NAME.get(params.name);
      if (!t) return { status: 200, body: rpcError(id, -32602, `unknown tool: ${params.name}`) };
      try {
        const result = await t[3](api, who, params.arguments || {});
        return ok({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
      } catch (e) {
        // tool errors are results (the agent reads them and corrects itself), not protocol errors
        const err = { code: e.code || 'E_INTERNAL', message: e.message, status: e.status || 500, details: e.details || null };
        return ok({ content: [{ type: 'text', text: JSON.stringify({ error: err }) }], structuredContent: { error: err }, isError: true });
      }
    }
    default:
      return { status: 200, body: rpcError(id, -32601, `method not found: ${method}`) };
  }
}

module.exports = { handleMcp, TOOLS };
