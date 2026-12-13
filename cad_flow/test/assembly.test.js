// The three import modes end to end with real drawings: assembly facts (pure), the real Kbase catalogue sheet as ONE
// drawing of 62 parts (assembly_single_dwg), and many drawings as one product (huge_assembly_multi_dwg) with BOM,
// shared drawings, incremental re-runs and 2D interference.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createRuntime } = require('../src/runner');
const { createStore } = require('../src/store');
const { assemblyFacts, interferenceOf } = require('../src/assembly');
const { pkgDir } = require('../src/dwg');
const importer = require('../vendor/importer.compiled.js');
const { FIX, b64, text, fast, kbaseSheet, reference } = require('./helpers');

const co = (extra = {}) => createRuntime({ store: createStore('memory:'), ...fast, ...extra }).company('acme');
const src = (f) => ({ name: f, base64: b64(f) });
const REJECTED = ['sheet.R2C12', 'sheet.R2C4', 'sheet.R2C9', 'sheet.R3C10', 'sheet.R3C13', 'sheet.R5C3'];

test('assemblyFacts: BOM missing / unlisted, one code two geometries vs a shared part, unlabeled, kg totals', () => {
  const P = (id, code, area, kg = 1) => ({ id, code, area, size: { width: 10, height: 10 }, cavities: 0, kgPerM: kg });
  const parts = [P('a', 'K1', 100), P('b', 'K1', 100), P('c', 'K2', 50), P('d', 'K2', 60), P('e', null, 5), P('f', 'K3', 10, 0.5)];
  let f = assemblyFacts(parts, { mode: 'assembly_single_dwg', length: 2000, bom: [{ code: 'K1', qty: 2 }, { code: 'K9' }] });
  assert.deepEqual(f.facts, { bomMissing: 1, bomUnlisted: 3, codeConflicts: 1, unlabeledParts: 1, interferenceMax_mm2: 0, assemblyKgRelDiff: 0, instancesMissing: 0, placementSizeMismatch: 0, interferenceMax_mm3: 0 });
  assert.deepEqual(f.details.missing, ['K9']);
  assert.deepEqual(f.details.unlisted, ['c', 'd', 'f']);
  assert.deepEqual(f.details.shared, [{ code: 'K1', parts: ['a', 'b'] }]);
  assert.equal(f.details.conflicts[0].code, 'K2');
  assert.equal(f.details.totals.kg, null, 'a BOM line without a part has no weight');
  f = assemblyFacts(parts.slice(0, 1).concat(parts.slice(5)), { mode: 'part', length: 2000, bom: [{ code: 'K1', qty: 2 }, { code: 'K3', qty: 3, length: 1000 }], declaredKg: 5 });
  assert.equal(f.details.totals.kg, 2 * 1 * 2 + 3 * 0.5 * 1);
  assert.equal(f.facts.assemblyKgRelDiff, 0.1);
  assert.equal(assemblyFacts([P('e', null, 5)], { mode: 'part', length: 1 }).facts.unlabeledParts, 0, 'unlabeled only matters in assembly modes');
});

test('interferenceOf: overlap area in drawing coordinates; apart or edge-touching = 0', () => {
  const r = importer.importSection({ source: { name: 'K1.dxf', text: text('K1.dxf') } });
  const a = { id: 'a', loops: r.section.loops, origin: r.origin };
  const same = interferenceOf([a, { ...a, id: 'b' }]);
  assert.ok(Math.abs(same.max - r.area.exact_mm2) / r.area.exact_mm2 < 0.001, `${same.max}`);
  assert.equal(interferenceOf([a, { ...a, id: 'c', origin: [r.origin[0] + r.size.width, r.origin[1]] }]).max, 0);
  assert.equal(interferenceOf([a, { ...a, id: 'd', origin: [r.origin[0] + 500, r.origin[1]] }]).checked, 0, 'extents apart: no boolean op at all');
});

