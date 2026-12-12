'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const importer = require('../vendor/importer.compiled.js');
const { buildModel, orientLoops, signedArea, distanceToOutlines, jscadScript, projectionSvg } = require('../src/jscad');
const { text, reference } = require('./helpers');

const imp = (n) => importer.importSection({ source: { name: `${n}.dxf`, text: text(`${n}.dxf`), sha256: 'x' } });

test('orientLoops: outer CCW, holes CW regardless of input winding', () => {
  const sq = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
  const loops = orientLoops([{ role: 'outer', points: sq(0, 0, 10).reverse() }, { role: 'hole', points: sq(2, 2, 3) }]);
  assert.ok(signedArea(loops[0].points) > 0);
  assert.ok(signedArea(loops[1].points) < 0);
});

test('rectangular tube: exact area, volume, bbox, one cavity', () => {
  const sq = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
  const b = buildModel({ loops: [{ role: 'outer', points: sq(0, 0, 40) }, { role: 'hole', points: sq(2, 2, 36) }] }, 500);
  assert.equal(b.model.sectionArea_mm2, 40 * 40 - 36 * 36);
  assert.equal(b.model.volume_mm3, (40 * 40 - 36 * 36) * 500);
  assert.ok(Math.abs(b.projection.area_mm2 - 304) / 304 < 1e-4, String(b.projection.area_mm2)); // project() unions triangles: tiny epsilon
  assert.ok(Math.abs(b.projection.width - 40) < 1e-3 && Math.abs(b.projection.height - 40) < 1e-3); // project() insets ~1.3e-4 mm
  assert.equal(b.projection.cavities, 1);
  assert.deepEqual(b.model.bbox3, [[0, 0, 0], [40, 40, 500]]);
});

for (const n of ['K1', '1001', 'K9']) {
  test(`kbase ${n}: projection of the JSCAD solid matches the drawing and the independent reference`, () => {
    const r = imp(n);
    const b = buildModel(r.section, 1000);
    const ref = reference[n];
    assert.ok(Math.abs(b.projection.area_mm2 - r.area.exact_mm2) / r.area.exact_mm2 < 1e-3, `area ${b.projection.area_mm2} vs ${r.area.exact_mm2}`);
    assert.ok(Math.abs(b.projection.area_mm2 - ref.area_mm2) / ref.area_mm2 < 1e-3, 'reference area');
    assert.ok(Math.abs(b.projection.width - ref.width_mm) < 0.01 && Math.abs(b.projection.height - ref.height_mm) < 0.01, 'size');
    assert.equal(b.projection.cavities, ref.cavities);
    assert.ok(Math.abs(b.model.volume_mm3 - b.model.sectionArea_mm2 * 1000) < 1e-3 * b.model.volume_mm3);
  });
}

test('buildModel fails closed on empty input and bad length', () => {
  assert.throws(() => buildModel({ loops: [] }, 100), { code: 'E_EMPTY_GEOMETRY' });
  assert.throws(() => buildModel(imp('K1').section, 0), { code: 'E_INPUT_SCHEMA' });
});

test('distanceToOutlines: on edge = 0, off edge = perpendicular distance', () => {
  const o = [[[0, 0], [10, 0], [10, 10], [0, 10]]];
  assert.equal(distanceToOutlines([5, 0], o), 0);
  assert.equal(distanceToOutlines([5, -2], o), 2);
  assert.equal(distanceToOutlines([5, 5], o), 5);
});

test('jscadScript re-creates the same solid; projectionSvg is well-formed', () => {
  const r = imp('K1');
  const b = buildModel(r.section, 250);
  const src = jscadScript('K1', b.loops, 250);
  const mod = { exports: {} };
  new Function('require', 'module', src)(require, mod); // eslint-disable-line no-new-func
  const { measurements } = require('@jscad/modeling');
  const vol = measurements.measureVolume(mod.exports.main());
  assert.ok(Math.abs(vol - b.model.volume_mm3) < 1e-3, `${vol} vs ${b.model.volume_mm3}`);
  const svg = projectionSvg(b.projection);
  assert.match(svg, /^<svg [^>]*viewBox="[-\d. ]+"><path d="M[^"]+Z"/);
  assert.equal((svg.match(/M/g) || []).length, 3); // outer + 2 cavities
});

test('regression kbase 7cm門檻: 2D read back from the solid closes (extrusions.project left a 0.0099 mm spur here)', () => {
  const r = imp('7cm門檻');
  const b = buildModel(r.section, 1000);
  assert.equal(b.projection.capsAgree, true);
  assert.equal(b.projection.cavities, reference['7cm門檻'].cavities);
  assert.ok(Math.abs(b.projection.area_mm2 - r.area.exact_mm2) / r.area.exact_mm2 < 1e-3, `${b.projection.area_mm2} vs ${r.area.exact_mm2}`);
});

test('capSection: rejects a height with no face', () => {
  const { capSection } = require('../src/jscad');
  const b = buildModel({ loops: [{ role: 'outer', points: [[0, 0], [5, 0], [5, 5], [0, 5]] }] }, 10);
  assert.throws(() => capSection(b.solid, 3), { code: 'E_EMPTY_GEOMETRY' });
  assert.equal(capSection(b.solid, 10).area, 25);
});
