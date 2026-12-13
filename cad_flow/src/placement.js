// Placement tier: recipe instances (from a dsd.assembly.v1 or written by hand) -> placed JSCAD solids.
//
//   instance = { id, code, axis: x|y|z, rotateDeg, mirror: null|x|y|z, position: [x,y,z], size?: [x,y,z], length? }
//
// Same convention as dsd: `position` is the MIN corner of the placed part's bounding box (dsd `at`), `axis` the
// extrusion direction, `mirror` a world-axis flip. Order: extrude the section along +Z -> rotate the section about
// its own axis (rotateDeg) -> turn +Z onto `axis` -> mirror -> move the box min corner to `position`.
//
// placeSolid() is the ONE implementation: verifyAssembly measures with it and assembly.jscad.js embeds its source,
// so the artifact cannot drift from what was checked.
'use strict';
const jscad = require('@jscad/modeling');

function placeSolid(m, p) {
  const { geometries, extrusions, transforms, measurements } = m;
  const sides = [];
  for (const l of p.loops) for (let i = 0; i < l.points.length; i++) sides.push([l.points[i], l.points[(i + 1) % l.points.length]]);
  let s = extrusions.extrudeLinear({ height: p.length }, geometries.geom2.create(sides));
  if (p.rotateDeg) s = transforms.rotateZ((p.rotateDeg * Math.PI) / 180, s);
  if (p.axis === 'x') s = transforms.rotateY(Math.PI / 2, s);
  else if (p.axis === 'y') s = transforms.rotateX(-Math.PI / 2, s);
  if (p.mirror === 'x') s = transforms.mirrorX(s);
  else if (p.mirror === 'y') s = transforms.mirrorY(s);
  else if (p.mirror === 'z') s = transforms.mirrorZ(s);
  const bb = measurements.measureBoundingBox(s);
  const at = p.position || [0, 0, 0];
  return transforms.translate([at[0] - bb[0][0], at[1] - bb[0][1], at[2] - bb[0][2]], s);
}

const r3 = (x) => Math.round(x * 1000) / 1000;

// what placeSolid needs for one instance (also what assembly.jscad.js embeds)
const paramsOf = (it, rec, defaultLength) => ({ loops: rec.loops, length: it.length || defaultLength, rotateDeg: it.rotateDeg || 0, axis: it.axis || 'z', mirror: it.mirror || null, position: it.position || [0, 0, 0] });

// instances + part records (by code: { loops }) -> placed solids with their boxes
function place(instances, recOf, defaultLength) {
  return instances.map((it) => {
    const rec = recOf(it.code);
    if (!rec) return { id: it.id, code: it.code, missing: true };
    const p = paramsOf(it, rec, defaultLength);
    const solid = placeSolid(jscad, p);
    const bb = jscad.measurements.measureBoundingBox(solid);
    return { id: it.id, code: it.code, params: p, solid, box: bb, size: [0, 1, 2].map((i) => r3(bb[1][i] - bb[0][i])), expected: it.size || null };
  });
}

// -> facts for the assembly rules + details for the report
function placementFacts(placed, { sizeTol_mm = 0.5, volumeTol_mm3 = 1 } = {}) {
  const missing = placed.filter((p) => p.missing).map((p) => ({ id: p.id, code: p.code }));
  const ok = placed.filter((p) => !p.missing);
  const sizeMismatch = ok.filter((p) => p.expected && p.expected.some((v, i) => Math.abs(v - p.size[i]) > sizeTol_mm))
    .map((p) => ({ id: p.id, code: p.code, expected: p.expected, placed: p.size }));
  const overlaps = [];
  for (let i = 0; i < ok.length; i++) {
    for (let j = i + 1; j < ok.length; j++) {
      const a = ok[i].box, b = ok[j].box;
      if ([0, 1, 2].some((k) => a[0][k] >= b[1][k] - 1e-6 || b[0][k] >= a[1][k] - 1e-6)) continue; // boxes apart or touching
      const v = jscad.measurements.measureVolume(jscad.booleans.intersect(ok[i].solid, ok[j].solid));
      if (v > volumeTol_mm3) overlaps.push({ a: ok[i].id, b: ok[j].id, volume_mm3: r3(v) });
    }
  }
  overlaps.sort((x, y) => y.volume_mm3 - x.volume_mm3);
  return {
    facts: { instancesMissing: missing.length, placementSizeMismatch: sizeMismatch.length, interferenceMax_mm3: overlaps.length ? overlaps[0].volume_mm3 : 0 },
    details: {
      missing, sizeMismatch, overlaps,
      instances: ok.map((p) => ({ id: p.id, code: p.code, axis: p.params.axis, rotateDeg: p.params.rotateDeg, mirror: p.params.mirror, position: p.params.position, length: p.params.length, size: p.size, expected: p.expected })),
    },
  };
}

// a runnable JSCAD v2 script of the whole assembly (openjscad.xyz or `node` with @jscad/modeling installed)
// parts = [{ id, code, ...paramsOf() }]
function assemblyScript(title, parts) {
  return `// ${String(title).replace(/\n/g, ' ')} — cad-flow assembly (generated). Each part: extrude +Z, rotate about its axis,
// turn +Z onto axis, mirror, move its bounding-box min corner to position (dsd "at").
const jscad = require('@jscad/modeling')
const parts = ${JSON.stringify(parts)}
${placeSolid.toString()}
const main = () => parts.map((p) => jscad.colors.colorize([0.75, 0.78, 0.82], placeSolid(jscad, p)))
module.exports = { main, parts, placeSolid }
`;
}

module.exports = { placeSolid, paramsOf, place, placementFacts, assemblyScript };