test('assembly_single_dwg, real Kbase catalogue sheet (62 parts in ONE drawing): every part reported, rejects fail the job', async () => {
  const c = co();
  const r = await c.runJob({ jobId: 'KBASE-1', mode: 'assembly_single_dwg', assemblyCode: 'KBASE', length: 1000, material: 'AL6063-T5', sources: { sheet: { name: 'Kbase.dxf', text: kbaseSheet() } } });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_UNKNOWN_DWG_PATTERN');
  assert.deepEqual(r.counts, { dwgs: 1, cachedDwgs: 0, parts: 62, pass: 52, review: 4, fail: 0, error: 6, excluded: 0 });
  assert.deepEqual(r.error.details.failures.map((f) => f.part).sort(), REJECTED);
  // the 4 the per-file kbase run also rejected, plus 2 unnamed fragments of the sheet
  assert.deepEqual(REJECTED.map((id) => r.parts[id].label).sort(), ['GS-h型間距軌道', 'H12', 'K1L', '落地平貼上三軌', null, null].sort());
  assert.deepEqual(Object.values(r.parts).filter((p) => p.verdict === 'review').map((p) => p.label).sort(), ['K11', 'K6N', '新K6', '新K6'].sort());
  // a part cut from the sheet = the same part imported from its own file
  const k1 = Object.values(r.parts).find((p) => p.label === 'K1');
  assert.equal(k1.area_mm2.drawing, 261.834737);
  assert.equal(r.dwgs.sheet.sheet.parts, 62);
});

test('assembly_single_dwg: exclude the rejects -> assembly review (A_CODE_CONFLICT 新K6, A_UNLABELED) -> APPROVE -> libraries; re-run is a cache hit', async () => {
  const c = co();
  const j = { jobId: 'KBASE-2', mode: 'assembly_single_dwg', assemblyCode: 'KBASE', length: 1000, material: 'AL6063-T5', sources: { sheet: { name: 'Kbase.dxf', text: kbaseSheet() } }, exclude: REJECTED };
  const p = await c.runJob(j);
  assert.equal(p.status, 'awaitingReview');
  assert.deepEqual(p.assembly.findings.map((f) => f.code), ['A_CODE_CONFLICT', 'A_UNLABELED']);
  assert.deepEqual(p.assembly.conflicts.map((x) => [x.code, x.parts.map((q) => q.id)]), [['新K6', ['sheet.R2C2', 'sheet.R3C4']]]);
  assert.deepEqual(p.assembly.shared, [{ code: '7002', parts: ['sheet.R1C17', 'sheet.R7C3'] }], 'same name, same geometry = one part drawn twice');
  assert.equal(p.assembly.unlabeled.length, 6);
  assert.ok(p.assembly.totals.kg > 30 && p.assembly.totals.kg < 45, `${p.assembly.totals.kg}`);
  const d = await c.resumeJob('KBASE-2', { type: 'APPROVE', by: 'catalogue-owner' });
  assert.equal(d.status, 'done');
  assert.equal(d.artifacts.files.length, 56 * 3 + 2, '3 files per counted part + assembly.json + summary.json');
  assert.equal((await c.listParts()).parts.length, 48, '56 parts - 6 unlabeled - 2 second drawings of a code');
  const asm = await c.getAssembly('KBASE');
  assert.equal(asm.latest.parts.length, 56);
  assert.equal(asm.latest.verdict, 'review');
  const t = Date.now();
  const again = await c.runJob({ ...j, jobId: 'KBASE-3' });
  assert.equal(again.counts.cachedDwgs, 1, 'same sheet: no conversion, no import, no JSCAD');
  assert.ok(Date.now() - t < 1500, `cached re-run took ${Date.now() - t} ms`);
});

test('assembly_single_dwg from the ORIGINAL Kbase.dwg through CadCraft: identical to the DXF', { skip: !pkgDir() && 'CadCraft engine not present (set CADCRAFT_PKG)' }, async () => {
  const r = await co().runJob({ jobId: 'KBASE-DWG', mode: 'assembly_single_dwg', length: 1000, material: 'AL6063-T5', sources: { sheet: src('Kbase.dwg') } });
  assert.equal(r.dwgs.sheet.from, 'dwg');
  assert.deepEqual(r.counts, { dwgs: 1, cachedDwgs: 0, parts: 62, pass: 52, review: 4, fail: 0, error: 6, excluded: 0 });
});

