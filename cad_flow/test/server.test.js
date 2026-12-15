// HTTP + MCP over a real server on a GCS store (fake bucket), AUTH_MODE=iam: the caller is read from the ID token the
// way Cloud Run forwards it. Roles per company (member / reviewer / admin) and platform admins are enforced on REST
// and on MCP tools alike (both go through api.js).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { job, FakeBucket, fast, reference, idToken } = require('./helpers');
const DSD = require('./fixtures/dsd/K9_2F2S.json');

let base, server;
const OWNER = 'owner@platform.example', ADMIN = 'admin@acme.example', QA = 'qa@acme.example', DEV = 'dev@acme.example', OUT = 'someone@beta.example';
test.before(async () => {
  const { createServer } = await import('../src/server.mjs');
  const { createStore } = require('../src/store');
  server = createServer({ store: createStore('gs://cad-bucket/http', { bucket: new FakeBucket() }), quiet: true, authMode: 'iam', platformAdmins: [OWNER], ...fast });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // the platform admin creates the company and its members
  const r = await call('PUT', '/v1/companies/acme', OWNER, { name: 'ACME 鋁業', members: { [ADMIN]: 'admin', [QA]: 'reviewer', [DEV]: 'member' } });
  assert.equal(r.status, 200);
});
test.after(() => new Promise((r) => server.close(r)));

async function call(method, p, who, body) {
  const headers = { 'content-type': 'application/json' };
  if (who) headers.authorization = idToken(who);
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const t = await r.text();
  let json = null;
  try { json = JSON.parse(t); } catch { /* raw */ }
  return { status: r.status, body: json, text: t, type: r.headers.get('content-type') };
}
const mcp = (who, method, params, id = 1) => call('POST', '/mcp', who, { jsonrpc: '2.0', id, method, params });
const tool = async (who, name, args) => (await mcp(who, 'tools/call', { name, arguments: args })).body.result;

test('GET /health and /healthz (no token) and 401 without a token elsewhere', async () => {
  // /health is the one that works on Cloud Run: Google answers paths ending in "z" (/healthz) itself with 404
  const hz = await call('GET', '/healthz');
  assert.equal(hz.status, 200);
  const h = await call('GET', '/health');
  assert.equal(h.status, 200);
  assert.deepEqual(h.body, hz.body);
  assert.equal((await call('GET', '/healthzz')).status, 404);
  assert.equal(h.body.auth, 'iam');
  assert.equal(h.body.store, 'gs://cad-bucket/http');
  assert.match(h.body.versions.importer, /^1\.0\.0-/);
  assert.equal((await call('GET', '/v1/companies/acme/parts')).status, 401);
  assert.equal((await call('POST', '/v1/jobs', DEV, {})).status, 404, 'no company-less routes any more');
});

