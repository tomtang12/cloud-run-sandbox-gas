#!/usr/bin/env node
// cad-flow as a stdio MCP server for Claude Code (.mcp.json). Two modes, same 14 cadflow_* tools:
//
//   local (default)   the whole service runs in this process: XState + JSCAD + rules, actor store on disk
//                     (STORE_URL, default file://<cad_flow>/.cadflow-store). No login, no roles (AUTH_MODE none);
//                     CAD_USER names the caller recorded as reviewer (default dev@local).
//   proxy             CAD_FLOW_URL=https://cad-flow-xxx.a.run.app (or any running server): every message is
//                     forwarded to <url>/mcp with an ID token, from CAD_FLOW_TOKEN or `gcloud auth
//                     print-identity-token` (refreshed every 45 min). Roles are enforced by the service.
//
// Extra for both modes: cadflow_job_run accepts sources { key: { path: "drawings/K1.dwg" } } — the file is read
// here (relative to the working directory) and sent inline, so an agent can import a drawing from the repo.
// Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout; logs go to stderr only.
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const log = (...a) => process.stderr.write(`[cad-flow mcp] ${a.join(' ')}\n`);

// ---------------------------------------------------------------- sources { path } -> inline base64
const MAX_FILE = 32 * 1024 * 1024;
export function expandPaths(msg, cwd = process.cwd()) {
  const job = msg && msg.method === 'tools/call' && msg.params && msg.params.name === 'cadflow_job_run' && msg.params.arguments && msg.params.arguments.job;
  if (!job || !job.sources || typeof job.sources !== 'object') return msg;
  const sources = {};
  for (const [k, s] of Object.entries(job.sources)) {
    if (s && typeof s === 'object' && typeof s.path === 'string') {
      const p = path.resolve(cwd, s.path);
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (!st || !st.isFile()) throw Object.assign(new Error(`sources.${k}.path: 找不到檔案 ${s.path}`), { code: 'E_INPUT_SCHEMA' });
      if (st.size > MAX_FILE) throw Object.assign(new Error(`sources.${k}.path: 檔案超過 32 MB`), { code: 'E_INPUT_SCHEMA' });
      const { path: _p, ...rest } = s;
      sources[k] = { name: path.basename(p), ...rest, base64: fs.readFileSync(p).toString('base64') };
    } else sources[k] = s;
  }
  return { ...msg, params: { ...msg.params, arguments: { ...msg.params.arguments, job: { ...job, sources } } } };
}

const PATH_HINT = ' 本機 MCP：sources 的值也可以是 { "path": "相對於專案的 .dwg/.dxf 路徑" }，由 MCP 讀檔後送出。';
function withPathHint(body) {
  const tools = body && body.result && body.result.tools;
  if (Array.isArray(tools)) for (const t of tools) if (t.name === 'cadflow_job_run' && !t.description.includes(PATH_HINT)) t.description += PATH_HINT;
  return body;
}

const toolError = (id, e) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ error: { code: e.code || 'E_INTERNAL', message: e.message } }) }], structuredContent: { error: { code: e.code || 'E_INTERNAL', message: e.message } }, isError: true } });

// ---------------------------------------------------------------- local: the service in-process
export function localHandler(env = process.env) {
  const { createRuntime } = require('./runner.js');
  const { createStore } = require('./store/index.js');
  const { createApi } = require('./api.js');
  const { createAuthz } = require('./authz.js');
  const { handleMcp } = require('./mcp.js');
  const storeUrl = env.STORE_URL || pathToFileURL(path.resolve(HERE, '..', '.cadflow-store')).href;
  const runtime = createRuntime({ store: createStore(storeUrl), configTtlMs: env.CONFIG_TTL_MS !== undefined ? Number(env.CONFIG_TTL_MS) : 10000 });
  const api = createApi({ runtime, authz: createAuthz({ mode: 'none', runtime }) });
  const who = { email: (env.CAD_USER || 'dev@local').toLowerCase(), sub: null, dev: true };
  log(`local mode, store ${storeUrl}, user ${who.email}`);
  return async (msg) => (await handleMcp(msg, { api, who, version: runtime.versions.app })).body;
}

