// Assembly tier (pure): facts over ALL the parts of one job taken together -> json-rules-engine
// (rules/assembly.rules.json, A_* codes) -> verdict. The section tier (verify.js) judges each part alone; this tier
// judges what only the set can show:
//
//   bomMissing          a BOM line no drawing delivered                         (bom given)
//   bomUnlisted         a part the BOM does not list                            (bom given)
//   codeConflicts       one code, two different geometries (reused catalogue name, revised drawing)
//   unlabeledParts      a part of an assembly drawing with no name             (assembly modes only)
//   interferenceMax_mm2 the largest overlap of two parts in drawing coordinates (checkInterference)
//   assemblyKgRelDiff   Σ qty · kg/m · length vs declared.assemblyKg            (declared)
'use strict';
const { booleans, measurements } = require('@jscad/modeling');
const { orientLoops, regionOf } = require('./jscad');
const { evaluate } = require('./verify');

const rel = (a, b) => (b === 0 ? (a === 0 ? 0 : Infinity) : Math.abs(a - b) / Math.abs(b));
const r6 = (x) => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : x);

// two parts are "the same part" when area, extents and cavity count agree
function sameGeometry(a, b, relTol) {
  return rel(a.area, b.area) <= relTol && Math.abs(a.size.width - b.size.width) <= 0.05
    && Math.abs(a.size.height - b.size.height) <= 0.05 && a.cavities === b.cavities;
}

// items: [{ id, loops (part-local, as imported), origin [x, y] }] -> overlap area of every pair whose extents meet
function interferenceOf(items, tol_mm2 = 0) {
  const geo = items.map((it) => {
    const loops = it.loops.map((l) => ({ role: l.role, points: l.points.map((p) => [p[0] + it.origin[0], p[1] + it.origin[1]]) }));
    const xs = loops.flatMap((l) => l.points.map((p) => p[0])), ys = loops.flatMap((l) => l.points.map((p) => p[1]));
    return { id: it.id, region: regionOf(orientLoops(loops)), box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
  });
  const pairs = [];
  let checked = 0;
  for (let i = 0; i < geo.length; i++) {
    for (let j = i + 1; j < geo.length; j++) {
      const a = geo[i].box, b = geo[j].box;
      if (a[0] >= b[2] || b[0] >= a[2] || a[1] >= b[3] || b[1] >= a[3]) continue; // extents apart (touching = no overlap)
      checked++;
      const area = measurements.measureArea(booleans.intersect(geo[i].region, geo[j].region));
      if (area > tol_mm2) pairs.push({ a: geo[i].id, b: geo[j].id, area_mm2: r6(area) });
    }
  }
  pairs.sort((x, y) => y.area_mm2 - x.area_mm2);
  return { max: pairs.length ? pairs[0].area_mm2 : 0, pairs, checked };
}

// parts: [{ id, code, area, size, cavities, kgPerM }] (the parts that count: no error, not excluded)
// placement = placementFacts() of the recipe instances (null without a recipe)
function assemblyFacts(parts, { mode = 'part', bom = null, declaredKg = null, length, params = {}, interference = null, placement = null } = {}) {
  const relTol = params.geometryRelTol ?? 0.001;
  const byCode = new Map();
  for (const p of parts) if (p.code) { if (!byCode.has(p.code)) byCode.set(p.code, []); byCode.get(p.code).push(p); }
  const conflicts = [], shared = [];
  for (const [code, ps] of byCode) {
    if (ps.length < 2) continue;
    if (ps.every((p) => sameGeometry(p, ps[0], relTol))) shared.push({ code, parts: ps.map((p) => p.id) });
    else conflicts.push({ code, parts: ps.map((p) => ({ id: p.id, area_mm2: p.area, size: p.size, cavities: p.cavities })) });
  }
  const unlabeled = mode === 'part' ? [] : parts.filter((p) => !p.code).map((p) => p.id);

  let missing = [], unlisted = [];
  const lines = [];
  if (bom) {
    const listed = new Set(bom.map((l) => l.code));
    missing = bom.filter((l) => !byCode.has(l.code)).map((l) => l.code);
    unlisted = parts.filter((p) => p.code && !listed.has(p.code)).map((p) => p.id);
  }
  // weight lines: recipe instances (each at its own length) > BOM (qty × length) > every distinct part once
  if (placement) {
    for (const it of placement.details.instances) {
      const p = (byCode.get(it.code) || [])[0];
      lines.push({ code: it.code, qty: 1, length: it.length, part: p ? p.id : null, instance: it.id, kgPerM: p ? p.kgPerM : null, kg: p && p.kgPerM != null ? r6(p.kgPerM * it.length / 1000) : null });
    }
  } else if (bom) {
    for (const l of bom) {
      const p = (byCode.get(l.code) || [])[0];
      const len = l.length || length;
      lines.push({ code: l.code, qty: l.qty || 1, length: len, part: p ? p.id : null, kgPerM: p ? p.kgPerM : null, kg: p && p.kgPerM != null ? r6((l.qty || 1) * p.kgPerM * len / 1000) : null });
    }
  } else {
    // no BOM: every distinct part once, at the job length
    const seen = new Set();
    for (const p of parts) {
      const k = p.code || p.id;
      if (seen.has(k)) continue;
      seen.add(k);
      lines.push({ code: p.code, qty: 1, length, part: p.id, kgPerM: p.kgPerM, kg: p.kgPerM != null ? r6(p.kgPerM * length / 1000) : null });
    }
  }
  const kg = lines.length && lines.every((l) => l.kg != null) ? r6(lines.reduce((s, l) => s + l.kg, 0)) : null;
  const facts = {
    bomMissing: missing.length,
    bomUnlisted: unlisted.length,
    codeConflicts: conflicts.length,
    unlabeledParts: unlabeled.length,
    interferenceMax_mm2: interference ? interference.max : 0,
    assemblyKgRelDiff: declaredKg > 0 && kg != null ? r6(rel(kg, declaredKg)) : 0,
    instancesMissing: placement ? placement.facts.instancesMissing : 0,
    placementSizeMismatch: placement ? placement.facts.placementSizeMismatch : 0,
    interferenceMax_mm3: placement ? placement.facts.interferenceMax_mm3 : 0,
  };
  return {
    facts,
    details: { missing, unlisted, conflicts, shared, unlabeled, interference: interference ? interference.pairs : null, placement: placement ? placement.details : null, totals: { kg, lines } },
  };
}

async function verifyAssembly(parts, opts, rules) {
  const f = assemblyFacts(parts, { ...opts, params: rules.doc.params || {} });
  const r = await evaluate(f.facts, rules);
  return { ...r, facts: f.facts, ...f.details, rulesSha256: rules.sha256 };
}

module.exports = { assemblyFacts, interferenceOf, verifyAssembly, sameGeometry };
