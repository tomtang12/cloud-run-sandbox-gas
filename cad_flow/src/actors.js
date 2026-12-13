// Bridge: work implementations -> XState actor logic. The machines are defined once (machine.js); what runs is
// injected here (company-scoped store, rules, DWG converter, gs:// reader), so tests swap any of them.
//
//   loadDwg          read (inline | gs://) -> cache lookup -> DWG→DXF -> importSection (part) | importSheet (sheet)
//   runPart          JSCAD model + 2D read back (or the cached one) -> section rules (V_*)
//   saveDwgIndex     cache index written LAST: a half-computed drawing is never a cache hit
//   verifyAssembly   assembly rules (A_*) over every part that counts
//   persistArtifacts artifacts + summary + the company's parts / assemblies library
'use strict';
const crypto = require('crypto');
const { fromPromise } = require('xstate');
const importer = require('../vendor/importer.compiled.js');
const { toDxf, cadcraftConvert } = require('./dwg');
const { buildModel, jscadScript, projectionSvg } = require('./jscad');
const { verifySection, loadRules, loadAssemblyRules } = require('./verify');
const { verifyAssembly, interferenceOf } = require('./assembly');
const { place, placementFacts, paramsOf, assemblyScript } = require('./placement');
const { keys, getJson } = require('./store');

const VERSIONS = Object.freeze({
  app: require('../package.json').version,
  importer: importer.contract.version,
});

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const CODE_BAD = /[^\p{L}\p{N}_.()（）-]+/gu;
// a drawing label -> a library code (path-safe: no '/', no '..', ≤ 64 chars); null when nothing usable is left
function codeOf(label) {
  if (label == null) return null;
  const c = String(label).trim().replace(CODE_BAD, '_').replace(/\.{2,}/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 64);
  return c || null;
}

const errOf = (e) => ({ code: (e && e.code) || 'E_INTERNAL', message: (e && e.message) || String(e), retryable: !!(e && e.retryable) });
const trimImport = (r) => ({
  label: r.label, origin: r.origin, size: r.size, area: r.area, topology: r.topology, dimensions: r.dimensions,
  diagnostics: { dropped: r.diagnostics.dropped, entityCounts: r.diagnostics.entityCounts }, section: r.section,
});

// bounded parallel map (store copies at persist time)
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

// a fixed config (no store layers): image defaults, or the rules a test passes in
function staticConfig(rules = loadRules(), asmRules = loadAssemblyRules()) {
  return {
    flow: {}, recipe: null, verifyBase: rules, asmRules, partRules: async () => rules, partConfig: async () => null, instances: async () => null,
    versions: { verifyRules: rules.sha256.slice(0, 16), assemblyRules: asmRules.sha256.slice(0, 16), flow: null, recipe: null },
  };
}