test('roles: member runs a job (200) and downloads artifacts; an outsider gets 403; profile writes are platform-only', async () => {
  const r = await call('POST', '/v1/companies/acme/jobs', DEV, job('HTTP-K9', { section: 'K9.dxf' }, { declared: { kgPerM: reference.K9.kg_per_m } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.verdict, 'pass');
  const svg = await call('GET', '/v1/companies/acme/jobs/HTTP-K9/artifacts/section.projection.svg', DEV);
  assert.equal(svg.type, 'image/svg+xml');
  assert.match((await call('GET', '/v1/companies/acme/jobs/HTTP-K9/artifacts/section.jscad.js', DEV)).text, /extrudeLinear\(\{ height: 1000 \}/);
  assert.deepEqual((await call('GET', '/v1/companies/acme/parts', DEV)).body.parts, ['K9']);
  assert.equal((await call('GET', '/v1/companies/acme/parts/K9', DEV)).body.latest.jobId, 'HTTP-K9');
  for (const [m, p] of [['GET', '/v1/companies/acme/jobs/HTTP-K9'], ['GET', '/v1/companies/acme/parts'], ['POST', '/v1/companies/acme/jobs']]) {
    const x = await call(m, p, OUT, m === 'POST' ? job('X', { section: 'K9.dxf' }) : undefined);
    assert.equal(x.status, 403, `${m} ${p}`);
    assert.equal(x.body.error.code, 'E_FORBIDDEN');
  }
  assert.equal((await call('PUT', '/v1/companies/acme', ADMIN, { members: { [OUT]: 'admin' } })).status, 403, 'a company admin cannot hand out roles');
});

test('review: 202 for a member\'s job; a member cannot APPROVE (403), a reviewer can (200, by = token email)', async () => {
  const r = await call('POST', '/v1/companies/acme/jobs', DEV, job('HTTP-REV', { section: 'K1.dxf' }, { declared: { kgPerM: 1.5 } }));
  assert.equal(r.status, 202);
  assert.equal((await call('GET', '/v1/companies/acme/jobs/HTTP-REV', DEV)).body.awaitingReview, true);
  assert.equal((await call('POST', '/v1/companies/acme/jobs/HTTP-REV/events', DEV, { type: 'APPROVE' })).status, 403);
  const a = await call('POST', '/v1/companies/acme/jobs/HTTP-REV/events', QA, { type: 'APPROVE', note: 'old die' });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.review, { decision: 'approved', by: QA, note: 'old die' });
  assert.equal((await call('POST', '/v1/companies/acme/jobs/HTTP-REV/events', QA, { type: 'APPROVE' })).status, 404);
});

test('config over REST: admin writes with the version lock (409 when stale), member cannot write, preview writes nothing', async () => {
  const p = '/v1/companies/acme/config/part/K1';
  assert.equal((await call('PUT', p, DEV, { doc: { rotateDeg: 90 }, version: '0' })).status, 403);
  const pv = await call('PUT', `${p}?preview=1`, DEV, { doc: { rotateDeg: 90 }, version: '0' });
  assert.deepEqual([pv.status, pv.body.preview, pv.body.valid], [200, true, true]);
  assert.equal((await call('GET', p, DEV)).body.version, '0', 'preview wrote nothing');
  const w = await call('PUT', p, ADMIN, { doc: { rotateDeg: 90 }, version: '0' });
  assert.equal(w.status, 200);
  const stale = await call('PUT', p, ADMIN, { doc: { rotateDeg: -90 }, version: '0' });
  assert.deepEqual([stale.status, stale.body.error.code], [409, 'E_CONFLICT']);
  assert.equal((await call('PUT', p, ADMIN, { doc: { rotateDeg: -90 }, version: w.body.version })).status, 200);
  const bad = await call('PUT', p, ADMIN, { doc: { rotateDeg: 999 }, version: '0' });
  assert.deepEqual([bad.status, bad.body.error.code], [400, 'E_CONFIG_INVALID']);
  assert.deepEqual((await call('GET', '/v1/companies/acme/config/part', DEV)).body.names, ['K1']);
  const res = await call('POST', '/v1/companies/acme/config/resolve', DEV, { codes: ['K1'] });
  assert.equal(res.body.parts.K1.partConfig.doc.rotateDeg, -90);
  // global layer: any caller reads, only the platform admin writes
  assert.equal((await call('PUT', '/v1/config/flow/default', ADMIN, { doc: { partParallel: 2 }, version: '0' })).status, 403);
  assert.equal((await call('PUT', '/v1/config/flow/default', OWNER, { doc: { partParallel: 2 }, version: '0' })).status, 200);
  assert.equal((await call('GET', '/v1/config/flow/default', DEV)).body.doc.partParallel, 2);
});

test('MCP: initialize, tools/list (dsd-style names), errors are tool results; same roles as REST', async () => {
  const init = await mcp(DEV, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.body.result.serverInfo.name, 'cad-flow');
  assert.equal((await call('POST', '/mcp', DEV, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const names = (await mcp(DEV, 'tools/list', {})).body.result.tools.map((t) => t.name);
  for (const n of ['cadflow_app_info', 'cadflow_config_get', 'cadflow_config_set', 'cadflow_config_resolve', 'cadflow_recipe_from_dsd', 'cadflow_job_review', 'cadflow_parts_list']) assert.ok(names.includes(n), n);
  assert.ok(names.every((n) => /^cadflow_[a-z]+(_[a-z]+)+$/.test(n)));
  assert.equal((await mcp(DEV, 'nope', {})).body.error.code, -32601);
  assert.equal((await call('POST', '/mcp', DEV, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).status, 400, 'no batches');

  const info = await tool(DEV, 'cadflow_app_info', {});
  assert.equal(info.structuredContent.precedence, 'image default → global → company → recipe → part');
  const denied = await tool(DEV, 'cadflow_config_set', { companyId: 'acme', kind: 'part', name: 'K9', doc: {}, version: '0' });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.error.code, 'E_FORBIDDEN');
  const outsider = await tool(OUT, 'cadflow_parts_list', { companyId: 'acme' });
  assert.equal(outsider.structuredContent.error.code, 'E_FORBIDDEN');
});

test('MCP + dsd: preview a recipe from dsd_assembly_get, write it with the lock, resolve it, a stale write conflicts', async () => {
  const pv = await tool(DEV, 'cadflow_recipe_from_dsd', { companyId: 'acme', recipeId: 'K9_2F2S', dsd: DSD, version: '0', preview: true });
  assert.equal(pv.isError, undefined);
  assert.equal(pv.structuredContent.preview, true);
  assert.equal(pv.structuredContent.recipe.instances.length, 4);
  assert.deepEqual(pv.structuredContent.skipped.map((s) => s.id), ['glass']);
  const w = await tool(ADMIN, 'cadflow_recipe_from_dsd', { companyId: 'acme', recipeId: 'K9_2F2S', dsd: DSD, version: '0' });
  assert.match(w.structuredContent.version, /^\d+$/);
  const again = await tool(ADMIN, 'cadflow_recipe_from_dsd', { companyId: 'acme', recipeId: 'K9_2F2S', dsd: DSD, version: '0' });
  assert.equal(again.structuredContent.error.code, 'E_CONFLICT');
  const got = await tool(DEV, 'cadflow_config_get', { companyId: 'acme', kind: 'recipe', name: 'K9_2F2S' });
  assert.equal(got.structuredContent.doc.source.dsd.version, 2);
  const res = await tool(DEV, 'cadflow_config_resolve', { companyId: 'acme', recipeId: 'K9_2F2S', codes: ['Z9'] });
  assert.deepEqual(res.structuredContent.instances.map((i) => i.id), ['stile_L', 'stile_R', 'rail_top', 'rail_bot']);
  const patch = await tool(ADMIN, 'cadflow_config_set', { companyId: 'acme', kind: 'part', name: 'Z9', doc: { rules: { verify: { decisions: { V_AREA_DRIFT: { type: 'fail' } } } } }, version: '0' });
  assert.equal(patch.isError, undefined);
  const res2 = await tool(DEV, 'cadflow_config_resolve', { companyId: 'acme', recipeId: 'K9_2F2S', codes: ['Z9'] });
  assert.notEqual(res2.structuredContent.configSetHash, res.structuredContent.configSetHash);
});

test('error mapping: 400 bad JSON / schema / company id, 422 deterministic failure, 404 unknown route / job', async () => {
  assert.equal((await call('POST', '/v1/companies/acme/jobs', DEV, '{not json')).status, 400);
  assert.equal((await call('POST', '/v1/companies/acme/jobs', DEV, { jobId: 'x' })).status, 400);
  assert.equal((await call('GET', '/v1/companies/ACME!/parts', OWNER)).status, 400);
  const bad = await call('POST', '/v1/companies/acme/jobs', DEV, job('HTTP-H12', { section: 'H12.dxf' }));
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, 'E_UNKNOWN_DWG_PATTERN');
  assert.equal((await call('POST', '/v1/companies/acme/jobs/X/events', QA, { type: 'MAYBE' })).status, 400);
  assert.equal((await call('GET', '/v1/nothing', DEV)).status, 404);
  assert.equal((await call('GET', '/v1/companies/acme/jobs/NOPE', DEV)).status, 404);
});

test('AUTH_MODE default fails closed: iam on Cloud Run, none locally, no default on other hosted runtimes (FC)', async () => {
  const { authModeOf } = await import('../src/server.mjs');
  assert.equal(authModeOf(undefined, { K_SERVICE: 'cad-flow' }), 'iam');
  assert.equal(authModeOf(undefined, {}), 'none');
  assert.throws(() => authModeOf(undefined, { FC_FUNCTION_NAME: 'cad-flow' }), /AUTH_MODE/);
  assert.equal(authModeOf(undefined, { FC_FUNCTION_NAME: 'cad-flow', AUTH_MODE: 'iam' }), 'iam');
  assert.throws(() => authModeOf('open', {}), /iam 或 none/);
});
