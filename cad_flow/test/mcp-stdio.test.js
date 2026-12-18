// The stdio MCP server Claude Code starts from .mcp.json: spawned exactly like that (node cad_flow/src/mcp-stdio.mjs,
// working directory = repo root), newline-delimited JSON-RPC over stdin/stdout. Local mode runs a real job from a
// repo path; proxy mode forwards to a real server in AUTH_MODE=iam with the caller's ID token.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
const { pathToFileURL } = require('url');
const { FakeBucket, fast, idToken, reference } = require('./helpers');

const REPO = path.resolve(__dirname, '..', '..');
const tmpStore = () => pathToFileURL(fs.mkdtempSync(path.join(os.tmpdir(), 'cadflow-mcp-'))).href;

// a client that speaks to a child process the way Claude Code does
function spawnServer(env) {
  const p = spawn(process.execPath, ['cad_flow/src/mcp-stdio.mjs'], { cwd: REPO, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  const lines = [];
  let buf = '';
  let stderr = '';
  p.stderr.on('data', (d) => { stderr += d; });
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      lines.push(line);
      const m = JSON.parse(line); // every stdout line must be JSON-RPC: no stray logs
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); }
    }
  });
  let next = 1;
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    const t = setTimeout(() => reject(new Error(`timeout ${method}\n${stderr}`)), 60000);
    waiting.set(id, (m) => { clearTimeout(t); resolve(m); });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  const raw = (s) => p.stdin.write(s + '\n');
  const close = () => new Promise((r) => { p.on('exit', r); p.stdin.end(); });
  return { request, notify, raw, close, lines, stderr: () => stderr };
}
const call = async (c, name, args) => (await c.request('tools/call', { name, arguments: args })).result;

test('.mcp.json is valid and both servers point at the stdio entry', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, '.mcp.json'), 'utf8'));
  assert.deepEqual(Object.keys(cfg.mcpServers), ['cad-flow', 'cad-flow-cloudrun']);
  for (const s of Object.values(cfg.mcpServers)) {
    assert.equal(s.type, 'stdio');
    assert.equal(s.command, 'node');
    assert.ok(fs.existsSync(path.join(REPO, s.args[0])), s.args[0]);
    // every ${VAR} has a default, otherwise Claude Code refuses the whole file when the variable is unset
    for (const v of Object.values(s.env || {})) for (const m of v.matchAll(/\$\{([^}]*)\}/g)) assert.match(m[1], /:-/, v);
  }
});

test('local mode (as Claude Code starts it): initialize, 14 tools, import a repo drawing by path, review, library', async () => {
  const c = spawnServer({ STORE_URL: tmpStore(), CAD_USER: 'QA@Example.com', CAD_FLOW_URL: '' });
  try {
    const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 'test' } });
    assert.equal(init.result.serverInfo.name, 'cad-flow');
    assert.equal(init.result.protocolVersion, '2025-06-18');
    c.notify('notifications/initialized');
    const tools = (await c.request('tools/list', {})).result.tools;
    assert.equal(tools.length, 14);
    assert.match(tools.find((t) => t.name === 'cadflow_job_run').description, /"path"/);

    const info = await call(c, 'cadflow_app_info', {});
    assert.equal(info.structuredContent.auth, 'none');

    const pass = await call(c, 'cadflow_job_run', { companyId: 'acme', job: { jobId: 'MCP-K1', length: 1000, material: 'AL6063-T5', declared: { kgPerM: reference.K1.kg_per_m }, sources: { section: { path: 'cad_flow/test/fixtures/K1.dxf' } } } });
    assert.equal(pass.structuredContent.status, 'done', JSON.stringify(pass.structuredContent.error));
    assert.equal(pass.structuredContent.verdict, 'pass');

    const rev = await call(c, 'cadflow_job_run', { companyId: 'acme', job: { jobId: 'MCP-K11', length: 1000, sources: { section: { path: 'cad_flow/test/fixtures/K11.dxf' } } } });
    assert.equal(rev.structuredContent.status, 'awaitingReview');
    const ok = await call(c, 'cadflow_job_review', { companyId: 'acme', jobId: 'MCP-K11', type: 'APPROVE', note: 'drafting line' });
    assert.equal(ok.structuredContent.status, 'done');
    assert.equal(ok.structuredContent.review.by, 'qa@example.com', 'CAD_USER is the recorded reviewer');
    assert.deepEqual((await call(c, 'cadflow_parts_list', { companyId: 'acme' })).structuredContent.parts, ['K1', 'K11']);

    const missing = await call(c, 'cadflow_job_run', { companyId: 'acme', job: { jobId: 'MCP-X', length: 1000, sources: { s: { path: 'nope/missing.dwg' } } } });
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.error.code, 'E_INPUT_SCHEMA');

    c.raw('{not json');
    assert.equal((await c.request('ping', {})).result && true, true);
    assert.ok(c.lines.some((l) => JSON.parse(l).error && JSON.parse(l).error.code === -32700));
    assert.equal(c.lines.length, 10, 'one line per request, none for the notification');
  } finally { await c.close(); }
  assert.match(c.stderr(), /local mode/);
});

test('placeholder CAD_FLOW_URL: starts, no tools, tells the user what to set (Claude Code does not show a failed server)', async () => {
  const c = spawnServer({ CAD_FLOW_URL: 'https://cad-flow-REPLACE.a.run.app' });
  try {
    const init = await c.request('initialize', { protocolVersion: '2025-06-18' });
    assert.match(init.result.instructions, /CAD_FLOW_URL/);
    assert.deepEqual((await c.request('tools/list', {})).result.tools, []);
  } finally { await c.close(); }
});

