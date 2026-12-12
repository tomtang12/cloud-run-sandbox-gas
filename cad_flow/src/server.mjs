#!/usr/bin/env node
// Cloud Run service: DWG/DXF -> JSCAD -> verified 2D. Stateless per instance; all job state lives in STORE_URL.
//
//   GET  /healthz                                  -> { ok, versions, store, dwg }
//   POST /v1/jobs            { jobId, material, length, declared?, sources: { key: { name, base64 | uri } } }
//                                                  -> 200 done | 202 awaitingReview | 422 failed | 503 transient
//   GET  /v1/jobs/:id                              -> { state, result, awaitingReview }
//   POST /v1/jobs/:id/events { type: APPROVE | REJECT, by?, note? }    -> 200 | 404 | 409 (claimed / drift)
//   GET  /v1/jobs/:id/artifacts/:name              -> bytes (summary.json, <key>.jscad.js, <key>.projection.svg, ...)
//
// Env: PORT (8080), STORE_URL (gs://bucket/prefix | file:// | memory:), CADCRAFT_PKG, MAX_BODY_MB (32).
// Auth is Cloud Run IAM (--no-allow-unauthenticated): callers send a Google ID token; this code never sees secrets.
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createRuntime, httpStatusFor } = require('./runner.js');
const { createStore } = require('./store/index.js');
const { pkgDir } = require('./dwg.js');

const MAX_BODY = Number(process.env.MAX_BODY_MB || 32) * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > MAX_BODY) { reject(Object.assign(new Error(`body > ${MAX_BODY} bytes`), { status: 413, code: 'E_TOO_LARGE' })); req.destroy(); } else chunks.push(c);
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

export function createServer(opts = {}) {
  const storeUrl = opts.storeUrl || process.env.STORE_URL || 'memory:';
  const store = opts.store || createStore(storeUrl);
  const rt = opts.runtime || createRuntime({ store, readUri: opts.readUri || makeReadUri(storeUrl), convert: opts.convert, delays: opts.delays, retry: opts.retry });

  const routes = [
    ['GET', /^\/healthz$/, async () => ({ body: { ok: true, versions: rt.versions, store: store.describe(), dwg: opts.convert ? 'injected' : pkgDir() ? 'cadcraft' : 'missing' } })],
    ['POST', /^\/v1\/jobs$/, async (req) => { const r = await rt.runJob(await readJson(req)); return { status: httpStatusFor(r), body: r }; }],
    ['GET', /^\/v1\/jobs\/([^/]+)$/, async (req, m) => ({ body: await rt.getJob(decodeURIComponent(m[1])) })],
    ['POST', /^\/v1\/jobs\/([^/]+)\/events$/, async (req, m) => { const r = await rt.resumeJob(decodeURIComponent(m[1]), await readJson(req)); return { status: httpStatusFor(r), body: r }; }],
    ['GET', /^\/v1\/jobs\/([^/]+)\/artifacts\/([^/]+)$/, async (req, m) => {
      const name = decodeURIComponent(m[2]);
      return { raw: await rt.getArtifact(decodeURIComponent(m[1]), name), type: ctypes[name.split('.').pop()] || 'application/octet-stream' };
    }],
  ];

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const t = Date.now();
    let status = 500;
    try {
      const route = routes.find(([meth, re]) => meth === req.method && re.test(url.pathname));
      if (!route) throw Object.assign(new Error(`${req.method} ${url.pathname}`), { status: 404, code: 'E_NOT_FOUND' });
      const r = await route[2](req, url.pathname.match(route[1]));
      status = r.status || 200;
      const buf = r.raw || Buffer.from(JSON.stringify(r.body));
      res.writeHead(status, { 'content-type': r.raw ? r.type : ctypes.json, 'content-length': buf.length, 'x-ms': String(Date.now() - t) });
      res.end(buf);
    } catch (e) {
      status = e.status || (e.code === 'E_INPUT_SCHEMA' ? 400 : e.retryable ? 503 : 500);
      const buf = Buffer.from(JSON.stringify({ status: 'error', error: { code: e.code || 'E_INTERNAL', message: e.message, retryable: !!e.retryable, details: e.details || null } }));
      if (!res.headersSent) res.writeHead(status, { 'content-type': ctypes.json, 'content-length': buf.length });
      res.end(buf);
    }
    // one structured line per request: Cloud Logging parses JSON written to stdout
    if (!opts.quiet) process.stdout.write(JSON.stringify({ severity: status >= 500 ? 'ERROR' : 'INFO', route: `${req.method} ${url.pathname}`, status, ms: Date.now() - t }) + '\n');
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const server = createServer();
  const port = Number(process.env.PORT || 8080);
  server.listen(port, () => process.stdout.write(JSON.stringify({ severity: 'INFO', message: `cad-flow listening :${port}`, store: process.env.STORE_URL || 'memory:' }) + '\n'));
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
}
