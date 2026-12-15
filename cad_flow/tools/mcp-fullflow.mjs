#!/usr/bin/env node
// Full read / write test of cad-flow THROUGH THE MCP SERVER, started exactly as Claude Code starts it from .mcp.json
// (node cad_flow/src/mcp-stdio.mjs, working directory = repo root, JSON-RPC over stdio). All 14 cadflow_* tools,
// success and error paths, in the order docs/PROMPT-cloudrun-mcp-full-test.md asks an AI agent to follow.
//
//   Cloud Run (proxy mode):
//     CAD_FLOW_URL=https://cad-flow-xxx.a.run.app CAD_FLOW_TOKEN=$(gcloud auth print-identity-token) \
//       node cad_flow/tools/mcp-fullflow.mjs
//   local (in-process service, nothing to set):
//     node cad_flow/tools/mcp-fullflow.mjs
//
//   COMPANY=mcp-e2e   company the test writes to (never a real one); RUN_ID makes job ids unique (default: time)
//   MCP_DWG=1|0       also import a real .dwg (Cloud Run: 1; local: 1 when CadCraft is installed)
//   --json <file>     also write every call and result as JSON
//
// Writes only to COMPANY (jobs, part library, one part setting, one recipe) and cleans the settings up again.
// Global settings are only read and previewed, never written. Exit code 0 = every check passed.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const FIX = 'cad_flow/test/fixtures';
const COMPANY = process.env.COMPANY || 'mcp-e2e';
const RUN = process.env.RUN_ID || new Date().toISOString().replace(/\D/g, '').slice(2, 14);
const PROXY = !!process.env.CAD_FLOW_URL;
const DWG = process.env.MCP_DWG !== undefined ? process.env.MCP_DWG === '1' : PROXY || !!require('../src/dwg.js').pkgDir();
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;

// ---------------------------------------------------------------- MCP client over stdio (like Claude Code)
const child = spawn(process.execPath, ['cad_flow/src/mcp-stdio.mjs'], { cwd: REPO, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });
const waiting = new Map();
let buf = '';
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { die(`stdout line is not JSON-RPC: ${line.slice(0, 200)}`); }
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); w(m); }
  }
});
let nextId = 1;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const t = setTimeout(() => reject(new Error(`timeout: ${method}\n${stderr}`)), 180000);
  waiting.set(id, (m) => { clearTimeout(t); resolve(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});

const log = [];
const counts = {};
let pass = 0;
function die(msg) { console.error(`  FAIL ${msg}`); if (stderr.trim()) console.error(`  (mcp stderr) ${stderr.trim().split('\n').slice(-5).join('\n  ')}`); finish(1); }
function ok(tool, what) { pass++; console.log(`  ok   ${tool.padEnd(24)} ${what}`); }
// call a tool; returns { sc, isError, code }
async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args });
  if (r.error) die(`${name}: JSON-RPC error ${r.error.code} ${r.error.message}`);
  const sc = r.result.structuredContent ?? JSON.parse(r.result.content[0].text);
  counts[name] = (counts[name] || 0) + 1;
  log.push({ tool: name, args: shrink(args), isError: !!r.result.isError, result: sc });
  return { sc, isError: !!r.result.isError, code: sc && sc.error && sc.error.code };
}
const shrink = (a) => JSON.parse(JSON.stringify(a, (k, v) => (k === 'dsd' ? `<dsd ${v.id} v${v.version}>` : v)));
const must = (cond, what) => { if (!cond) die(what); };
const expectErr = (r, code, what) => must(r.isError && r.code === code, `${what}: expected ${code}, got ${r.isError ? r.code : 'success'} ${JSON.stringify(r.sc).slice(0, 300)}`);
const expectOk = (r, what) => must(!r.isError, `${what}: ${r.code} ${r.sc && r.sc.error && r.sc.error.message}`);
const k = (s) => `T-${s}-${RUN}`;
const src = (f) => ({ path: `${FIX}/${f}` });

