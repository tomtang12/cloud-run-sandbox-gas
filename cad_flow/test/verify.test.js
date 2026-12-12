'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const importer = require('../vendor/importer.compiled.js');
const { buildModel } = require('../src/jscad');
const { loadRules, computeFacts, evaluate, verifySection, worst } = require('../src/verify');
const { text, reference } = require('./helpers');

const rules = loadRules();
const clean = { areaRelDiff: 0, bboxDiffMax_mm: 0, cavityDelta: 0, volumeRelDiff: 0, dimValueMismatch: 0, dimUnanchored: 0, dimCount: 2, dimDetachedInDrawing: 0, kgPerMRelDiff: 0, droppedEntities: 0, capsMismatch: 0 };

test('rules file is valid json-rules-engine / json-rule-editor data', () => {
  assert.equal(rules.doc.decisions.length, 12);
  assert.match(rules.sha256, /^[0-9a-f]{64}$/);
});

test('clean facts -> pass, no findings', async () => {
  assert.deepEqual(await evaluate(clean, rules), { verdict: 'pass', findings: [] });
});

const cases = [
  ['areaRelDiff', 0.0051, 'fail', 'V_AREA_MISMATCH'],
  ['areaRelDiff', 0.005, 'review', 'V_AREA_DRIFT'],
  ['areaRelDiff', 0.002, 'review', 'V_AREA_DRIFT'],
  ['areaRelDiff', 0.001, 'pass', null],
  ['bboxDiffMax_mm', 0.06, 'fail', 'V_BBOX_MISMATCH'],
  ['bboxDiffMax_mm', 0.05, 'pass', null],
  ['cavityDelta', -1, 'review', 'V_CAVITY_ZERO_WALL'],
  ['cavityDelta', 1, 'fail', 'V_CAVITY_MISMATCH'],
  ['volumeRelDiff', 0.002, 'fail', 'V_VOLUME_MISMATCH'],
  ['dimValueMismatch', 1, 'review', 'V_DIM_VALUE'],
  ['dimUnanchored', 2, 'review', 'V_DIM_UNANCHORED'],
  ['kgPerMRelDiff', 0.03, 'review', 'V_KGPM_DECLARED'],
  ['kgPerMRelDiff', 0.02, 'pass', null],
  ['droppedEntities', 1, 'review', 'V_DROPPED_ENTITIES'],
  ['capsMismatch', 1, 'fail', 'V_CAPS_MISMATCH'],
];
cases.push(['cavityDelta+area', null, 'fail', 'V_AREA_MISMATCH,V_CAVITY_MISMATCH']);
for (const [fact, value, verdict, code] of cases) {
  test(`rule boundary: ${fact}=${value} -> ${verdict}${code ? ` (${code})` : ''}`, async () => {
    const facts = value === null ? { ...clean, cavityDelta: -1, areaRelDiff: 0.01 } : { ...clean, [fact]: value };
    const r = await evaluate(facts, rules);
    assert.equal(r.verdict, verdict);
    assert.deepEqual(r.findings.map((f) => f.code), code ? code.split(',') : []);
  });
}

test('fail wins over review when both fire', async () => {
  const r = await evaluate({ ...clean, cavityDelta: 1, dimUnanchored: 1 }, rules);
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.findings.map((f) => `${f.severity}:${f.code}`), ['fail:V_CAVITY_MISMATCH', 'review:V_DIM_UNANCHORED']);
});

test('missing fact is an error, never a silent pass', async () => {
  const { dimCount, ...partial } = clean; // eslint-disable-line no-unused-vars
  const { areaRelDiff, ...noArea } = partial; // eslint-disable-line no-unused-vars
  await assert.rejects(() => evaluate(noArea, rules), /Undefined fact: areaRelDiff/);
});

test('invalid rules are rejected on load', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
  const f = path.join(dir, 'r.json');
  fs.writeFileSync(f, JSON.stringify({ attributes: [{ name: 'a' }], decisions: [{ conditions: { all: [{ fact: 'zzz', operator: 'equal', value: 1 }] }, event: { type: 'warn', params: { code: 'bad' } } }] }));
  assert.throws(() => loadRules(f), (e) => e.code === 'E_RULES_INVALID' && e.details.problems.length === 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('worst(): fail > review > pass', () => {
  assert.equal(worst(['pass', 'review']), 'review');
  assert.equal(worst(['review', 'fail', 'pass']), 'fail');
  assert.equal(worst(['pass']), 'pass');
});

for (const n of ['K1', '1001', 'K9']) {
  test(`kbase ${n}: real drawing verifies as pass, kg/m matches the reference`, async () => {
    const r = importer.importSection({ source: { name: `${n}.dxf`, text: text(`${n}.dxf`), sha256: 'x' } });
    const v = await verifySection(r, buildModel(r.section, 1000), { material: 'AL6063-T5', declaredKgPerM: reference[n].kg_per_m }, rules);
    assert.equal(v.verdict, 'pass', JSON.stringify(v.findings));
    assert.ok(v.dimChecks.length >= 2 && v.dimChecks.every((d) => d.valueOk && d.anchored));
    assert.ok(Math.abs(v.kgPerM - reference[n].kg_per_m) / reference[n].kg_per_m < 1e-3);
  });
}

test('a drawing dimension that lies about its value is caught (review)', () => {
  const r = importer.importSection({ source: { name: 'K1.dxf', text: text('K1.dxf'), sha256: 'x' } });
  const built = buildModel(r.section, 1000);
  const tampered = { ...r, dimensions: r.dimensions.map((d, i) => (i === 0 ? { ...d, value: d.value + 1 } : d)) };
  const f = computeFacts(tampered, built, { params: rules.doc.params });
  assert.equal(f.facts.dimValueMismatch, 1);
  const moved = { ...r, dimensions: r.dimensions.map((d, i) => (i === 0 ? { ...d, p1: [d.p1[0], d.p1[1] - 3], p2: [d.p2[0], d.p2[1] - 3] } : d)) };
  assert.equal(computeFacts(moved, built, { params: rules.doc.params }).facts.dimUnanchored, 1);
});

test('a model that lost a cavity is caught (fail)', async () => {
  const r = importer.importSection({ source: { name: 'K1.dxf', text: text('K1.dxf'), sha256: 'x' } });
  const solidOnly = buildModel({ loops: r.section.loops.filter((l) => l.role === 'outer') }, 1000);
  const v = await verifySection(r, solidOnly, { material: 'AL6063-T5' }, rules);
  assert.equal(v.verdict, 'fail');
  assert.deepEqual(v.findings.filter((x) => x.severity === 'fail').map((x) => x.code), ['V_AREA_MISMATCH', 'V_CAVITY_MISMATCH']);
});
