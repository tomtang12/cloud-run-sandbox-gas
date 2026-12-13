// Geometry tier (pure): imported 2D section loops -> JSCAD geom2 -> extruded geom3 -> 2D read back from the solid.
//
// The 2D view along the extrusion axis is taken from the 3D solid's own faces (capSection), NOT copied from the
// input loops, so the verifier compares two results: what the DWG says vs what the JSCAD model actually is.
'use strict';
const { geometries, extrusions, measurements } = require('@jscad/modeling');

const { geom2, geom3 } = geometries;

function signedArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

// outer CCW, holes CW: material on the left of every side (JSCAD geom2 convention)
function orientLoops(loops) {
  return loops.map((l) => {
    const p = l.points.map((q) => [q[0], q[1]]);
    if (signedArea(p) < 0) p.reverse();
    return { role: l.role === 'outer' ? 'outer' : 'hole', points: l.role === 'outer' ? p : p.reverse() };
  });
}

// geom2 built exactly from the sides (no boolean op: keeps every vertex of the imported loops)
function regionOf(loops) {
  const sides = [];
  for (const l of loops) for (let i = 0; i < l.points.length; i++) sides.push([l.points[i], l.points[(i + 1) % l.points.length]]);
  return geom2.create(sides);
}

function round(x, d = 6) { const f = 10 ** d; const r = Math.round(x * f) / f; return Object.is(r, -0) ? 0 : r; }

// loops + length -> { solid, measurements, projection outlines }
function buildModel(section, length) {
  if (!section || !Array.isArray(section.loops) || !section.loops.some((l) => l.role === 'outer')) {
    throw Object.assign(new Error('斷面沒有外輪廓（outer loop）'), { code: 'E_EMPTY_GEOMETRY' });
  }
  if (!(length > 0)) throw Object.assign(new Error(`長度必須 > 0：${length}`), { code: 'E_INPUT_SCHEMA' });
  const loops = orientLoops(section.loops);
  const region = regionOf(loops);
  const solid = extrusions.extrudeLinear({ height: length }, region);
  const volume = measurements.measureVolume(solid);
  if (!(volume > 0)) throw Object.assign(new Error('擠出實體體積為 0'), { code: 'E_EMPTY_GEOMETRY' });
  const bb3 = measurements.measureBoundingBox(solid);

  const bottom = capSection(solid, 0);
  const top = capSection(solid, length);
  const outlines = bottom.outlines.map((o) => o.map((p) => [round(p[0]), round(p[1])]));
  const xs = outlines.flatMap((o) => o.map((p) => p[0])), ys = outlines.flatMap((o) => o.map((p) => p[1]));
  const bb2 = [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]];
  const holes = bottom.holes;
  return {
    solid,
    loops,
    model: {
      length,
      volume_mm3: round(volume, 3),
      bbox3: bb3.map((p) => p.map((v) => round(v))),
      sectionArea_mm2: round(measurements.measureArea(region)),
    },
    projection: {
      area_mm2: round(bottom.area),
      bbox: bb2.map((p) => [round(p[0]), round(p[1])]),
      width: round(bb2[1][0] - bb2[0][0]),
      height: round(bb2[1][1] - bb2[0][1]),
      outlines,
      cavities: holes,
      method: 'solid end caps (z=0 / z=L boundary edges)',
      capsAgree: Math.abs(top.area - bottom.area) <= 1e-9 * Math.max(1, bottom.area) && top.holes === bottom.holes && top.outlines.length === bottom.outlines.length,
    },
  };
}

