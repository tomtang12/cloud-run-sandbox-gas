// dsd bridge: a dsd.assembly.v1 (dsd_assembly_get with resolved:true) -> a cad-flow recipe.
//
// dsd owns the product (calcs, parts, attach / offset, world positions); cad-flow owns acceptance (rules) and the
// import flow. The bridge copies what cad-flow needs from one RESOLVED dsd version: every profile part becomes a
// placed instance (axis, mirror, at -> position, size -> expected size, length along the axis), plates / hardware /
// groups are listed as skipped, and the BOM is the instance count per profile. The dsd id + version go into
// recipe.source, so a recipe always says which dsd version it was taken from.
'use strict';

const AXIS_INDEX = { x: 0, y: 1, z: 2 };

// data = the `data` of dsd_assembly_get({ id, resolved: true }); profileMap maps dsd profile -> cad-flow part code
function recipeFromDsd(data, { profileMap = {}, title } = {}) {
  const asm = data && data.assembly;
  const res = data && data.resolved;
  if (!asm || asm.schema !== 'dsd.assembly.v1') throw Object.assign(new Error('不是 dsd.assembly.v1（請用 dsd_assembly_get 的 data）'), { code: 'E_CONFIG_INVALID', status: 400 });
  if (!res || !Array.isArray(res.parts)) throw Object.assign(new Error('缺少 resolved（dsd_assembly_get 要帶 resolved:true）'), { code: 'E_CONFIG_INVALID', status: 400 });
  if ((res.units || asm.units || 'mm') !== 'mm') throw Object.assign(new Error(`單位必須是 mm（收到 ${res.units}）`), { code: 'E_CONFIG_INVALID', status: 400 });
  const instances = [], skipped = [];
  for (const p of res.parts) {
    if (p.type === 'group') continue;
    if (!p.profile || p.kind === 'plate') { skipped.push({ id: p.id, kind: p.kind || p.type, reason: p.kind === 'plate' ? 'plate' : 'no profile' }); continue; }
    const axis = p.axis || 'z';
    instances.push({
      id: p.id,
      code: profileMap[p.profile] || p.profile,
      axis,
      ...(p.mirror ? { mirror: p.mirror } : {}),
      // dsd 'rot' (degrees about the extrusion axis) when it has one; otherwise the part setting's default applies
      ...(typeof p.rot === 'number' ? { rotateDeg: p.rot } : {}),
      position: p.at,
      size: p.size,
      length: p.size[AXIS_INDEX[axis]],
    });
  }
  const qty = new Map();
  for (const it of instances) qty.set(it.code, (qty.get(it.code) || 0) + 1);
  return {
    recipe: {
      schema: 'cad-flow/recipe@1',
      title: title || `${asm.series || ''} ${asm.catalogNo || asm.id}`.trim(),
      bom: [...qty].map(([code, n]) => ({ code, qty: n })),
      instances,
      source: { dsd: { id: data.id || asm.id, version: data.version ?? asm.version, status: data.status || null, bbox: res.bbox || null, profileMap } },
    },
    skipped,
  };
}

module.exports = { recipeFromDsd };
