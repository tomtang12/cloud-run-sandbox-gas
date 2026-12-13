// Config tier: versioned objects in the store (optimistic locking on every backend), validation before writing,
// precedence image default -> global -> company -> recipe -> part, TTL cache, and what it does to real jobs:
// a recipe supplies job defaults and flow, a part patch changes ONE code's thresholds, a change while paused is drift.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/store');
const { createConfig, applyPatch } = require('../src/config');
const { createRuntime } = require('../src/runner');
const { loadRules } = require('../src/verify');
const { job, FakeBucket, fast, reference } = require('./helpers');

const strictArea = { decisions: { V_AREA_MISMATCH: { conditions: { all: [{ fact: 'areaRelDiff', operator: 'greaterThan', value: 0 }] } } } };

for (const [name, mk] of [
  ['memory', () => createStore('memory:')],
  ['file', () => createStore(`file://${fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-')).replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}`)],
  ['gcs', () => createStore('gs://b/p', { bucket: new FakeBucket() })],
]) {
  test(`${name} store: getV / putV / delV — '0' creates, a stale version is E_CONFLICT 409, delete needs the live version`, async () => {
    const s = mk();
    assert.equal(await s.getV('cfg/a.json'), null);
    const v1 = await s.putV('cfg/a.json', '{"n":1}', '0');
    await assert.rejects(() => s.putV('cfg/a.json', '{"n":9}', '0'), { code: 'E_CONFLICT', status: 409 });
    const got = await s.getV('cfg/a.json');
    assert.equal(got.version, v1);
    assert.equal(got.data.toString(), '{"n":1}');
    const v2 = await s.putV('cfg/a.json', '{"n":2}', v1);
    assert.notEqual(v2, v1);
    await assert.rejects(() => s.putV('cfg/a.json', '{"n":3}', v1), { code: 'E_CONFLICT' }, 'second editor still holding v1 loses');
    await assert.rejects(() => s.delV('cfg/a.json', v1), { code: 'E_CONFLICT' });
    await s.delV('cfg/a.json', v2);
    assert.equal(await s.getV('cfg/a.json'), null);
  });
}

test('validation happens before anything is stored: unknown fields, bad placement, patch on a missing / ambiguous code', async () => {
  const store = createStore('memory:');
  const cfg = createConfig({ store, ttlMs: 0 });
  const bad = [
    ['acme', 'recipe', 'R', { flow: { maxParallel: 99 } }, /maxParallel/],
    ['acme', 'recipe', 'R', { colour: 'red' }, /不支援/],
    ['acme', 'recipe', 'R', { instances: [{ id: 'a', code: 'K9', axis: 'w' }] }, /axis/],
    ['acme', 'recipe', 'R', { instances: [{ id: 'a', code: 'K9' }, { id: 'a', code: 'K9' }] }, /唯一/],
    ['acme', 'recipe', 'R', { instances: [{ id: 'a', code: 'K9', position: [0, 0] }] }, /position/],
    ['acme', 'part', 'K9', { rotateDeg: 720 }, /rotateDeg/],
    ['acme', 'part', 'K9', { rules: { verify: { decisions: { V_NOPE: { disabled: true } } } } }, /V_NOPE 不存在/],
    ['acme', 'part', 'K9', { rules: { verify: { decisions: { V_CAVITY_MISMATCH: { conditions: { all: [{ fact: 'cavityDelta', operator: 'equal', value: 1 }] } } } } } }, /2 條規則/],
    ['acme', 'part', 'K9', { rules: { assembly: {} } }, /不支援/],
    ['acme', 'rules', 'verify', { decisions: [] }, /decisions 為空/],
    ['acme', 'rules', 'other', {}, /verify \| assembly/],
    ['acme', 'flow', 'default', { retries: 3 }, /不是可設定/],
    ['global', 'recipe', 'R', {}, /只能設在 company/],
  ];
  for (const [scope, kind, name, doc, re] of bad) await assert.rejects(() => cfg.set(scope, kind, name, doc, '0'), (e) => ['E_CONFIG_INVALID', 'E_RULES_INVALID'].includes(e.code) && e.status === 400 && re.test(e.message), `${kind}/${name}: ${re}`);
  await assert.rejects(() => cfg.set('acme', 'part', 'K9', {}, undefined), /version 必填/);
  assert.equal(store.map.size, 0, 'nothing written');
  const pv = await cfg.set('acme', 'part', 'K9', { rotateDeg: 90 }, '0', { preview: true });
  assert.deepEqual([pv.preview, pv.valid, pv.versionMatches, store.map.size], [true, true, true, 0]);
});