// config = config.resolveJob() of this job (company / recipe / part layers), or staticConfig()
function createActors({ store, convert = cadcraftConvert, readUri, config = staticConfig(), clock = () => new Date().toISOString() } = {}) {
  if (!store) throw new Error('createActors: store is required');
  const versions = { ...VERSIONS, ...config.versions };
  const asmRules = config.asmRules;
  const recsByCode = async (parts) => {
    const m = new Map();
    for (const p of parts) if (p.code && !m.has(p.code)) m.set(p.code, await getJson(store, keys.cachePart(p.dk, p.id)));
    return m;
  };

  async function bytesOf(src) {
    if (src.uri) {
      if (!readUri) throw Object.assign(new Error(`無法讀取 ${src.uri}：沒有設定 readUri`), { code: 'E_INPUT_SCHEMA' });
      const b = await readUri(src.uri);
      return { name: src.name || src.uri.split('/').pop(), bytes: b };
    }
    if (typeof src.text === 'string') return { name: src.name, bytes: Buffer.from(src.text), text: src.text };
    if (typeof src.base64 !== 'string') throw Object.assign(new Error(`source ${src.name} 缺少 base64 | text | uri`), { code: 'E_INPUT_SCHEMA' });
    return { name: src.name, bytes: Buffer.from(src.base64, 'base64') };
  }

  return {
    versions,
    actors: {
      // -> { dk, cached, index, imports? }. The cache key is the drawing's bytes + how it is read + the model length
      // + the code that reads it: same company, same file, same importer = no second conversion, no second model.
      loadDwg: fromPromise(async ({ input }) => {
        const src = await bytesOf(input.source);
        const srcSha = sha256(src.bytes);
        const dk = sha256(JSON.stringify({ srcSha, kind: input.kind, length: input.length, importer: VERSIONS.importer, app: VERSIONS.app })).slice(0, 32);
        const hit = await getJson(store, keys.cacheIndex(dk));
        if (hit) return { dk, cached: true, index: hit };
        const dxf = await toDxf(src.text !== undefined ? { name: src.name, text: src.text } : { name: src.name, base64: src.bytes.toString('base64') }, convert);
        const source = { name: dxf.name, sha256: srcSha, from: dxf.from };
        const imports = {};
        let parts, sheet = null;
        if (input.kind === 'sheet') {
          const r = importer.importSheet({ source: { name: dxf.name, text: dxf.text, sha256: srcSha } });
          sheet = { summary: r.summary, orphans: r.orphans };
          parts = r.parts.map((p) => {
            const id = `${input.key}.${p.id}`;
            if (p.ok) imports[id] = trimImport(p.result);
            return { id, label: p.label, code: codeOf(p.label), box: p.box, ok: p.ok, error: p.ok ? null : { code: p.error.code, message: p.error.message, reason: p.error.reason || null, retryable: false } };
          });
        } else {
          const id = input.key;
          try {
            const r = importer.importSection({ source: { name: dxf.name, text: dxf.text, sha256: srcSha } });
            imports[id] = trimImport(r);
            parts = [{ id, label: r.label, code: codeOf(input.source.partCode || r.label), ok: true, error: null }];
          } catch (e) {
            if (!e.code || e.code === 'E_INTERNAL') throw e;
            parts = [{ id, label: null, code: codeOf(input.source.partCode), ok: false, error: { code: e.code, message: e.message, reason: (e.details && e.details.reason) || null, retryable: false } }];
          }
        }
        return { dk, cached: false, imports, index: { schema: 'cad-flow/dwg-index@1', dk, kind: input.kind, length: input.length, source, sheet, parts, versions: VERSIONS, at: clock() } };
      }),

      // one part -> model (fresh, then cached) or the cached model -> section rules. Never throws: a part's failure is
      // data for the aggregate ("18 pass, 2 review, 1 fail"), not the end of the job.
      runPart: fromPromise(async ({ input }) => {
        const base = { id: input.id, dwg: input.dwg, label: input.label, code: input.code };
        try {
          let rec;
          if (input.imp) {
            const b = buildModel(input.imp.section, input.length);
            rec = { imp: input.imp, model: b.model, projection: b.projection, loops: b.loops };
            await store.put(keys.cachePart(input.dk, input.id), JSON.stringify(rec));
          } else {
            rec = await getJson(store, keys.cachePart(input.dk, input.id));
            if (!rec) throw Object.assign(new Error(`快取缺少零件 ${input.id}（cache/dwg/${input.dk}）`), { code: 'E_CACHE_CORRUPT', retryable: true });
          }
          // the part's own thresholds: company / recipe rules + this code's part patch
          const rules = await config.partRules(input.code);
          const v = await verifySection(rec.imp, rec, { material: input.material, declaredKgPerM: input.declaredKgPerM }, rules);
          return {
            ...base, verdict: v.verdict, findings: v.findings, facts: v.facts, dimChecks: v.dimChecks, kgPerM: v.kgPerM, rulesSha: rules.sha256.slice(0, 16),
            area_mm2: { drawing: rec.imp.area.exact_mm2, model: rec.projection.area_mm2 },
            size: { drawing: rec.imp.size, model: { width: rec.projection.width, height: rec.projection.height } },
            cavities: rec.imp.topology.cavities, volume_mm3: rec.model.volume_mm3, origin: rec.imp.origin,
          };
        } catch (e) {
          return { ...base, verdict: null, error: errOf(e) };
        }
      }),

      saveDwgIndex: fromPromise(async ({ input }) => {
        await store.put(keys.cacheIndex(input.index.dk), JSON.stringify(input.index, null, 2));
        return true;
      }),

      // parts that count (no error, not excluded) -> A_* rules; interference reads the cached loops in drawing coords
      verifyAssembly: fromPromise(async ({ input }) => {
        const job = input.job;
        const parts = input.parts.map((p) => ({ id: p.id, code: p.code, area: p.area_mm2.drawing, size: p.size.drawing, cavities: p.cavities, kgPerM: p.kgPerM }));
        let interference = null;
        if (job.checkInterference && parts.length > 1) {
          const items = await Promise.all(input.parts.map(async (p) => {
            const rec = await getJson(store, keys.cachePart(p.dk, p.id));
            return { id: p.id, loops: rec.imp.section.loops, origin: rec.imp.origin };
          }));
          interference = interferenceOf(items, 0);
        }
        // recipe instances: place every instance in 3D (dsd convention) -> size check + 3D overlap
        let placement = null;
        const instances = await config.instances();
        if (instances) {
          const recs = await recsByCode(input.parts);
          const placed = place(instances, (code) => recs.get(code), job.length);
          placement = placementFacts(placed, asmRules.doc.params || {});
        }
        return verifyAssembly(parts, { mode: job.mode, bom: job.bom || null, declaredKg: job.declared && job.declared.assemblyKg, length: job.length, interference, placement }, asmRules);
      }),

      // the only job-level side effect: artifacts of every part that counts (built from the cache), the assembly
      // report, the summary; then the company library (parts by code; the assembly by assemblyCode)
      persistArtifacts: fromPromise(async ({ input }) => {
        const { job, companyId } = input;
        const id = job.jobId;
        const at = clock();
        const files = [];
        const put = async (name, data) => { await store.put(keys.artifact(id, name), data); files.push(name); };
        const parts = input.parts;
        await pool(parts, 8, async (p) => {
          const rec = await getJson(store, keys.cachePart(p.dk, p.id));
          if (!rec) throw Object.assign(new Error(`快取缺少零件 ${p.id}`), { code: 'E_CACHE_CORRUPT', retryable: false });
          await put(`${p.id}.jscad.js`, jscadScript(p.label || p.code || p.id, rec.loops, rec.model.length));
          await put(`${p.id}.projection.svg`, projectionSvg(rec.projection));
          await put(`${p.id}.verify.json`, JSON.stringify({ verdict: p.verdict, findings: p.findings, facts: p.facts, dimChecks: p.dimChecks, kgPerM: p.kgPerM }, null, 2));
        });
        if (job.mode !== 'part' || job.recipeId) await put('assembly.json', JSON.stringify(input.assembly, null, 2));
        const instances = await config.instances();
        if (instances) {
          const recs = await recsByCode(parts);
          const params = instances.filter((it) => recs.get(it.code)).map((it) => ({ id: it.id, code: it.code, ...paramsOf(it, recs.get(it.code), job.length) }));
          await put('assembly.jscad.js', assemblyScript(`${companyId} ${job.recipeId}`, params));
        }
        const summary = {
          schema: 'cad-flow/summary@2', companyId, jobId: id, mode: job.mode, recipe: config.recipe, at, versions,
          verdict: input.verdict, review: input.review, sources: job.sources, counts: input.counts,
          parts: Object.fromEntries(parts.map((p) => [p.id, { label: p.label, code: p.code, dwg: p.dwg, verdict: p.verdict, area_mm2: p.area_mm2, size: p.size, kgPerM: p.kgPerM, volume_mm3: p.volume_mm3 }])),
          assembly: job.mode === 'part' ? null : { code: job.assemblyCode || null, verdict: input.assembly.verdict, totals: input.assembly.totals },
        };
        await put('summary.json', JSON.stringify(summary, null, 2));
        files.sort();

        // library: latest + a short history per code. Written after the artifacts it points at.
        const library = { parts: [], assembly: null };
        const byCode = new Map();
        for (const p of parts) if (p.code && !byCode.has(p.code)) byCode.set(p.code, p);
        for (const [code, p] of byCode) {
          const prev = (await getJson(store, keys.part(code))) || { code, history: [] };
          const latest = { jobId: id, partId: p.id, at, verdict: p.verdict, label: p.label, area_mm2: p.area_mm2.drawing, size: p.size.drawing, cavities: p.cavities, kgPerM: p.kgPerM, length: job.length, source: job.sources[p.dwg] || null, artifacts: [`${p.id}.jscad.js`, `${p.id}.projection.svg`] };
          await store.put(keys.part(code), JSON.stringify({ schema: 'cad-flow/part@1', code, latest, history: [latest, ...prev.history.filter((h) => h.jobId !== id)].slice(0, 20) }, null, 2));
          library.parts.push(code);
        }
        if (job.assemblyCode) {
          const prev = (await getJson(store, keys.assembly(job.assemblyCode))) || { history: [] };
          const latest = { jobId: id, at, mode: job.mode, verdict: input.verdict, parts: parts.map((p) => ({ id: p.id, code: p.code })), totals: input.assembly.totals, bom: job.bom || null, sources: job.sources };
          await store.put(keys.assembly(job.assemblyCode), JSON.stringify({ schema: 'cad-flow/assembly@1', code: job.assemblyCode, latest, history: [latest, ...prev.history.filter((h) => h.jobId !== id)].slice(0, 20) }, null, 2));
          library.assembly = job.assemblyCode;
        }
        return { store: store.describe(), prefix: `jobs/${id}/artifacts/`, files, library };
      }),
    },
  };
}

module.exports = { createActors, staticConfig, VERSIONS, codeOf };
