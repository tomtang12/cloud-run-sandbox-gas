// dsd bridge + 3D placement with the REAL dsd assembly K9_2F2S (dsd_assembly_get resolved:true): recipe from dsd,
// placement in the dsd convention (axis, mirror, `at` = box min corner), size check against dsd, 3D overlap, the
// generated assembly.jscad.js, and a full company job that imports the profiles and checks them against the product.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const jscad = require('@jscad/modeling');
const { recipeFromDsd } = require('../src/dsd');
const { place, placementFacts, paramsOf, assemblyScript } = require('../src/placement');
const { orientLoops } = require('../src/jscad');
const { createRuntime } = require('../src/runner');
const { createStore } = require('../src/store');
const importer = require('../vendor/importer.compiled.js');
const { tubeDxf, tubeArea, fast, b64 } = require('./helpers');
const DSD = require('./fixtures/dsd/K9_2F2S.json');

// part records as the cache holds them: oriented loops of an imported synthetic tube
const recOfTube = (code, w, h) => ({ loops: orientLoops(importer.importSection({ source: { name: `${code}.dxf`, text: tubeDxf(code, w, h) } }).section.loops) });
const recs = { Z9: recOfTube('Z9', 32, 45), Z9T: recOfTube('Z9T', 37, 45) };

test('recipeFromDsd (real K9_2F2S): one instance per profile part, plate skipped, BOM by count, dsd version recorded', () => {
  const { recipe, skipped } = recipeFromDsd(DSD);
  assert.equal(recipe.schema, 'cad-flow/recipe@1');
  assert.deepEqual(recipe.instances.map((i) => [i.id, i.code, i.axis, i.mirror || null, i.position, i.length]), [
    ['stile_L', 'Z9', 'z', null, [0, 0, 0], 2193], ['stile_R', 'Z9', 'z', 'x', [738, 0, 0], 2193],
    ['rail_top', 'Z9T', 'x', null, [30, 0, 2156], 710], ['rail_bot', 'Z9T', 'x', null, [30, 0, 0], 710],
  ]);
  assert.deepEqual(recipe.bom, [{ code: 'Z9', qty: 2 }, { code: 'Z9T', qty: 2 }]);
  assert.deepEqual(skipped, [{ id: 'glass', kind: 'plate', reason: 'plate' }]);
  assert.deepEqual([recipe.source.dsd.id, recipe.source.dsd.version], ['K9_2F2S', 2]);
  assert.equal(recipeFromDsd(DSD, { profileMap: { Z9: 'K9' } }).recipe.instances[0].code, 'K9');
  assert.throws(() => recipeFromDsd({ assembly: { schema: 'x' } }), { code: 'E_CONFIG_INVALID' });
  assert.throws(() => recipeFromDsd({ assembly: DSD.assembly }), /resolved/);
});

test('placement follows dsd: every placed box = dsd at + size (axis x turns the section, mirror x keeps the box)', () => {
  const { recipe } = recipeFromDsd(DSD);
  const placed = place(recipe.instances, (c) => recs[c], 1000);
  for (const p of placed) {
    const it = recipe.instances.find((i) => i.id === p.id);
    assert.deepEqual(p.size, it.size, p.id);
    assert.deepEqual(p.box[0].map((v) => Math.round(v * 1000) / 1000), it.position, `${p.id} min corner = dsd at`);
  }
  const f = placementFacts(placed);
  assert.equal(f.facts.placementSizeMismatch, 0);
  assert.equal(f.facts.instancesMissing, 0);
});

test('3D overlap: dsd puts the rails 2 mm into the stiles (offset -e) — with solid stand-in tubes that is 4 × 624 mm³', () => {
  const { recipe } = recipeFromDsd(DSD);
  const f = placementFacts(place(recipe.instances, (c) => recs[c], 1000));
  // overlap = 2 mm of the rail tube's section (37×45 − 33×41 = 312 mm²) at each end of each rail
  assert.equal(f.details.overlaps.length, 4);
  for (const o of f.details.overlaps) assert.ok(Math.abs(o.volume_mm3 - 2 * tubeArea(37, 45)) < 1, JSON.stringify(o));
  assert.equal(f.facts.interferenceMax_mm3, f.details.overlaps[0].volume_mm3);
  // rails shortened to sit between the stiles: no overlap
  const fit = recipe.instances.map((i) => (i.code === 'Z9T' ? { ...i, position: [32, 0, i.position[2]], length: 706, size: [706, 45, 37] } : i));
  assert.equal(placementFacts(place(fit, (c) => recs[c], 1000)).facts.interferenceMax_mm3, 0);
});

test('size check: a profile that does not fit the product model (Z9 → real K9 drawing) is reported per instance', () => {
  const { recipe } = recipeFromDsd(DSD, { profileMap: { Z9: 'K9' } });
  const k9 = { loops: orientLoops(importer.importSection({ source: { name: 'K9.dxf', text: Buffer.from(b64('K9.dxf'), 'base64').toString('utf8') } }).section.loops) };
  const f = placementFacts(place(recipe.instances, (c) => (c === 'K9' ? k9 : recs[c]), 1000));
  assert.deepEqual(f.details.sizeMismatch.map((m) => m.id), ['stile_L', 'stile_R']);
  assert.equal(f.facts.placementSizeMismatch, 2);
  assert.equal(placementFacts(place(recipe.instances, () => null, 1000)).facts.instancesMissing, 4);
});