test('precedence: image default -> global -> company (replace) -> recipe -> part (patches), per part code', async () => {
  const store = createStore('memory:');
  const cfg = createConfig({ store, ttlMs: 0 });
  const def = loadRules();
  let r = await cfg.resolve('acme', { codes: ['K1'] });
  assert.equal(r.versions.verifyRules, def.sha256.slice(0, 16));
  const g = JSON.parse(JSON.stringify(def.doc));
  g.params.anchorTol_mm = 0.1;
  await cfg.set('global', 'rules', 'verify', g, '0');
  r = await cfg.resolve('acme', { codes: ['K1'] });
  assert.notEqual(r.versions.verifyRules, def.sha256.slice(0, 16), 'global layer applies to every company');
  const c = JSON.parse(JSON.stringify(def.doc));
  c.description = 'acme';
  await cfg.set('acme', 'rules', 'verify', c, '0');
  const acmeBase = (await cfg.resolve('acme', {})).versions.verifyRules;
  assert.notEqual(acmeBase, r.versions.verifyRules, 'company replaces global');
  assert.equal((await cfg.resolve('beta', {})).versions.verifyRules, r.versions.verifyRules, 'beta still on global');

  await cfg.set('acme', 'recipe', 'DOOR', { length: 2193, flow: { requireApproval: true }, rules: { verify: { decisions: { V_KGPM_DECLARED: { type: 'fail' } } } } }, '0');
  await cfg.set('acme', 'part', 'K9', { rotateDeg: -90, rules: { verify: strictArea } }, '0');
  r = await cfg.resolve('acme', { recipeId: 'DOOR', codes: ['K1', 'K9'] });
  assert.equal(r.flow.requireApproval, true);
  const t = (code, c2) => r.parts[code].thresholds.filter((x) => x.code === c2);
  assert.equal(t('K1', 'V_KGPM_DECLARED')[0].type, 'fail', 'recipe patch reaches every part');
  assert.equal(t('K1', 'V_AREA_MISMATCH')[0].conditions[0].value, 0.005);
  assert.equal(t('K9', 'V_AREA_MISMATCH')[0].conditions[0].value, 0, 'part patch only for K9');
  assert.equal(t('K9', 'V_KGPM_DECLARED')[0].type, 'fail', 'part patch applies on top of the recipe patch');
  assert.notEqual(r.parts.K1.verifyRules, r.parts.K9.verifyRules);
  assert.match(r.configSetHash, /^[0-9a-f]{16}$/);
});

test('applyPatch: params merge (densities), disable, retype; the result is a valid, hashed rules document', () => {
  const base = loadRules();
  const p = applyPatch(base, { params: { densities_g_cm3: { 'AL7075-T6': 2.81 } }, decisions: { V_DROPPED_ENTITIES: { disabled: true }, V_DIM_VALUE: { type: 'fail' } } }, 'verify', 't');
  assert.equal(p.doc.params.densities_g_cm3['AL7075-T6'], 2.81);
  assert.equal(p.doc.params.densities_g_cm3['AL6063-T5'], 2.7, 'merge, not replace');
  assert.ok(!p.doc.decisions.some((d) => d.event.params.code === 'V_DROPPED_ENTITIES'));
  assert.equal(p.doc.decisions.find((d) => d.event.params.code === 'V_DIM_VALUE').event.type, 'fail');
  assert.equal(base.doc.decisions.length, 12, 'base untouched');
  assert.notEqual(p.sha256, base.sha256);
});

