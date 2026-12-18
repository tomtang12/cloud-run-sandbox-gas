#!/usr/bin/env node
// gas/CadImport.js (the Google Workspace client), unmodified, run in node against a real cad-flow server process.
// Apps Script services are stubbed: UrlFetchApp sends real HTTP (through curl, because it is synchronous), DriveApp
// reads test/fixtures. CloudRunAuth_ (gas/Auth.js, needs Google) is a stub that returns a test ID token.
//   node cad_flow/tools/verify-gas.mjs        exit 0 = every public function works
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cadflow-gas-'));
const b64u = (s) => Buffer.from(s).toString('base64url');
const auth = `Bearer ${b64u('{"alg":"RS256"}')}.${b64u('{"email":"owner@corp.example","sub":"1"}')}.sig`;
const port = await new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const url = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], { stdio: 'ignore', env: { ...process.env, PORT: String(port), STORE_URL: 'memory:', AUTH_MODE: 'iam', PLATFORM_ADMINS: 'owner@corp.example' } });
let bad = 0; let n = 0;
const check = (what, ok, got) => { n++; if (!ok) bad++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what} -> ${got}`); };

const props = { CAD_FLOW_URL: `${url}/`, CAD_FLOW_COMPANY: 'acme' };
const ctx = vm.createContext({
  console: { log() {} },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null }) },
  CloudRunAuth_: { getAuthHeaders_: () => ({ Authorization: auth }) },
  Session: { getActiveUser: () => ({ getEmail: () => 'user@corp.example' }) },
  Utilities: { base64Encode: (b) => Buffer.from(b).toString('base64'), formatDate: () => crypto.randomBytes(7).toString('hex') },
  DriveApp: { getFileById: (f) => ({ getName: () => f.replace(/\.gz$/, ''), getBlob: () => ({ getBytes: () => { const b = fs.readFileSync(path.join(FIX, f)); return f.endsWith('.gz') ? zlib.gunzipSync(b) : b; } }) }) },
  UrlFetchApp: { fetch: (u, o) => {
    const args = ['-sS', '-X', o.method.toUpperCase(), '-H', `content-type: ${o.contentType}`, '-w', '\n%{http_code}'];
    for (const [k, v] of Object.entries(o.headers)) args.push('-H', `${k}: ${v}`);
    if (o.payload) { const f = path.join(tmp, 'body'); fs.writeFileSync(f, o.payload); args.push('--data-binary', `@${f}`); }
    const r = spawnSync('curl', [...args, u], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (r.status !== 0) throw new Error(r.stderr);
    const i = r.stdout.lastIndexOf('\n');
    return { getResponseCode: () => Number(r.stdout.slice(i + 1)), getContentText: () => r.stdout.slice(0, i) };
  } },
});
vm.runInContext(fs.readFileSync(path.join(ROOT, '..', 'gas', 'CadImport.js'), 'utf8'), ctx);

try {
  for (let i = 0; i < 150; i++) { try { if ((await fetch(`${url}/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
  let r = ctx.cadHealth(); check('cadHealth', r.ok === true, `ok ${r.ok}`);
  r = ctx.cadImportFromDrive('K1.dxf', 1000); check('cadImportFromDrive K1', r.http === 200 && r.verdict === 'pass' && Math.abs(r.kgPerM - 0.706954) < 1e-6, `${r.http} ${r.verdict} ${r.kgPerM} kg/m`);
  r = ctx.cadImportFromDrive('K11.dxf', 1000); const id = r.jobId; check('cadImportFromDrive K11', r.http === 202 && r.status === 'awaitingReview', `${r.http} ${r.status} ${JSON.stringify(r.findings)}`);
  r = ctx.cadJobStatus(id); check('cadJobStatus', r.state.status === 'awaitingReview', r.state.status);
  r = ctx.cadReview(id, 'APPROVE', 'ok'); check('cadReview APPROVE', r.status === 'done', `${r.status}, note "${r.review && r.review.note}"`);
  r = ctx.cadImportAssemblyFromDrive(['K1.dxf', 'K9.dxf'], 1000, { assemblyCode: 'DOOR-A', bom: [{ code: 'K1', qty: 2 }, { code: 'K9', qty: 2 }] }); check('cadImportAssemblyFromDrive, two drawings', r.http === 200 && r.mode === 'huge_assembly_multi_dwg' && r.verdict === 'pass', `${r.http} ${r.mode} ${r.verdict}`);
  r = ctx.cadImportAssemblyFromDrive('Kbase.dxf.gz', 1000); check('cadImportAssemblyFromDrive, one sheet of 62 parts', r.mode === 'assembly_single_dwg' && r.counts.parts === 62 && r.counts.pass === 52, `${r.http} ${r.status} ${JSON.stringify(r.counts)}`);
  r = ctx.cadConfigResolve('K1'); check('cadConfigResolve', /^[0-9a-f]{16}$/.test(r.configSetHash), r.configSetHash);
  delete props.CAD_FLOW_COMPANY; let msg = ''; try { ctx.cadJobStatus('x'); } catch (e) { msg = e.message; } check('missing company is a clear error', /CAD_FLOW_COMPANY/.test(msg), msg);
} finally { child.kill(); fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`gas: ${n} checks, ${bad} failed`);
process.exitCode = bad ? 1 : 0;
