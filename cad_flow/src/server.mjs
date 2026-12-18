#!/usr/bin/env node
// Cloud Run service: DWG/DXF -> JSCAD -> verified 2D, for many companies. Stateless per instance; all state in STORE_URL.
//
//   GET  /health        (also /healthz; Cloud Run reserves paths ending in "z" and answers /healthz itself with 404)
//   GET|PUT /v1/companies/:cid                                profile: { name, members: { email: admin|reviewer|member } }
//   POST /v1/companies/:cid/jobs                              { jobId, mode?, recipeId?, length, material, sources, bom?, ... }
//                                                             -> 200 done | 202 awaitingReview | 422 failed | 503 transient
//   GET  /v1/companies/:cid/jobs/:id                          -> { state, result, awaitingReview }
//   POST /v1/companies/:cid/jobs/:id/events                   { type: APPROVE | REJECT, note?, allowDrift? }
//   GET  /v1/companies/:cid/jobs/:id/artifacts/:name
//   GET  /v1/companies/:cid/parts[/:code]                     parts library
//   GET  /v1/companies/:cid/assemblies[/:code]                assemblies / products library
//   GET  /v1/companies/:cid/config/:kind[/:name]              list | read (with version)
//   PUT  /v1/companies/:cid/config/:kind/:name[?preview=1]    { doc, version }  optimistic lock ('0' = create)
//   DELETE /v1/companies/:cid/config/:kind/:name?version=N
//   POST /v1/companies/:cid/config/resolve                    { recipeId?, codes? } -> effective config
//   POST /v1/companies/:cid/config/recipe/:id/from-dsd        { dsd, profileMap?, version, preview? }
//   GET|PUT|DELETE /v1/config/:kind[/:name]                   global layer (platform admins write)
//   POST /mcp                                                 MCP (JSON-RPC 2.0) — the same operations as tools
//
// Env: PORT (8080), STORE_URL (gs://bucket/prefix | file:// | memory:), AUTH_MODE (iam on Cloud Run | none),
//      PLATFORM_ADMINS (emails separated by ; or ,), CONFIG_TTL_MS (10000), CADCRAFT_PKG, MAX_BODY_MB (32).
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createRuntime } = require('./runner.js');
const { createStore } = require('./store/index.js');
const { pkgDir } = require('./dwg.js');
const { createApi } = require('./api.js');
const { createAuthz, identityOf, testCerts } = require('./authz.js');
const { handleMcp } = require('./mcp.js');

const MAX_BODY = Number(process.env.MAX_BODY_MB || 32) * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      // keep reading and discard the rest: destroying the socket here would lose the 413 (the client sees ECONNRESET
      // and retries a request that can never succeed)
      if (n > MAX_BODY) { chunks.length = 0; reject(Object.assign(new Error(`body > ${MAX_BODY} bytes`), { status: 413, code: 'E_TOO_LARGE' })); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const b = await readBody(req);
  try { return JSON.parse(b.toString('utf8') || '{}'); } catch (e) { throw Object.assign(new Error(`JSON 無效：${e.message}`), { status: 400, code: 'E_INPUT_SCHEMA' }); }
}

const ctypes = { json: 'application/json; charset=utf-8', svg: 'image/svg+xml', js: 'text/javascript; charset=utf-8' };

// gs:// reader for job sources given as { uri }; only the configured bucket is allowed
function makeReadUri(storeUrl) {
  const m = /^gs:\/\/([^/]+)/.exec(storeUrl || '');
  if (!m) return undefined;
  return async (uri) => {
    const u = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
    if (!u || u[1] !== m[1]) throw Object.assign(new Error(`只允許讀取 gs://${m[1]}/…：${uri}`), { code: 'E_INPUT_SCHEMA' });
    const { Storage } = require('@google-cloud/storage');
    const [buf] = await new Storage().bucket(u[1]).file(u[2]).download();
    return buf;
  };
}

// AUTH_MODE default: iam on Cloud Run (K_SERVICE), none on a developer machine. Anywhere else that looks like a
// hosted runtime (Alibaba FC sets FC_FUNCTION_NAME) there is no default: nothing verifies a Google ID token there,
// so 'iam' would trust forged tokens and 'none' would skip every role check. Refuse to start instead.
export function authModeOf(explicit, env = process.env) {
  const m = explicit || env.AUTH_MODE || (env.K_SERVICE ? 'iam' : env.FC_FUNCTION_NAME ? null : 'none');
  if (!m) throw new Error('AUTH_MODE 未設定：在 Cloud Run 以外的託管環境（例如阿里雲 FC）必須明確設定，且前面要有會驗證 JWT 的閘道');
  if (m !== 'iam' && m !== 'none') throw new Error(`AUTH_MODE 只能是 iam 或 none，收到 ${m}`);
  return m;
}