test('TTL cache: an edit made by another instance is seen after the TTL; this instance\'s own edit at once; resume reads fresh', async () => {
  let t = 0;
  const store = createStore('memory:');
  const mine = createConfig({ store, ttlMs: 10000, now: () => t });
  const other = createConfig({ store, ttlMs: 10000, now: () => t });
  assert.equal((await mine.read('acme', 'flow', 'default')), null);
  await other.set('acme', 'flow', 'default', { maxParallel: 2 }, '0');
  assert.equal(await mine.read('acme', 'flow', 'default'), null, 'within the TTL: cached');
  assert.equal((await mine.read('acme', 'flow', 'default', { fresh: true })).doc.maxParallel, 2, 'fresh read (resume / drift check)');
  t = 10001;
  assert.equal((await mine.read('acme', 'flow', 'default')).doc.maxParallel, 2, 'after the TTL');
  const v = (await mine.get('acme', 'flow', 'default')).version;
  await mine.set('acme', 'flow', 'default', { maxParallel: 3 }, v);
  assert.equal((await mine.read('acme', 'flow', 'default')).doc.maxParallel, 3, 'own write invalidates its cache');
});

test('jobs: the recipe supplies length / material and requireApproval; a part patch changes ONE code\'s verdict', async () => {
  const rt = createRuntime({ store: createStore('memory:'), ...fast });
  const c = rt.company('acme');
  await rt.config.set('acme', 'recipe', 'DOOR', { length: 2193, material: 'AL6063-T5', flow: { requireApproval: true } }, '0');
  const sources = { k1: { name: 'K1.dxf', base64: job('x', { a: 'K1.dxf' }).sources.a.base64 }, k9: job('x', { a: 'K9.dxf' }).sources.a };
  const p = await c.runJob({ jobId: 'R-1', recipeId: 'DOOR', sources, declared: { kgPerM: { K1: reference.K1.kg_per_m, K9: reference.K9.kg_per_m } } });
  assert.equal(p.status, 'awaitingReview', 'requireApproval: a clean pass waits for a human');
  assert.equal(p.verdict, 'pass');
  assert.equal(p.parts.k1.volume_mm3 > 0, true);
  const done = await c.resumeJob('R-1', { type: 'APPROVE' });
  assert.equal(done.status, 'done');
  assert.equal(done.versions.recipe.length, 16);

  await rt.config.set('acme', 'part', 'K9', { rules: { verify: strictArea } }, '0');
  const f = await c.runJob({ jobId: 'R-2', recipeId: 'DOOR', sources });
  assert.equal(f.status, 'failed');
  assert.match(f.error.message, /k9\(V_AREA_MISMATCH\)/);
  assert.equal(f.parts.k1.verdict, 'pass', 'K1 keeps the recipe / company thresholds');
  await assert.rejects(() => c.runJob({ jobId: 'R-3', recipeId: 'NOPE', sources }), { code: 'E_NOT_FOUND' });
});

test('drift: a part setting changed while the job is paused -> E_MODULE_DRIFT naming the part; allowDrift approves', async () => {
  const rt = createRuntime({ store: createStore('memory:'), ...fast });
  const c = rt.company('acme');
  const p = await c.runJob(job('D-1', { section: 'K1.dxf' }, { declared: { kgPerM: 2 } }));
  assert.equal(p.status, 'awaitingReview');
  await rt.config.set('acme', 'part', 'K1', { rules: { verify: { decisions: { V_KGPM_DECLARED: { type: 'fail' } } } } }, '0');
  await assert.rejects(() => c.resumeJob('D-1', { type: 'APPROVE' }), (e) => e.code === 'E_MODULE_DRIFT' && /part:K1/.test(e.message));
  await rt.config.set('acme', 'part', 'K9', { rotateDeg: 90 }, '0');
  assert.equal((await c.resumeJob('D-1', { type: 'APPROVE', allowDrift: true })).status, 'done');
});
