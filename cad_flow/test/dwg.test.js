// DWG -> DXF. The real CadCraft engine is not committed (73 MB); deploy.sh vendors it into the image. These tests use
// it when CADCRAFT_PKG (or vendor/cadcraft) is present and are skipped otherwise; the logic around the engine is
// covered with an injected converter in runner.test.js.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toDxf, isDwg, pkgDir } = require('../src/dwg');
const { createRuntime } = require('../src/runner');
const { createStore } = require('../src/store');
const { b64, text, job, reference } = require('./helpers');

test('isDwg by extension or AC10xx magic; DXF and inline text pass through', async () => {
  assert.equal(isDwg(Buffer.from('AC1032....'), 'x.bin'), true);
  assert.equal(isDwg(Buffer.from('  0\nSECTION'), 'x.dxf'), false);
  assert.equal(isDwg(Buffer.from('anything'), 'X.DWG'), true);
  const d = await toDxf({ name: 'K1.dxf', base64: b64('K1.dxf') }, () => { throw new Error('must not convert'); });
  assert.equal(d.from, 'dxf');
  assert.equal(d.text, text('K1.dxf'));
  assert.equal((await toDxf({ name: 'a.dxf', text: 'abc' })).from, 'dxf');
  await assert.rejects(() => toDxf({ name: 'a.dwg' }), { code: 'E_INPUT_SCHEMA' });
  await assert.rejects(() => toDxf({ name: 'a.dwg', base64: '' }), { code: 'E_INPUT_SCHEMA' });
  await assert.rejects(() => toDxf(null), { code: 'E_INPUT_SCHEMA' });
});

const engine = pkgDir();
test('real CadCraft: K1.dwg -> same section as K1.dxf, verification pass', { skip: !engine && 'CadCraft engine not present (set CADCRAFT_PKG)' }, async () => {
  const rt = createRuntime({ store: createStore('memory:') }).company('acme');
  const r = await rt.runJob(job('REAL-K1-DWG', { section: 'K1.dwg' }, { declared: { kgPerM: reference.K1.kg_per_m } }));
  assert.equal(r.status, 'done', JSON.stringify(r.error));
  assert.equal(r.dwgs.section.from, 'dwg');
  assert.equal(r.verdict, 'pass');
  assert.equal(r.parts.section.area_mm2.drawing, 261.834737);
});

test('real CadCraft: garbage bytes named .dwg -> E_DWG_CONVERT, not retryable', { skip: !engine && 'CadCraft engine not present (set CADCRAFT_PKG)' }, async () => {
  const r = await createRuntime({ store: createStore('memory:') }).company('acme').runJob({ jobId: 'REAL-GARBAGE', length: 100, sources: { s: { name: 'bad.dwg', base64: Buffer.from('AC1032 this is not a drawing').toString('base64') } } });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_DWG_CONVERT');
  assert.equal(r.error.retryable, false);
});