// The 2D result is read back from the 3D solid itself: the polygons of the end cap at height z (all vertices at z)
// are the solid's real faces. Each is turned CCW (material on the left of every edge); the boundary = edges used by
// exactly one cap polygon. Chaining keeps the VOID on the right: at a vertex with several outgoing boundary edges
// (two cavities touching at a point, a cavity touching the outline) the most clockwise turn is taken, so every cavity
// is its own loop. Loops are then CCW = outer boundary, CW = cavity. (extrusions.project was tried first and rejected:
// on kbase 7cm門檻 it emits a 0.0099 mm zero-area spur that leaves the outline open.)
function capSection(solid, z, eps = 1e-6) {
  const polys = geom3.toPolygons(solid).filter((p) => p.vertices.every((v) => Math.abs(v[2] - z) <= eps));
  if (!polys.length) throw Object.assign(new Error(`實體在 z=${z} 沒有端面`), { code: 'E_EMPTY_GEOMETRY' });
  const key = (v) => `${v[0]},${v[1]}`;
  const count = new Map();
  const directed = [];
  let area = 0;
  for (const p of polys) {
    let v = p.vertices.map((q) => [q[0], q[1]]);
    const sa = signedArea(v);
    if (sa < 0) v = v.reverse();
    area += Math.abs(sa);
    for (let i = 0; i < v.length; i++) {
      const a = v[i], b = v[(i + 1) % v.length];
      const u = key(a) < key(b) ? `${key(a)}|${key(b)}` : `${key(b)}|${key(a)}`;
      count.set(u, (count.get(u) || 0) + 1);
      directed.push({ a, b, u });
    }
  }
  const boundary = directed.filter((e) => count.get(e.u) === 1);
  const from = new Map();
  for (const e of boundary) { const k = key(e.a); if (!from.has(k)) from.set(k, []); from.get(k).push(e); }
  const turn = (e, f) => { // signed angle from direction e to direction f, in (-PI, PI]; negative = clockwise
    const a1 = Math.atan2(e.b[1] - e.a[1], e.b[0] - e.a[0]), a2 = Math.atan2(f.b[1] - f.a[1], f.b[0] - f.a[0]);
    let d = a2 - a1;
    while (d <= -Math.PI) d += 2 * Math.PI;
    while (d > Math.PI) d -= 2 * Math.PI;
    return d;
  };
  const used = new Set();
  const outlines = [];
  for (const e0 of boundary) {
    if (used.has(e0)) continue;
    const loop = [];
    let e = e0, last = null;
    while (e && !used.has(e)) {
      used.add(e);
      loop.push(e.a);
      last = e;
      const next = (from.get(key(e.b)) || []).filter((x) => !used.has(x) || x === e0);
      e = next.length > 1 ? next.reduce((m, x) => (turn(last, x) < turn(last, m) ? x : m)) : next[0];
      if (e === e0) break;
    }
    if (key(last.b) !== key(loop[0]) || loop.length < 3) throw Object.assign(new Error('端面輪廓無法閉合'), { code: 'E_PROJECTION_OPEN' });
    outlines.push(loop);
  }
  const holes = outlines.filter((o) => signedArea(o) < 0).length;
  return { area, outlines, holes };
}

// shortest distance from a point to any edge of the projected outlines
function distanceToOutlines(pt, outlines) {
  let best = Infinity;
  for (const o of outlines) {
    for (let i = 0; i < o.length; i++) {
      const a = o[i], b = o[(i + 1) % o.length];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const L2 = dx * dx + dy * dy;
      const t = L2 ? Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / L2)) : 0;
      const x = a[0] + t * dx - pt[0], y = a[1] + t * dy - pt[1];
      best = Math.min(best, Math.hypot(x, y));
    }
  }
  return best;
}

// self-contained JSCAD v2 script that rebuilds the solid (open it in openjscad.xyz or @jscad/cli)
function jscadScript(label, loops, length) {
  return `// JSCAD v2 script generated by cad-flow from ${JSON.stringify(label)} (units: mm)
const { geometries, extrusions } = require('@jscad/modeling')
const loops = ${JSON.stringify(loops.map((l) => ({ role: l.role, points: l.points })))}
const main = () => {
  const sides = []
  for (const l of loops) for (let i = 0; i < l.points.length; i++) sides.push([l.points[i], l.points[(i + 1) % l.points.length]])
  return extrusions.extrudeLinear({ height: ${length} }, geometries.geom2.create(sides))
}
module.exports = { main }
`;
}

function projectionSvg(projection) {
  const [[x0, y0], [x1, y1]] = projection.bbox;
  const pad = Math.max(1, (x1 - x0 + y1 - y0) * 0.02);
  const d = projection.outlines.map((o) => 'M' + o.map((p) => `${p[0]} ${y1 + y0 - p[1]}`).join('L') + 'Z').join(' ');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x0 - pad} ${y0 - pad} ${x1 - x0 + 2 * pad} ${y1 - y0 + 2 * pad}">`
    + `<path d="${d}" fill="#cfd8dc" fill-rule="evenodd" stroke="#263238" stroke-width="${pad / 4}"/></svg>\n`;
}

module.exports = { buildModel, capSection, orientLoops, regionOf, signedArea, distanceToOutlines, jscadScript, projectionSvg };