export function createServer(opts = {}) {
  const storeUrl = opts.storeUrl || process.env.STORE_URL || 'memory:';
  const store = opts.store || createStore(storeUrl);
  const rt = opts.runtime || createRuntime({
    store, readUri: opts.readUri || makeReadUri(storeUrl), convert: opts.convert, delays: opts.delays, retry: opts.retry,
    configTtlMs: opts.configTtlMs ?? (process.env.CONFIG_TTL_MS !== undefined ? Number(process.env.CONFIG_TTL_MS) : 10000),
  });
  const mode = authModeOf(opts.authMode);
  testCerts(); // refuses to start with test keys on a hosted runtime
  const authz = createAuthz({ mode, platformAdmins: opts.platformAdmins || (process.env.PLATFORM_ADMINS || '').split(/[;,\s]+/), runtime: rt, ttlMs: opts.configTtlMs ?? 10000 });
  const api = createApi({ runtime: rt, authz });
  const version = rt.versions.app;
  const dec = decodeURIComponent;
  const C = '/v1/companies/([^/]+)';
  const HEALTH = new Set(['/health', '/healthz']);

  const routes = [
    ['GET', /^\/healthz?$/, async () => ({ body: { ...(await api.health()), dwg: opts.convert ? 'injected' : pkgDir() ? 'cadcraft' : 'missing' } })],
    ['POST', /^\/mcp$/, async (req, m, who) => handleMcp(await readJson(req), { api, who, version })],
    ['GET', new RegExp(`^${C}$`), async (req, m, who) => ({ body: await api.getCompany(who, { companyId: dec(m[1]) }) })],
    ['PUT', new RegExp(`^${C}$`), async (req, m, who) => ({ body: await api.putCompany(who, { companyId: dec(m[1]), profile: await readJson(req) }) })],
    ['POST', new RegExp(`^${C}/jobs$`), async (req, m, who) => api.runJob(who, { companyId: dec(m[1]), job: await readJson(req) })],
    ['GET', new RegExp(`^${C}/jobs/([^/]+)$`), async (req, m, who) => ({ body: await api.getJob(who, { companyId: dec(m[1]), jobId: dec(m[2]) }) })],
    ['POST', new RegExp(`^${C}/jobs/([^/]+)/events$`), async (req, m, who) => { const b = await readJson(req); return api.reviewJob(who, { companyId: dec(m[1]), jobId: dec(m[2]), type: b.type, note: b.note, allowDrift: b.allowDrift }); }],
    ['GET', new RegExp(`^${C}/jobs/([^/]+)/artifacts/([^/]+)$`), async (req, m, who) => {
      const name = dec(m[3]);
      return { raw: await api.getArtifact(who, { companyId: dec(m[1]), jobId: dec(m[2]), name }), type: ctypes[name.split('.').pop()] || 'application/octet-stream' };
    }],
    ['GET', new RegExp(`^${C}/parts$`), async (req, m, who) => ({ body: await api.listParts(who, { companyId: dec(m[1]) }) })],
    ['GET', new RegExp(`^${C}/parts/([^/]+)$`), async (req, m, who) => ({ body: await api.getPart(who, { companyId: dec(m[1]), code: dec(m[2]) }) })],
    ['GET', new RegExp(`^${C}/assemblies$`), async (req, m, who) => ({ body: await api.listAssemblies(who, { companyId: dec(m[1]) }) })],
    ['GET', new RegExp(`^${C}/assemblies/([^/]+)$`), async (req, m, who) => ({ body: await api.getAssembly(who, { companyId: dec(m[1]), code: dec(m[2]) }) })],
    ['POST', new RegExp(`^${C}/config/resolve$`), async (req, m, who) => { const b = await readJson(req); return { body: await api.configResolve(who, { companyId: dec(m[1]), recipeId: b.recipeId, codes: b.codes }) }; }],
    ['POST', new RegExp(`^${C}/config/recipe/([^/]+)/from-dsd$`), async (req, m, who, url) => { const b = await readJson(req); return { body: await api.recipeFromDsd(who, { companyId: dec(m[1]), recipeId: dec(m[2]), dsd: b.dsd, profileMap: b.profileMap, version: b.version, preview: b.preview || url.searchParams.get('preview') === '1' }) }; }],
    ['GET', new RegExp(`^${C}/config/([^/]+)$`), async (req, m, who) => ({ body: await api.configList(who, { companyId: dec(m[1]), kind: dec(m[2]) }) })],
    ['GET', new RegExp(`^${C}/config/([^/]+)/([^/]+)$`), async (req, m, who) => ({ body: await api.configGet(who, { companyId: dec(m[1]), kind: dec(m[2]), name: dec(m[3]) }) })],
    ['PUT', new RegExp(`^${C}/config/([^/]+)/([^/]+)$`), async (req, m, who, url) => { const b = await readJson(req); return { body: await api.configSet(who, { companyId: dec(m[1]), kind: dec(m[2]), name: dec(m[3]), doc: b.doc, version: b.version, preview: url.searchParams.get('preview') === '1' }) }; }],
    ['DELETE', new RegExp(`^${C}/config/([^/]+)/([^/]+)$`), async (req, m, who, url) => ({ body: await api.configDelete(who, { companyId: dec(m[1]), kind: dec(m[2]), name: dec(m[3]), version: url.searchParams.get('version') }) })],
    ['GET', /^\/v1\/config\/([^/]+)$/, async (req, m, who) => ({ body: await api.configList(who, { kind: dec(m[1]) }) })],
    ['GET', /^\/v1\/config\/([^/]+)\/([^/]+)$/, async (req, m, who) => ({ body: await api.configGet(who, { kind: dec(m[1]), name: dec(m[2]) }) })],
    ['PUT', /^\/v1\/config\/([^/]+)\/([^/]+)$/, async (req, m, who, url) => { const b = await readJson(req); return { body: await api.configSet(who, { kind: dec(m[1]), name: dec(m[2]), doc: b.doc, version: b.version, preview: url.searchParams.get('preview') === '1' }) }; }],
    ['DELETE', /^\/v1\/config\/([^/]+)\/([^/]+)$/, async (req, m, who, url) => ({ body: await api.configDelete(who, { kind: dec(m[1]), name: dec(m[2]), version: url.searchParams.get('version') }) })],
  ];

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const t = Date.now();
    let status = 500;
    let who = null;
    try {
      const route = routes.find(([meth, re]) => meth === req.method && re.test(url.pathname));
      if (!route) throw Object.assign(new Error(`${req.method} ${url.pathname}`), { status: 404, code: 'E_NOT_FOUND' });
      who = HEALTH.has(url.pathname) ? null : await identityOf(req.headers, mode);
      const r = await route[2](req, url.pathname.match(route[1]), who, url);
      status = r.status || 200;
      if (r.body === null) { res.writeHead(status); res.end(); } else {
        const buf = r.raw || Buffer.from(JSON.stringify(r.body));
        res.writeHead(status, { 'content-type': r.raw ? r.type : ctypes.json, 'content-length': buf.length, 'x-ms': String(Date.now() - t) });
        res.end(buf);
      }
    } catch (e) {
      status = e.status || (['E_INPUT_SCHEMA', 'E_CONFIG_INVALID', 'E_RULES_INVALID'].includes(e.code) ? 400 : e.retryable ? 503 : 500);
      const buf = Buffer.from(JSON.stringify({ status: 'error', error: { code: e.code || 'E_INTERNAL', message: e.message, retryable: !!e.retryable, details: e.details || null } }));
      if (!res.headersSent) res.writeHead(status, { 'content-type': ctypes.json, 'content-length': buf.length });
      res.end(buf);
    }
    // one structured line per request: Cloud Logging parses JSON written to stdout
    if (!opts.quiet) process.stdout.write(JSON.stringify({ severity: status >= 500 ? 'ERROR' : 'INFO', route: `${req.method} ${url.pathname}`, status, ms: Date.now() - t, user: who && (who.email || who.sub) }) + '\n');
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = createServer();
  const port = Number(process.env.PORT || 8080);
  server.listen(port, () => process.stdout.write(JSON.stringify({ severity: 'INFO', message: `cad-flow listening :${port}`, store: process.env.STORE_URL || 'memory:', auth: authModeOf() }) + '\n'));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
