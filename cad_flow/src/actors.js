// Bridge: work implementations -> XState actor logic. The machine is defined once; what runs is injected here
// (store, DWG converter, gs:// reader), so tests swap any of them without touching the flow.
'use strict';
const { fromPromise } = require('xstate');
const importer = require('../vendor/importer.compiled.js');
const { toDxf, cadcraftConvert } = require('./dwg');
const { buildModel, jscadScript, projectionSvg } = require('./jscad');
const { verifySection, worst, loadRules } = require('./verify');
const { keys } = require('./store');

const VERSIONS = Object.freeze({
  app: require('../package.json').version,
  importer: importer.contract.version,
});

function createActors({ store, convert = cadcraftConvert, readUri, rules = loadRules(), clock = () => new Date().toISOString() } = {}) {
  if (!store) throw new Error('createActors: store is required');
  return {
    versions: { ...VERSIONS, verifyRules: rules.sha256.slice(0, 16) },
    actors: {
      // gs:// (or other uri) fetch + DWG→DXF + compiled section importer; the output keeps what later stages need
      importSource: fromPromise(async ({ input }) => {
        let src = input.source;
        if (src && src.uri) {
          if (!readUri) throw Object.assign(new Error(`無法讀取 ${src.uri}：沒有設定 readUri`), { code: 'E_INPUT_SCHEMA' });
          const bytes = await readUri(src.uri);
          src = { name: src.name || src.uri.split('/').pop(), base64: bytes.toString('base64') };
        }
        const dxf = await toDxf(src, convert);
        const r = importer.importSection({ source: { name: dxf.name, text: dxf.text, sha256: dxf.sha256 } });
        return {
          label: r.label,
          source: { name: dxf.name, sha256: dxf.sha256, from: dxf.from },
          size: r.size,
          area: r.area,
          topology: r.topology,
          dimensions: r.dimensions,
          diagnostics: { dropped: r.diagnostics.dropped, entityCounts: r.diagnostics.entityCounts },
          section: r.section,
        };
      }),

      // JSCAD 3D + projection back to 2D (the solid itself is not kept in the snapshot: only numbers and outlines)
      buildModel: fromPromise(async ({ input }) => {
        const b = buildModel(input.section, input.length);
        return { model: b.model, projection: b.projection, loops: b.loops };
      }),

      verifyAll: fromPromise(async ({ input }) => {
        const sections = {};
        for (const k of Object.keys(input.imports).sort()) {
          const declared = input.job.declared || {};
          const declaredKgPerM = typeof declared.kgPerM === 'number' ? declared.kgPerM : declared.kgPerM && declared.kgPerM[k];
          sections[k] = await verifySection(input.imports[k], input.models[k], { material: input.job.material, declaredKgPerM }, rules);
        }
        return { verdict: worst(Object.values(sections).map((s) => s.verdict)), sections, rulesSha256: rules.sha256 };
      }),

      // the only side effect of the flow: write the artifacts of every section, then the summary
      persistArtifacts: fromPromise(async ({ input }) => {
        const id = input.job.jobId;
        const files = [];
        const put = async (name, data) => { await store.put(keys.artifact(id, name), data); files.push(name); };
        for (const k of Object.keys(input.models).sort()) {
          const m = input.models[k];
          await put(`${k}.jscad.js`, jscadScript(input.imports[k].label || k, m.loops, m.model.length));
          await put(`${k}.projection.svg`, projectionSvg(m.projection));
          await put(`${k}.verify.json`, JSON.stringify(input.verification.sections[k], null, 2));
        }
        const summary = {
          schema: 'cad-flow/summary@1', jobId: id, at: clock(), versions: { ...VERSIONS, verifyRules: rules.sha256.slice(0, 16) },
          verdict: input.verification.verdict, review: input.review, sources: input.job.sources,
          sections: Object.fromEntries(Object.keys(input.models).sort().map((k) => [k, { label: input.imports[k].label, verdict: input.verification.sections[k].verdict, model: input.models[k].model, projection: { ...input.models[k].projection, outlines: undefined } }])),
        };
        await put('summary.json', JSON.stringify(summary, null, 2));
        return { store: store.describe(), prefix: `jobs/${id}/artifacts/`, files };
      }),
    },
  };
}

module.exports = { createActors, VERSIONS };
