#!/usr/bin/env node
// Every HTTP route x every role, against a real server process (node src/server.mjs, AUTH_MODE=iam, file:// store),
// plus what only shows across processes: pause on one instance, restart, approve on the next one.
//   node cad_flow/tools/verify-routes.mjs [--json out.json]       needs no network and no GCP; exit 0 = all as expected
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadflow-routes-'));
const { signToken } = createRequire(import.meta.url)('./test-token.js');
const token = (email) => `Bearer ${signToken(email, { sub: email })}`;
const ROLES = ['none', 'stranger', 'member', 'reviewer', 'admin', 'platform'];
const mail = (r) => `${r}@corp.example`;
const src = (f) => ({ name: f, base64: fs.readFileSync(path.join(FIX, f)).toString('base64') });

async function start() {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], { stdio: 'ignore', env: { ...process.env, PORT: String(port), STORE_URL: pathToFileURL(dir).href, AUTH_MODE: 'iam', PLATFORM_ADMINS: mail('platform'), MAX_BODY_MB: '2' } });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i++) { try { if ((await fetch(`${url}/health`)).ok) return { url, stop: () => new Promise((r) => { child.on('exit', r); child.kill(); }) }; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  child.kill(); throw new Error('server did not start');
}
let srv;
async function http(method, p, role, body, raw) {
  const headers = { ...(role !== 'none' ? { authorization: token(mail(role)) } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(srv.url + p, { method, headers, body: raw ? body : body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* svg, js */ }
  return { status: r.status, type: r.headers.get('content-type'), j, text };
}
const rows = []; const extra = [];
const check = (what, ok, got) => { extra.push({ what, ok: !!ok, got }); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${got !== undefined ? ` -> ${got}` : ''}`); };

const A = '/v1/companies/acme';
const DSD = JSON.parse(fs.readFileSync(path.join(FIX, 'dsd', 'K9_2F2S.json'), 'utf8'));
const PART = { rules: { verify: { decisions: { V_CAVITY_ZERO_WALL: { disabled: true } } } } };
const FLOW = { partParallel: 2 };
// [method, path, lowest role allowed ('open' = no token needed, 'any' = any signed-in caller), status when allowed, body]
// Writes are probed with a stale version / unknown job: 409 / 404 means "authorised, and nothing was changed".
const M = [
  ['GET', '/health', 'open', 200], ['GET', '/healthz', 'open', 200],
  ['POST', '/mcp', 'any', 200, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }],
  ['GET', A, 'member', 200], ['PUT', A, 'platform', 200, null],
  ['POST', `${A}/jobs`, 'member', 200, { jobId: 'J-K1', length: 1000, material: 'AL6063-T5', sources: { section: src('K1.dxf') } }],
  ['GET', `${A}/jobs/J-K1`, 'member', 200], ['POST', `${A}/jobs/no-such-job/events`, 'reviewer', 404, { type: 'APPROVE' }],
  ['GET', `${A}/jobs/J-K1/artifacts/section.projection.svg`, 'member', 200],
  ['GET', `${A}/parts`, 'member', 200], ['GET', `${A}/parts/K1`, 'member', 200],
  ['GET', `${A}/assemblies`, 'member', 200], ['GET', `${A}/assemblies/DOOR-A`, 'member', 200],
  ['GET', `${A}/config/part`, 'member', 200], ['GET', `${A}/config/part/K11`, 'member', 200],
  ['PUT', `${A}/config/part/K11?preview=1`, 'member', 200, { doc: PART, version: '0' }],
  ['PUT', `${A}/config/part/K11`, 'admin', 409, { doc: PART, version: '999' }],
  ['DELETE', `${A}/config/part/K11?version=999`, 'admin', 409],
  ['POST', `${A}/config/resolve`, 'member', 200, { codes: ['K1'] }],
  ['POST', `${A}/config/recipe/R1/from-dsd?preview=1`, 'member', 200, { dsd: DSD, version: '0' }],
  ['POST', `${A}/config/recipe/R1/from-dsd`, 'admin', 409, { dsd: DSD, version: '999' }],
  ['GET', '/v1/config/flow', 'any', 200], ['GET', '/v1/config/flow/default', 'any', 200],
  ['PUT', '/v1/config/flow/default?preview=1', 'any', 200, { doc: FLOW, version: '0' }],
  ['PUT', '/v1/config/flow/default', 'platform', 409, { doc: FLOW, version: '999' }],
  ['DELETE', '/v1/config/flow/default?version=999', 'platform', 409],
];
const allowed = (min, role) => min === 'open' || (role !== 'none' && (min === 'any' || ROLES.indexOf(role) >= ROLES.indexOf(min)));

try {
  srv = await start();
  const profile = { name: 'Acme', members: Object.fromEntries(['member', 'reviewer', 'admin'].map((r) => [mail(r), r])) };
  M.find((m) => m[0] === 'PUT' && m[1] === A)[4] = profile;
  const must = async (p, want) => { const r = await p; if (r.status !== want) throw new Error(`setup: HTTP ${r.status} ${r.text.slice(0, 300)}`); return r; };
  await must(http('PUT', A, 'platform', profile), 200);
  await must(http('PUT', '/v1/companies/beta', 'platform', { name: 'Beta', members: {} }), 200);
  await must(http('POST', `${A}/jobs`, 'member', M.find((m) => m[1] === `${A}/jobs`)[4]), 200);
  await must(http('POST', `${A}/jobs`, 'member', { jobId: 'J-ASM', mode: 'huge_assembly_multi_dwg', assemblyCode: 'DOOR-A', length: 1000, material: 'AL6063-T5', bom: [{ code: 'K1', qty: 2 }, { code: 'K9', qty: 2 }], sources: { k1: src('K1.dxf'), k9: src('K9.dxf') } }), 200);

  console.log(`route x role (${ROLES.join(', ')})`);
  for (const [method, p, min, okStatus, body] of M) {
    const got = {}; let ok = true;
    for (const role of ROLES) {
      const want = allowed(min, role) ? okStatus : role === 'none' ? 401 : 403;
      const r = await http(method, p, role, body);
      got[role] = r.status; if (r.status !== want) { ok = false; got[role] = `${r.status} (want ${want})`; }
    }
    rows.push({ method, path: p, min, ok, got });
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${method.padEnd(6)} ${p.padEnd(52)} ${ROLES.map((r) => got[r]).join(' ')}`);
  }

  console.log('company isolation, input and limits');
  for (const p of ['', '/parts', '/jobs/x', '/config/part']) { const r = await http('GET', `/v1/companies/beta${p}`, 'admin'); check(`admin of acme reads beta${p}`, r.status === 403, r.status); }
  for (const f of ['section.jscad.js', 'section.projection.svg', 'section.verify.json', 'summary.json']) { const r = await http('GET', `${A}/jobs/J-K1/artifacts/${f}`, 'member'); check(`artifact ${f}`, r.status === 200 && r.text.length > 50, `${r.status} ${r.type}`); }
  for (const n of ['..%2Fstate.json', '..%2F..%2F..%2Fcompany.json', '..%2F..%2F..%2F..%2Fbeta%2Fcompany.json', '..%5C..%5C..%5Ccompany.json']) { const r = await http('GET', `${A}/jobs/J-K1/artifacts/${n}`, 'member'); check(`artifact path traversal ${n}`, r.status >= 400 && r.status < 500, `${r.status} ${r.j && r.j.error && r.j.error.code}`); }
  let r = await http('GET', '/v1/jobs', 'platform'); check('removed route /v1/jobs', r.status === 404, r.status);
  r = await http('POST', `${A}/jobs`, 'member', '{bad', true); check('invalid JSON', r.status === 400, r.status);
  r = await http('POST', `${A}/jobs`, 'member', { jobId: 'NO-LEN', sources: { s: src('K1.dxf') } }); check('job without length', r.status === 400 || r.status === 422, `${r.status} ${r.j.error && r.j.error.code}`);
  r = await http('POST', `${A}/jobs`, 'member', { jobId: 'GARBAGE', length: 1000, sources: { s: { name: 'x.dxf', base64: Buffer.from('not a drawing').toString('base64') } } }); check('garbage drawing is a final failure (422, not retried)', r.status === 422, `${r.status} ${r.j.error && r.j.error.code}`);
  r = await http('POST', `${A}/jobs`, 'member', JSON.stringify({ x: 'a'.repeat(3 * 1024 * 1024) }), true).catch((e) => ({ status: 0, text: e.cause ? e.cause.code : e.message }));
  check('body over MAX_BODY_MB', r.status === 413, r.status || `connection closed (${r.text}), no 413 response`);

  console.log('pause on instance 1, restart, approve on instance 2');
  r = await http('POST', `${A}/jobs`, 'member', { jobId: 'J-K11', length: 1000, sources: { section: src('K11.dxf') } }); check('K11 waits for review', r.status === 202, `${r.status} ${r.j.status}`);
  await srv.stop(); srv = await start();
  r = await http('GET', `${A}/jobs/J-K11`, 'member'); check('state survives the restart', r.j.state && r.j.state.status === 'awaitingReview', r.j.state && r.j.state.status);
  const two = await Promise.all([1, 2].map(() => http('POST', `${A}/jobs/J-K11/events`, 'reviewer', { type: 'APPROVE' })));
  const st = two.map((x) => x.status).sort(); check('two APPROVE at once: exactly one wins', st[0] === 200 && (st[1] === 409 || st[1] === 404), st.join(' + '));
  r = await http('GET', `${A}/parts`, 'member'); check('K11 is in the library', r.j.parts.includes('K11'), r.j.parts.join(','));
} finally { if (srv) await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }

const bad = rows.filter((x) => !x.ok).length + extra.filter((x) => !x.ok).length;
const o = process.argv.indexOf('--json'); if (o > 0) fs.writeFileSync(process.argv[o + 1], JSON.stringify({ roles: ROLES, rows, extra }, null, 1));
console.log(`routes: ${rows.length} x ${ROLES.length} roles = ${rows.length * ROLES.length} requests, ${extra.length} more checks, ${bad} failed`);
process.exitCode = bad ? 1 : 0;
