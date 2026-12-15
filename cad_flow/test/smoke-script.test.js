// tools/smoke.sh — the post-deploy check the Cloud Run workflow runs — against a real local server process
// (node src/server.mjs, AUTH_MODE=iam, the same identity path as Cloud Run). It must pass against a good service and
// fail loudly against a bad one. Also: nothing a client calls may end in "z" — Cloud Run answers /healthz itself (404).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { pkgDir } = require('../src/dwg.js');

const ROOT = path.resolve(__dirname, '..');
const SMOKE = path.join(ROOT, 'tools', 'smoke.sh').replace(/\\/g, '/');
const haveBash = (() => { const r = spawnSync('bash', ['-c', 'command -v curl >/dev/null && echo ok'], { encoding: 'utf8' }); return r.status === 0 && r.stdout.trim() === 'ok'; })();
const opts = { skip: !haveBash && 'bash / curl not available' };
const jwt = (email) => `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ email, sub: '42' })).toString('base64url')}.sig`;
const ADMIN = 'gh-deployer@p1.iam.gserviceaccount.com';

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), STORE_URL: 'memory:', AUTH_MODE: 'iam', PLATFORM_ADMINS: `${ADMIN};ops@example.com` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = ''; child.stderr.on('data', (d) => { err += d; });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${url}/health`)).ok) return { url, stop: () => child.kill() }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server did not start: ${err}`);
}
function smoke(env) {
  return new Promise((resolve) => {
    const c = spawn('bash', [SMOKE], { env: { ...process.env, ...env } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, out, err }));
  });
}

let srv;
test.before(async () => { if (haveBash) srv = await startServer(); });
test.after(() => srv && srv.stop());

test('smoke.sh passes against a good service (iam identity, platform admin): every check', opts, async () => {
  const dwg = pkgDir() ? '1' : '0';
  const r = await smoke({ BASE_URL: srv.url, TOKEN: jwt(ADMIN), RUN_ID: 't1', SMOKE_DWG: dwg });
  assert.equal(r.code, 0, r.out + r.err);
  for (const re of [/GET \/health: app .*dwg engine/, /company gh-smoke created/, /job K1\.dxf: pass, 0\.70\d+ kg\/m/, /GET job: processing>.*done/,
    /artifact section\.projection\.svg \(\d+ bytes\)/, /library: parts K1/, /config resolve: configSetHash [0-9a-f]{16}/, /config preview/,
    /MCP initialize: cad-flow/, /MCP tools\/list: 14 tools/, /MCP cadflow_app_info: auth iam/, /MCP cadflow_parts_list: K1 present/,
    /errors: unknown job 404, bad company id 400/, /all \d+ checks passed/]) assert.match(r.out, re);
  if (dwg === '1') assert.match(r.out, /job K1\.dwg \(CadCraft\): pass, from dwg/);
  // a re-run of the same workflow run (same job ids, same input) is fine: cached results
  const again = await smoke({ BASE_URL: srv.url, TOKEN: jwt(ADMIN), RUN_ID: 't1', SMOKE_DWG: dwg });
  assert.equal(again.code, 0, again.out + again.err);
});

test('smoke.sh fails loudly: not a platform admin, no token, open service when private expected, missing DWG engine, dead URL', opts, async () => {
  const notAdmin = await smoke({ BASE_URL: srv.url, TOKEN: jwt('someone@example.com'), SMOKE_DWG: '0' });
  assert.notEqual(notAdmin.code, 0);
  assert.match(notAdmin.err, /FAIL PUT company: HTTP 403/);
  assert.match(notAdmin.err, /E_FORBIDDEN/, 'the response body is printed for the log');

  const noToken = await smoke({ BASE_URL: srv.url, TOKEN: '', SMOKE_DWG: '0' });
  assert.match(noToken.err, /FAIL PUT company: HTTP 401/);

  // a local process answers /health without a token: on Cloud Run that would mean the service is public
  const open = await smoke({ BASE_URL: srv.url, TOKEN: jwt(ADMIN), EXPECT_PRIVATE: '1', SMOKE_DWG: '0' });
  assert.match(open.err, /FAIL service answers without a token: HTTP 200/);

  if (!pkgDir()) {
    const noEngine = await smoke({ BASE_URL: srv.url, TOKEN: jwt(ADMIN), SMOKE_DWG: '1' });
    assert.match(noEngine.err, /FAIL DWG engine missing in the image \(dwg=missing\)/);
  }

  const dead = await smoke({ BASE_URL: 'http://127.0.0.1:9', TOKEN: jwt(ADMIN), SMOKE_DWG: '0' });
  assert.match(dead.err, /FAIL GET \/health: HTTP 000/);
});

test('no client calls a path ending in "z" (Cloud Run answers /healthz, /readyz, ... itself with 404)', () => {
  const files = ['../.github/workflows/cad-flow-deploy.yml', '../.github/workflows/cad-flow.yml', 'tools/smoke.sh', 'deploy.sh',
    '../gas/CadImport.js', 'orchestrator/cad_flows.py', 'orchestrator/tests/test_e2e_real_service.py', 'src/mcp-stdio.mjs'];
  for (const f of files) {
    const code = fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').filter((l) => !/^\s*(#|\/\/|\*)/.test(l)).map((l) => l.replace(/\s#\s.*$|\/\/.*$/, '')).join('\n');
    const hits = code.match(/["'`/$}][\w-]*\/(?:healthz|readyz|livez)\b(?!\?)/g) || [];
    assert.deepEqual(hits, [], `${f} calls a reserved path`);
  }
});