test('huge_assembly_multi_dwg: BOM over several drawings -> A_BOM_MISSING fails; unlisted part -> review; kg totals', async () => {
  const c = co();
  const sources = { k1: src('K1.dxf'), r1001: src('1001.dxf'), k9: src('K9.dxf') };
  const declared = { kgPerM: { K1: reference.K1.kg_per_m, 1001: reference['1001'].kg_per_m, K9: reference.K9.kg_per_m } };
  let r = await c.runJob({ jobId: 'H-1', mode: 'huge_assembly_multi_dwg', assemblyCode: 'DOOR-A', length: 2000, material: 'AL6063-T5', declared, sources, bom: [{ code: 'K1', qty: 2 }, { code: '1001' }, { code: 'K9', qty: 4 }, { code: 'K77' }] });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_VERIFY_FAILED');
  assert.match(r.error.message, /assembly\(A_BOM_MISSING\)/);
  assert.deepEqual(r.assembly.missing, ['K77']);

  r = await c.runJob({ jobId: 'H-2', mode: 'huge_assembly_multi_dwg', assemblyCode: 'DOOR-A', length: 2000, material: 'AL6063-T5', declared, sources: { ...sources, k11: src('K11.dxf') }, bom: [{ code: 'K1', qty: 2 }, { code: '1001' }, { code: 'K9', qty: 4, length: 1000 }] });
  assert.equal(r.status, 'awaitingReview');
  assert.deepEqual(r.assembly.findings.map((f) => f.code), ['A_BOM_UNLISTED']);
  assert.deepEqual(r.assembly.unlisted, ['k11']);
  const kg = 2 * r.parts.k1.kgPerM * 2 + r.parts.r1001.kgPerM * 2 + 4 * r.parts.k9.kgPerM * 1;
  assert.ok(Math.abs(r.assembly.totals.kg - kg) < 1e-5);
  assert.equal(r.counts.cachedDwgs, 3, 'the three drawings of H-1 come from the company cache');
  const d = await c.resumeJob('H-2', { type: 'APPROVE' });
  assert.equal((await c.getAssembly('DOOR-A')).latest.jobId, 'H-2');
  assert.equal(d.status, 'done');
});

test('huge_assembly_multi_dwg: incremental — one drawing changed, only that one is converted again', async () => {
  let conversions = 0;
  const convert = async () => { conversions++; return { text: text('K1.dxf'), format: 'dxf2000' }; };
  const c = co({ convert });
  const j = (third) => ({ jobId: 'INC', mode: 'huge_assembly_multi_dwg', length: 1500, material: 'AL6063-T5', maxParallel: 2, sources: { a: src('K1.dwg'), b: src('1001.dxf'), c: src(third) } });
  const r1 = await c.runJob(j('K9.dxf'));
  assert.equal(r1.status, 'done');
  assert.equal(conversions, 1);
  const r2 = await c.runJob(j('7cm門檻.dxf'));
  assert.equal(r2.status, 'done');
  assert.equal(conversions, 1, 'K1.dwg is not converted again');
  assert.deepEqual([r2.dwgs.a.cached, r2.dwgs.b.cached, r2.dwgs.c.cached], [true, true, false]);
});

test('huge_assembly_multi_dwg: the same drawing listed twice is read once; checkInterference finds two parts on top of each other', async () => {
  const c = co();
  const copy = { name: 'K1-copy.dxf', text: `999\ncopy of K1\n${text('K1.dxf')}` }; // other bytes, same geometry at the same place
  const r = await c.runJob({ jobId: 'IF', mode: 'huge_assembly_multi_dwg', length: 1000, checkInterference: true, sources: { a: src('K1.dxf'), a2: src('K1.dxf'), b: copy } });
  assert.equal(r.dwgs.a2.sameAs, 'a');
  assert.equal(r.status, 'failed');
  assert.match(r.error.message, /assembly\(A_INTERFERENCE\)/);
  assert.deepEqual(r.assembly.interference.map((x) => [x.a, x.b]), [['a', 'b']]);
  assert.ok(Math.abs(r.assembly.interference[0].area_mm2 - 261.83) < 0.5);
  assert.deepEqual(r.assembly.shared, [{ code: 'K1', parts: ['a', 'b'] }]);
});

test('kbase fixtures exist for the sheet tests', () => {
  assert.ok(fs.statSync(path.join(FIX, 'Kbase.dxf.gz')).size > 100000);
  assert.ok(fs.statSync(path.join(FIX, 'Kbase.dwg')).size > 200000);
});
