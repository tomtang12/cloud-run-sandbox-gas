// tools/mcp-fullflow.mjs — every cadflow_* tool, read and write, through the stdio MCP server exactly as Claude Code
// starts it — in both .mcp.json modes: local (in-process) and proxy (cad-flow-cloudrun) against a real server process
// in AUTH_MODE=iam, the identity path Cloud Run uses. A caller without a role must be refused by the service.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'tools', 'mcp-fullflow.mjs');
const jwt = (email) => `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ email, sub: '7' })).toString('base64url')}.sig`;
const OWNER = 'owner@corp.example';
const DWG = require('../src/dwg.js').pkgDir() ? '1' : '0'; // proxy mode defaults to 1 (Cloud Run has CadCraft)

const run = (env) => new Promise((resolve) => {
  const c = spawn(process.execPath, [SCRIPT], { env: { ...process.env, CAD_FLOW_URL: '', CAD_FLOW_TOKEN: '', ...env } });
  let out = ''; let err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (code) => resolve({ code, out, err }));
});
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });

function assertFull(r) {
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /all \d+ checks passed \(14\/14 tools/);
  for (const re of [/K1\.dxf -> done\/pass, 0\.70\d+ kg\/m/, /APPROVE -> done/, /E_CONFLICT \(optimistic lock\)/, /configSetHash [0-9a-f]{16} -> [0-9a-f]{16}/,
    /with the part setting -> done\/pass/, /E_MODULE_DRIFT/, /preview: 4 instances/, /assembly DOOR-E2E .* -> pass, total 2\.94\d* kg/,
    /A_BOM_MISSING/, /global flow unchanged/]) assert.match(r.out, re);
}

test('local mode: all 14 tools, read and write, success and error paths', async () => {
  assertFull(await run({ STORE_URL: 'memory:', RUN_ID: 'local' }));
});

test('proxy mode (cad-flow-cloudrun) against a real server, AUTH_MODE=iam: same flow; a stranger is refused', async () => {
  const port = await freePort();
  const srv = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
    env: { ...process.env, PORT: String(port), STORE_URL: 'memory:', AUTH_MODE: 'iam', PLATFORM_ADMINS: `${OWNER};ops@corp.example` }, stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${url}/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
    const r = await run({ CAD_FLOW_URL: url, CAD_FLOW_TOKEN: jwt(OWNER), RUN_ID: 'proxy', MCP_DWG: DWG });
    assertFull(r);
    assert.match(r.out, /auth iam/);
    assert.match(r.out, /APPROVE -> done, by owner@corp\.example/, 'reviewer is the token identity');

    const s = await run({ CAD_FLOW_URL: url, CAD_FLOW_TOKEN: jwt('stranger@corp.example'), RUN_ID: 'stranger' });
    assert.equal(s.code, 1);
    assert.match(s.err, /FAIL job_run K1\.dxf: E_FORBIDDEN/);
  } finally { srv.kill(); }
});