test('assembly.jscad.js runs on @jscad/modeling and rebuilds exactly the boxes that were checked', () => {
  const { recipe } = recipeFromDsd(DSD);
  const placed = place(recipe.instances, (c) => recs[c], 1000);
  const src = assemblyScript('K9_2F2S', recipe.instances.map((it) => ({ id: it.id, code: it.code, ...paramsOf(it, recs[it.code], 1000) })));
  const m = { exports: {} };
  new Function('require', 'module', 'exports', src)(require, m, m.exports); // as a CommonJS module with @jscad/modeling
  const geoms = m.exports.main();
  assert.equal(geoms.length, 4);
  geoms.forEach((g, i) => assert.deepEqual(jscad.measurements.measureBoundingBox(g), placed[i].box));
});

test('company job with a recipe taken from dsd: profiles imported, placed, A_INTERFERENCE_3D; fitted recipe -> done + assembly.jscad.js', async () => {
  const rt = createRuntime({ store: createStore('memory:'), ...fast });
  const c = rt.company('acme');
  const { recipe } = recipeFromDsd(DSD);
  await rt.config.set('acme', 'recipe', 'K9_2F2S', recipe, '0');
  const sources = { z9: { name: 'Z9.dxf', text: tubeDxf('Z9', 32, 45) }, z9t: { name: 'Z9T.dxf', text: tubeDxf('Z9T', 37, 45) } };
  const r = await c.runJob({ jobId: 'DOOR-1', mode: 'huge_assembly_multi_dwg', recipeId: 'K9_2F2S', assemblyCode: 'K9_2F2S', length: 1000, material: 'AL6063-T5', sources });
  assert.equal(r.status, 'failed');
  assert.match(r.error.message, /assembly\(A_INTERFERENCE_3D\)/);
  assert.equal(r.assembly.placement.overlaps.length, 4);
  assert.equal(r.assembly.facts.placementSizeMismatch, 0, 'imported profiles have the size the product model expects');

  const fit = { ...recipe, instances: recipe.instances.map((i) => (i.code === 'Z9T' ? { ...i, position: [32, 0, i.position[2]], length: 706, size: [706, 45, 37] } : i)) };
  const v = (await rt.config.get('acme', 'recipe', 'K9_2F2S')).version;
  await rt.config.set('acme', 'recipe', 'K9_2F2S', fit, v);
  const ok = await c.runJob({ jobId: 'DOOR-2', mode: 'huge_assembly_multi_dwg', recipeId: 'K9_2F2S', assemblyCode: 'K9_2F2S', length: 1000, material: 'AL6063-T5', sources });
  assert.equal(ok.status, 'done', JSON.stringify(ok.error));
  assert.ok(ok.artifacts.files.includes('assembly.jscad.js'));
  assert.deepEqual(ok.assembly.totals.lines.map((l) => [l.instance, l.length]), [['stile_L', 2193], ['stile_R', 2193], ['rail_top', 706], ['rail_bot', 706]]);
  assert.equal(ok.counts.cachedDwgs, 2, 'the profiles were cached by the first run');
  assert.equal((await c.getAssembly('K9_2F2S')).latest.parts.length, 2);
});

test('part setting supplies the default rotation: a rail drawn lying down (45 × 37) is turned by its part config', async () => {
  const rt = createRuntime({ store: createStore('memory:'), ...fast });
  const { recipe } = recipeFromDsd(DSD);
  const fit = { ...recipe, instances: recipe.instances.map((i) => (i.code === 'Z9T' ? { ...i, position: [32, 0, i.position[2]], length: 706, size: [706, 45, 37] } : i)) };
  await rt.config.set('acme', 'recipe', 'K9', fit, '0');
  const sources = { z9: { name: 'Z9.dxf', text: tubeDxf('Z9', 32, 45) }, z9t: { name: 'Z9T.dxf', text: tubeDxf('Z9T', 45, 37) } };
  const job = { jobId: 'ROT-1', mode: 'huge_assembly_multi_dwg', recipeId: 'K9', length: 1000, sources };
  let r = await rt.company('acme').runJob(job);
  assert.equal(r.status, 'awaitingReview');
  assert.deepEqual(r.assembly.placement.sizeMismatch.map((m) => m.id), ['rail_top', 'rail_bot']);
  await rt.config.set('acme', 'part', 'Z9T', { rotateDeg: 90 }, '0');
  r = await rt.company('acme').runJob({ ...job, jobId: 'ROT-2' });
  assert.equal(r.status, 'done', JSON.stringify(r.assembly && r.assembly.findings));
  assert.equal(r.assembly.placement.instances.find((i) => i.id === 'rail_top').rotateDeg, 90);
});