function finish(code) {
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ company: COMPANY, run: RUN, proxy: PROXY, dwg: DWG, pass, counts, calls: log }, null, 2));
  child.stdin.end();
  if (code === 0) {
    console.log(`\n  calls per tool: ${Object.entries(counts).map(([t, n]) => `${t.replace('cadflow_', '')} ${n}`).join(', ')}`);
    console.log(`cad-flow MCP full flow: all ${pass} checks passed (${Object.keys(counts).length}/14 tools, ${log.length} calls)`);
  }
  process.exit(code);
}

// ---------------------------------------------------------------- the flow
console.log(`cad-flow MCP full flow: ${PROXY ? `proxy -> ${process.env.CAD_FLOW_URL}` : 'local'} (company ${COMPANY}, run ${RUN}, dwg ${DWG ? 1 : 0})`);
try {
  // 0. handshake
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-fullflow', version: '1' } });
  must(init.result && init.result.serverInfo, `initialize: ${JSON.stringify(init.error || init.result)}`);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  ok('initialize', `${init.result.serverInfo.name} ${init.result.serverInfo.version}`);
  const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
  must(tools.length === 14, `tools/list: ${tools.length} tools (expected 14)${tools.length ? '' : ' — CAD_FLOW_URL placeholder or not logged in?'}`);
  ok('tools/list', `${tools.length} tools`);

  // 1. environment (R)
  let r = await call('cadflow_app_info', {});
  expectOk(r, 'app_info'); must(r.sc.tools.length === 14, 'app_info tools');
  if (PROXY) must(r.sc.auth === 'iam', `app_info: auth ${r.sc.auth} (expected iam on Cloud Run)`);
  ok('cadflow_app_info', `app ${r.sc.versions.app}, auth ${r.sc.auth}, store ${r.sc.store}`);

  // clean leftovers of an interrupted earlier run (same company): part setting K11, recipe
  for (const [kind, name] of [['part', 'K11'], ['recipe', 'DOOR-E2E']]) {
    const g = await call('cadflow_config_get', { companyId: COMPANY, kind, name });
    if (!g.isError && g.sc.doc) { expectOk(await call('cadflow_config_delete', { companyId: COMPANY, kind, name, version: g.sc.version }), `cleanup ${kind}/${name}`); ok('cadflow_config_delete', `cleanup leftover ${kind}/${name}`); }
  }

  // 2. import (W): DXF pass, real DWG pass, K11 needs review
  r = await call('cadflow_job_run', { companyId: COMPANY, job: { jobId: k('K1'), length: 1000, material: 'AL6063-T5', declared: { kgPerM: { section: 0.707 } }, sources: { section: src('K1.dxf') } } });
  expectOk(r, 'job_run K1.dxf'); must(r.sc.status === 'done' && r.sc.verdict === 'pass', `job_run K1.dxf: ${r.sc.status}/${r.sc.verdict}`);
  ok('cadflow_job_run', `K1.dxf -> done/pass, ${r.sc.parts.section.kgPerM} kg/m, area ${r.sc.parts.section.area_mm2.model} mm2`);
  if (DWG) {
    r = await call('cadflow_job_run', { companyId: COMPANY, job: { jobId: k('K1DWG'), length: 1000, material: 'AL6063-T5', sources: { section: src('K1.dwg') } } });
    expectOk(r, 'job_run K1.dwg'); must(r.sc.verdict === 'pass' && r.sc.dwgs.section.from === 'dwg', `job_run K1.dwg: ${r.sc.verdict} from ${r.sc.dwgs && r.sc.dwgs.section.from}`);
    ok('cadflow_job_run', `K1.dwg -> pass, converted from dwg (CadCraft)`);
  }
  r = await call('cadflow_job_run', { companyId: COMPANY, job: { jobId: k('K11'), length: 1000, sources: { section: src('K11.dxf') } } });
  expectOk(r, 'job_run K11'); must(r.sc.status === 'awaitingReview', `job_run K11: ${r.sc.status} (expected awaitingReview)`);
  ok('cadflow_job_run', `K11.dxf -> awaitingReview`);

  // 3. job state (R), review (W)
  r = await call('cadflow_job_get', { companyId: COMPANY, jobId: k('K11') });
  expectOk(r, 'job_get'); must(r.sc.state.status === 'awaitingReview', 'job_get state');
  ok('cadflow_job_get', `history ${r.sc.state.history.map((h) => h.state).join('>')}`);
  r = await call('cadflow_job_review', { companyId: COMPANY, jobId: k('K11'), type: 'APPROVE', note: 'mcp-fullflow: cavity line is drafting, ok' });
  expectOk(r, 'job_review'); must(r.sc.status === 'done', `job_review: ${r.sc.status}`);
  ok('cadflow_job_review', `APPROVE -> done, by ${r.sc.review.by}`);
  expectErr(await call('cadflow_job_review', { companyId: COMPANY, jobId: k('K11'), type: 'APPROVE' }), 'E_NOT_FOUND', 'second review');
  ok('cadflow_job_review', 'second APPROVE -> E_NOT_FOUND (no double review)');

  // 4. library (R)
  r = await call('cadflow_parts_list', { companyId: COMPANY });
  must(r.sc.parts.includes('K1') && r.sc.parts.includes('K11'), `parts_list: ${JSON.stringify(r.sc.parts)}`);
  ok('cadflow_parts_list', r.sc.parts.join(','));
  r = await call('cadflow_part_get', { companyId: COMPANY, code: 'K1' });
  expectOk(r, 'part_get'); ok('cadflow_part_get', `K1 latest ${r.sc.latest.verdict}, history ${r.sc.history.length}`);
  expectErr(await call('cadflow_part_get', { companyId: COMPANY, code: 'NOPE' }), 'E_NOT_FOUND', 'part_get NOPE');
  ok('cadflow_part_get', 'NOPE -> E_NOT_FOUND');

  // 5. settings: read, preview, write with optimistic lock, effect, drift, delete
  r = await call('cadflow_config_list', { companyId: COMPANY, kind: 'part' }); expectOk(r, 'config_list');
  ok('cadflow_config_list', `company part settings: [${r.sc.names.join(',')}]`);
  r = await call('cadflow_config_list', { kind: 'rules' }); expectOk(r, 'config_list global');
  ok('cadflow_config_list', `global rules: [${r.sc.names.join(',')}]`);
  r = await call('cadflow_config_get', { companyId: COMPANY, kind: 'rules', name: 'verify' }); expectOk(r, 'config_get rules');
  ok('cadflow_config_get', `company rules/verify: ${r.sc.doc ? 'own' : `inherited ${r.sc.inherited}`}`);
  r = await call('cadflow_config_get', { kind: 'flow', name: 'default' }); expectOk(r, 'config_get flow');
  const globalFlowBefore = r.sc.version;
  r = await call('cadflow_config_set', { kind: 'flow', name: 'default', doc: { partParallel: 2 }, version: r.sc.version, preview: true });
  expectOk(r, 'global flow preview'); must(r.sc.valid === true, 'global flow preview valid');
  ok('cadflow_config_set', 'global flow preview: valid (nothing written)');
  const before = (await call('cadflow_config_resolve', { companyId: COMPANY, codes: ['K11'] })).sc;
  ok('cadflow_config_resolve', `configSetHash ${before.configSetHash}`);

  r = await call('cadflow_job_run', { companyId: COMPANY, job: { jobId: k('DRIFT'), length: 1000, sources: { section: src('K11.dxf') } } });
  must(r.sc.status === 'awaitingReview', `job_run DRIFT: ${r.sc.status}`);
  ok('cadflow_job_run', 'K11.dxf (2nd job) -> awaitingReview, kept open for the drift check');

  const g = await call('cadflow_config_get', { companyId: COMPANY, kind: 'part', name: 'K11' });
  expectOk(g, 'config_get part'); ok('cadflow_config_get', `part/K11 version ${JSON.stringify(g.sc.version)}`);
  const doc = { rules: { verify: { decisions: { V_CAVITY_ZERO_WALL: { disabled: true } } } } };
  r = await call('cadflow_config_set', { companyId: COMPANY, kind: 'part', name: 'K11', doc, version: g.sc.version, preview: true });
  expectOk(r, 'config_set preview'); must(r.sc.valid === true && r.sc.preview === true, 'preview valid');
  ok('cadflow_config_set', 'part K11 preview: valid, nothing written');
  expectErr(await call('cadflow_config_set', { companyId: COMPANY, kind: 'part', name: 'K11', doc: { rules: { verify: { decisions: { V_NOT_A_RULE: { disabled: true } } } } }, version: g.sc.version, preview: true }), 'E_CONFIG_INVALID', 'invalid rule');
  ok('cadflow_config_set', 'unknown rule V_NOT_A_RULE -> E_CONFIG_INVALID');
  r = await call('cadflow_config_set', { companyId: COMPANY, kind: 'part', name: 'K11', doc, version: g.sc.version });
  expectOk(r, 'config_set write'); const v1 = r.sc.version;
  ok('cadflow_config_set', `part K11 written, version ${v1}`);
  expectErr(await call('cadflow_config_set', { companyId: COMPANY, kind: 'part', name: 'K11', doc, version: g.sc.version }), 'E_CONFLICT', 'stale version');
  ok('cadflow_config_set', 'stale version -> E_CONFLICT (optimistic lock)');
  const after = (await call('cadflow_config_resolve', { companyId: COMPANY, codes: ['K11'] })).sc;
  must(after.configSetHash !== before.configSetHash, 'resolve: configSetHash did not change after the part setting');
  ok('cadflow_config_resolve', `configSetHash ${before.configSetHash} -> ${after.configSetHash}`);

  r = await call('cadflow_job_run', { companyId: COMPANY, job: { jobId: k('K11B'), length: 1000, sources: { section: src('K11.dxf') } } });
  must(r.sc.status === 'done' && r.sc.verdict === 'pass', `job_run K11B: ${r.sc.status}/${r.sc.verdict} (part setting not applied?)`);
  ok('cadflow_job_run', 'K11.dxf with the part setting -> done/pass (setting in effect)');

  expectErr(await call('cadflow_job_review', { companyId: COMPANY, jobId: k('DRIFT'), type: 'APPROVE' }), 'E_MODULE_DRIFT', 'drift');
  ok('cadflow_job_review', 'APPROVE after a setting changed -> E_MODULE_DRIFT');
  r = await call('cadflow_job_review', { companyId: COMPANY, jobId: k('DRIFT'), type: 'REJECT', allowDrift: true, note: 'mcp-fullflow: drift test' });
  expectOk(r, 'reject allowDrift'); must(r.sc.status === 'rejected', `reject: ${r.sc.status}`);
  ok('cadflow_job_review', 'REJECT allowDrift -> rejected');

  expectErr(await call('cadflow_config_delete', { companyId: COMPANY, kind: 'part', name: 'K11', version: '0' }), 'E_CONFLICT', 'delete stale');
  ok('cadflow_config_delete', 'stale version -> E_CONFLICT');
  r = await call('cadflow_config_delete', { companyId: COMPANY, kind: 'part', name: 'K11', version: v1 });
  expectOk(r, 'config_delete'); ok('cadflow_config_delete', 'part K11 deleted (back to company rules)');

  // 6. dsd recipe (W)
  const dsd = JSON.parse(fs.readFileSync(path.join(REPO, FIX, 'dsd', 'K9_2F2S.json'), 'utf8'));
  const profileMap = { Z9: 'K9', Z9T: 'K11' };
  r = await call('cadflow_recipe_from_dsd', { companyId: COMPANY, recipeId: 'DOOR-E2E', dsd, profileMap, version: '0', preview: true });
  expectOk(r, 'recipe preview');
  const inst = (r.sc.doc || r.sc.recipe || {}).instances || [];
  ok('cadflow_recipe_from_dsd', `preview: ${inst.length} instances (${inst.map((i) => i.id || i.code).join(',')})`);
  r = await call('cadflow_recipe_from_dsd', { companyId: COMPANY, recipeId: 'DOOR-E2E', dsd, profileMap, version: '0' });
  expectOk(r, 'recipe write'); const rv = r.sc.version;
  ok('cadflow_recipe_from_dsd', `written, version ${rv}`);
  r = await call('cadflow_config_list', { companyId: COMPANY, kind: 'recipe' });
  must(r.sc.names.includes('DOOR-E2E'), 'recipe listed'); ok('cadflow_config_list', `recipes [${r.sc.names.join(',')}]`);
  r = await call('cadflow_config_get', { companyId: COMPANY, kind: 'recipe', name: 'DOOR-E2E' });
  expectOk(r, 'recipe get'); ok('cadflow_config_get', `recipe DOOR-E2E read back, version ${r.sc.version}`);
  r = await call('cadflow_config_resolve', { companyId: COMPANY, recipeId: 'DOOR-E2E' });
  expectOk(r, 'resolve recipe'); ok('cadflow_config_resolve', `with recipe: configSetHash ${r.sc.configSetHash}`);

  // 7. assembly over several drawings (W) and the assembly library (R)
  const bom = [{ code: 'K1', qty: 2 }, { code: 'K9', qty: 2 }];
  r = await call('cadflow_job_run', { companyId: COMPANY, job: { jobId: k('ASM'), mode: 'huge_assembly_multi_dwg', assemblyCode: 'DOOR-E2E', length: 1000, material: 'AL6063-T5', bom, sources: { k1: src('K1.dxf'), k9: src('K9.dxf') } } });
  expectOk(r, 'assembly job'); must(r.sc.status === 'done' && r.sc.verdict === 'pass', `assembly job: ${r.sc.status}/${r.sc.verdict} ${JSON.stringify(r.sc.error || '')}`);
  ok('cadflow_job_run', `assembly DOOR-E2E (K1x2 + K9x2) -> pass, total ${r.sc.assembly.totals.kg} kg (${r.sc.assembly.totals.lines.map((l) => `${l.code} ${l.kg}`).join(' + ')})`);
  r = await call('cadflow_job_run', { companyId: COMPANY, job: { jobId: k('BOM'), mode: 'huge_assembly_multi_dwg', length: 1000, bom: [...bom, { code: 'K77' }], sources: { k1: src('K1.dxf'), k9: src('K9.dxf') } } });
  must(r.sc.status === 'failed' && /A_BOM_MISSING/.test(JSON.stringify(r.sc.error)), `BOM job: ${r.sc.status} ${JSON.stringify(r.sc.error)}`);
  ok('cadflow_job_run', 'BOM with missing K77 -> failed A_BOM_MISSING');
  r = await call('cadflow_assemblies_list', { companyId: COMPANY });
  must((r.sc.assemblies || []).includes('DOOR-E2E'), `assemblies_list: ${JSON.stringify(r.sc)}`);
  ok('cadflow_assemblies_list', r.sc.assemblies.join(','));
  r = await call('cadflow_assembly_get', { companyId: COMPANY, code: 'DOOR-E2E' });
  expectOk(r, 'assembly_get'); ok('cadflow_assembly_get', `DOOR-E2E latest ${r.sc.latest.verdict}, history ${r.sc.history.length}`);

  // 8. input / not-found errors
  expectErr(await call('cadflow_job_get', { companyId: COMPANY, jobId: 'does-not-exist' }), 'E_NOT_FOUND', 'unknown job');
  ok('cadflow_job_get', 'unknown job -> E_NOT_FOUND');
  expectErr(await call('cadflow_parts_list', { companyId: 'BAD id!' }), 'E_INPUT_SCHEMA', 'bad company');
  ok('cadflow_parts_list', 'bad company id -> E_INPUT_SCHEMA');
  expectErr(await call('cadflow_job_run', { companyId: COMPANY, job: { jobId: k('X'), length: 1000, sources: { s: src('missing.dwg') } } }), 'E_INPUT_SCHEMA', 'missing file');
  ok('cadflow_job_run', 'missing file path -> E_INPUT_SCHEMA');

  // 9. clean up the recipe; the global flow setting was never written
  r = await call('cadflow_config_delete', { companyId: COMPANY, kind: 'recipe', name: 'DOOR-E2E', version: rv });
  expectOk(r, 'recipe delete'); ok('cadflow_config_delete', 'recipe DOOR-E2E deleted');
  r = await call('cadflow_config_get', { kind: 'flow', name: 'default' });
  must(r.sc.version === globalFlowBefore, 'global flow changed!'); ok('cadflow_config_get', 'global flow unchanged');

  const missing = tools.filter((t) => !counts[t]);
  must(missing.length === 0, `tools never called: ${missing.join(',')}`);
  finish(0);
} catch (e) { die(e.stack || e.message); }