test('real CAD_FLOW_URL but no gcloud / not logged in: still starts, no tools, says how to fix (not a failed server)', async () => {
  const c = spawnServer({ CAD_FLOW_URL: 'https://cad-flow-test.a.run.app', CAD_FLOW_TOKEN: '', PATH: path.join(os.tmpdir(), 'no-gcloud-here'), LOCALAPPDATA: path.join(os.tmpdir(), 'no-gcloud-here') });
  try {
    const init = await c.request('initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.name, 'cad-flow-cloudrun');
    assert.match(init.result.instructions, /取得 ID token 失敗.*gcloud auth login/);
    assert.deepEqual((await c.request('tools/list', {})).result.tools, []);
    const r = await c.request('tools/call', { name: 'cadflow_app_info', arguments: {} });
    assert.equal(r.result.isError, true);
    assert.equal(r.result.structuredContent.error.code, 'E_UNAUTHENTICATED');
  } finally { await c.close(); }
});

test('proxy mode: forwards to a real server (AUTH_MODE=iam) with the ID token; roles come from the service', async () => {
  const { createServer } = await import('../src/server.mjs');
  const { createStore } = require('../src/store');
  const { proxyHandler, serve } = await import('../src/mcp-stdio.mjs');
  const server = createServer({ store: createStore('gs://b/mcp', { bucket: new FakeBucket() }), quiet: true, authMode: 'iam', platformAdmins: ['owner@x.example'], ...fast });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const bearer = (who) => idToken(who).replace(/^Bearer /, '');
  try {
    // platform admin creates the company over REST
    await fetch(`${url}/v1/companies/acme`, { method: 'PUT', headers: { authorization: idToken('owner@x.example'), 'content-type': 'application/json' }, body: JSON.stringify({ members: { 'dev@acme.example': 'member' } }) });

    const session = async (who, msgs) => {
      const input = new PassThrough(); const output = new PassThrough();
      let out = '';
      output.on('data', (d) => { out += d; });
      let calls = 0;
      const done = serve(proxyHandler({ CAD_FLOW_URL: `${url}/` }, { tokenFn: () => { calls++; return bearer(who); } }), { input, output });
      for (const m of msgs) input.write(JSON.stringify(m) + '\n');
      input.end();
      await done;
      return { res: out.trim().split('\n').map((l) => JSON.parse(l)), tokenCalls: calls };
    };
    const job = { jobId: 'PX-K1', length: 1000, sources: { section: { path: path.join(__dirname, 'fixtures', 'K1.dxf') } } };
    const member = await session('dev@acme.example', [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cadflow_job_run', arguments: { companyId: 'acme', job } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cadflow_config_set', arguments: { companyId: 'acme', kind: 'part', name: 'K1', doc: {}, version: '0' } } },
    ]);
    assert.equal(member.res.length, 3, 'no line for the notification');
    assert.equal(member.res[0].result.serverInfo.name, 'cad-flow');
    assert.equal(member.tokenCalls, 1, 'token fetched once and cached');
    const run = member.res[1].result;
    assert.equal(run.isError, undefined, JSON.stringify(run));
    assert.deepEqual([run.structuredContent.status, run.structuredContent.verdict, run.structuredContent.companyId], ['done', 'pass', 'acme']);
    assert.equal(member.res[2].result.structuredContent.error.code, 'E_FORBIDDEN', 'member cannot write config: enforced by the service');

    const outsider = await session('eve@other.example', [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cadflow_parts_list', arguments: { companyId: 'acme' } } }]);
    assert.equal(outsider.res[0].result.structuredContent.error.code, 'E_FORBIDDEN');

    // token failure -> readable tool error, not a crash
    const input = new PassThrough(); const output = new PassThrough(); let out = '';
    output.on('data', (d) => { out += d; });
    const done = serve(proxyHandler({ CAD_FLOW_URL: url }, { tokenFn: () => { throw new Error('gcloud: not logged in'); } }), { input, output });
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'cadflow_app_info', arguments: {} } }) + '\n');
    await done;
    const r = JSON.parse(out);
    assert.equal(r.result.isError, true);
    assert.equal(r.result.structuredContent.error.code, 'E_UNAUTHENTICATED');
  } finally { await new Promise((r) => server.close(r)); }
});

test('expandPaths: only cadflow_job_run sources with { path } are inlined; other sources untouched', async () => {
  const { expandPaths } = await import('../src/mcp-stdio.mjs');
  const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cadflow_job_run', arguments: { companyId: 'a', job: { sources: { a: { path: 'test/fixtures/K1.dxf' }, b: { uri: 'gs://x/y.dwg' } } } } } };
  const out = expandPaths(msg, path.resolve(__dirname, '..'));
  const a = out.params.arguments.job.sources.a;
  assert.equal(a.name, 'K1.dxf');
  assert.equal(Buffer.from(a.base64, 'base64').toString('utf8'), fs.readFileSync(path.join(__dirname, 'fixtures', 'K1.dxf'), 'utf8'));
  assert.equal(a.path, undefined);
  assert.deepEqual(out.params.arguments.job.sources.b, { uri: 'gs://x/y.dwg' });
  assert.equal(msg.params.arguments.job.sources.a.base64, undefined, 'input not mutated');
  const other = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cadflow_config_get', arguments: { path: 'x' } } };
  assert.equal(expandPaths(other), other);
});