// ---------------------------------------------------------------- proxy: forward to a running service
// gcloud from PATH, or from its default Windows folder: a Claude Code started before the install has the old PATH
export function gcloudCommand(env = process.env, { platform = process.platform, exists = fs.existsSync } = {}) {
  if (platform !== 'win32') return 'gcloud';
  const onPath = (env.PATH || env.Path || '').split(';').some((d) => d && exists(path.join(d, 'gcloud.cmd')));
  const file = path.join(env.LOCALAPPDATA || '', 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin', 'gcloud.cmd');
  return !onPath && env.LOCALAPPDATA && exists(file) ? `"${file}"` : 'gcloud.cmd';
}
export function proxyHandler(env = process.env, { fetchFn = fetch, tokenFn, now = Date.now } = {}) {
  const base = env.CAD_FLOW_URL.replace(/\/+$/, '');
  let tok = null;
  const token = () => {
    if (env.CAD_FLOW_TOKEN) return env.CAD_FLOW_TOKEN;
    if (tok && now() - tok.at < 45 * 60 * 1000) return tok.v;
    const v = tokenFn ? tokenFn() : execFileSync(gcloudCommand(env), ['auth', 'print-identity-token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' }).trim();
    tok = { v, at: now() };
    return v;
  };
  log(`proxy mode -> ${base}/mcp`);
  return async (msg) => {
    let auth;
    try { auth = token(); } catch (e) {
      if (msg.id === undefined) return null;
      const why = `取得 ID token 失敗（gcloud auth login，或設定 CAD_FLOW_TOKEN）：${e.message.split('\n')[0]}`;
      // no gcloud / not logged in at startup: start anyway with no tools and say why (not a "failed" server)
      if (['initialize', 'tools/list', 'ping'].includes(msg.method)) return unconfiguredHandler(base, `${why}。修好後重新啟動 Claude Code（/mcp）。`)(msg);
      return toolErrorOrRpc(msg, Object.assign(new Error(why), { code: 'E_UNAUTHENTICATED' }));
    }
    const r = await fetchFn(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${auth}`, 'x-cad-id-token': auth }, body: JSON.stringify(msg) });
    if (r.status === 202 || msg.id === undefined) return null;
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* HTML from the Cloud Run edge */ }
    if (body && body.jsonrpc) return body;
    // not JSON-RPC: refused before the MCP handler. Passing it on as is has no id, so the client would wait forever
    const err = (body && body.error) || {};
    const why = `HTTP ${r.status}: ${err.message || text.slice(0, 200)}`;
    if ((r.status === 401 || r.status === 403) && ['initialize', 'tools/list', 'ping'].includes(msg.method)) {
      return unconfiguredHandler(base, `服務拒絕這個帳號的 ID token（${why}）。`)(msg);
    }
    return toolErrorOrRpc(msg, Object.assign(new Error(why), { code: err.code || (r.status === 401 ? 'E_UNAUTHENTICATED' : r.status === 403 ? 'E_FORBIDDEN' : 'E_UPSTREAM') }));
  };
}
// a failed tools/call is a tool result the agent can read; anything else is a JSON-RPC error
function toolErrorOrRpc(msg, e) {
  if (msg.method === 'tools/call') return toolError(msg.id, e);
  return { jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32000, message: `${e.code || 'E_UPSTREAM'}: ${e.message}` } };
}

// ---------------------------------------------------------------- stdio loop
export function serve(handler, { input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  const send = (o) => { if (o) output.write(JSON.stringify(o) + '\n'); };
  rl.on('line', (line) => {
    if (!line.trim()) return;
    // answer in order; tools may take seconds (a sheet of 60 parts), pings still queue behind them
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
      try {
        send(withPathHint(await handler(expandPaths(msg))));
      } catch (e) {
        if (msg && msg.id !== undefined) send(toolErrorOrRpc(msg, e));
        log('error', e.stack || e.message);
      }
    });
  });
  return new Promise((resolve) => rl.on('close', () => chain.then(resolve)));
}

// .mcp.json ships a placeholder URL: answer politely (no tools, an instruction) instead of failing every call
const NOT_SET = '尚未設定：請設定環境變數 CAD_FLOW_URL=https://<cad-flow 服務網址>，並先 gcloud auth login，再重新啟動 Claude Code。';
export function unconfiguredHandler(url, instructions = NOT_SET) {
  log(instructions === NOT_SET ? `CAD_FLOW_URL is still the placeholder (${url}); set it to the Cloud Run URL` : `${url}: ${instructions}`);
  return async (msg) => {
    if (msg.id === undefined) return null;
    const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.method === 'initialize') return ok({ protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'cad-flow-cloudrun', version: 'unconfigured' }, instructions });
    if (msg.method === 'tools/list') return ok({ tools: [] });
    if (msg.method === 'ping') return ok({});
    return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: instructions } };
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = process.env.CAD_FLOW_URL;
  const handler = !url ? localHandler() : /REPLACE/.test(url) ? unconfiguredHandler(url) : proxyHandler();
  serve(handler).then(() => process.exit(0));
}
