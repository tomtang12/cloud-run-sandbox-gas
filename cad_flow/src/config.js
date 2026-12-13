// Config tier: what a company can change WITHOUT a new image, kept in the store (GCS on Cloud Run), versioned, layered.
//
//   kind     name                 at global / company               what it is
//   rules    verify | assembly    full json-rules-engine document    acceptance thresholds -> verdict (json-rules-engine)
//   flow     default              { maxParallel, partParallel, requireApproval, checkInterference }   how the XState flow runs
//   recipe   <recipeId>           company only                       a product: flow + job defaults + BOM + placed
//                                                                    instances (axis / rotateDeg / mirror / position) + rule patches
//   part     <code>               company only                       one profile: default rotateDeg / mirror / axis + rule patch
//
// Precedence (low -> high):  image default -> global -> company -> recipe -> part.
//   rules:  global / company REPLACE the document below; recipe and part only PATCH it (params merge, decisions by code:
//           disabled | type | conditions). The part patch is applied last, per part code.
//   flow:   field by field; the job's own fields win over all of them.
//   placement of an instance: part defaults, then the recipe instance (the instance is the more specific thing).
//
// Every write is optimistic (version = GCS generation; '0' = create): stale -> E_CONFLICT 409, and is validated
// (schema + the patch applied to the live base) before anything is stored. Reads are cached for CONFIG_TTL_MS
// (default 10 s) so a change reaches every Cloud Run instance within one TTL, and a resume reads fresh.
'use strict';
const crypto = require('crypto');
const { parseRules, loadRules, loadAssemblyRules } = require('./verify');

const KINDS = { rules: ['global', 'company'], flow: ['global', 'company'], recipe: ['company'], part: ['company'] };
const TIERS = { verify: 'V', assembly: 'A' };
const NAME = /^[\p{L}\p{N}_.()（）-]{1,64}$/u;
const FLOW_DEFAULT = Object.freeze({ maxParallel: null, partParallel: 4, requireApproval: false, checkInterference: false });

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const invalid = (message, details) => Object.assign(new Error(message), { code: 'E_CONFIG_INVALID', status: 400, details: details || null });
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object'
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
function deepMerge(a, b) {
  if (!isObj(a) || !isObj(b)) return b === undefined ? a : b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = deepMerge(a[k], v);
  return out;
}

// ------------------------------------------------------------------------------------------------ validation
function checkFlow(f, path = 'flow') {
  if (f === undefined) return;
  if (!isObj(f)) throw invalid(`${path} 必須是物件`, { path });
  for (const k of Object.keys(f)) if (!(k in FLOW_DEFAULT)) throw invalid(`${path}.${k} 不是可設定的流程欄位（${Object.keys(FLOW_DEFAULT).join(', ')}）`, { path: `${path}.${k}` });
  if (f.maxParallel !== undefined && !(Number.isInteger(f.maxParallel) && f.maxParallel >= 1 && f.maxParallel <= 16)) throw invalid(`${path}.maxParallel 必須是 1..16`, { path });
  if (f.partParallel !== undefined && !(Number.isInteger(f.partParallel) && f.partParallel >= 1 && f.partParallel <= 16)) throw invalid(`${path}.partParallel 必須是 1..16`, { path });
  for (const k of ['requireApproval', 'checkInterference']) if (f[k] !== undefined && typeof f[k] !== 'boolean') throw invalid(`${path}.${k} 必須是 true | false`, { path });
}

function checkPatch(p, tier, path) {
  if (p === undefined) return;
  if (!isObj(p)) throw invalid(`${path} 必須是 { params?, decisions?: { CODE: { disabled? | type? | conditions? } } }`, { path });
  for (const k of Object.keys(p)) if (!['params', 'decisions'].includes(k)) throw invalid(`${path}.${k} 不支援`, { path });
  if (p.params !== undefined && !isObj(p.params)) throw invalid(`${path}.params 必須是物件`, { path });
  for (const [code, d] of Object.entries(p.decisions || {})) {
    if (!new RegExp(`^${TIERS[tier]}_[A-Z][A-Z0-9_]*$`).test(code)) throw invalid(`${path}.decisions.${code}: code 必須是 ${TIERS[tier]}_*`, { path });
    if (!isObj(d)) throw invalid(`${path}.decisions.${code} 必須是物件`, { path });
    for (const k of Object.keys(d)) if (!['disabled', 'type', 'conditions'].includes(k)) throw invalid(`${path}.decisions.${code}.${k} 不支援`, { path });
    if (d.type !== undefined && !['fail', 'review'].includes(d.type)) throw invalid(`${path}.decisions.${code}.type 必須是 fail | review`, { path });
    if (d.disabled !== undefined && typeof d.disabled !== 'boolean') throw invalid(`${path}.decisions.${code}.disabled 必須是布林`, { path });
    if (d.conditions !== undefined && !(isObj(d.conditions) && Array.isArray(d.conditions.all) && d.conditions.all.length)) throw invalid(`${path}.decisions.${code}.conditions 必須是 { all: [...] }`, { path });
  }
}

function checkRulesPatches(r, path, tiers) {
  if (r === undefined) return;
  if (!isObj(r)) throw invalid(`${path} 必須是 { ${tiers.join('?, ')}? }`, { path });
  for (const k of Object.keys(r)) if (!tiers.includes(k)) throw invalid(`${path}.${k} 不支援（${tiers.join(' | ')}）`, { path });
  for (const t of tiers) checkPatch(r[t], t, `${path}.${t}`);
}

const AXES = ['x', 'y', 'z'];
function checkPlacement(o, path, { instance }) {
  if (o.axis !== undefined && !AXES.includes(o.axis)) throw invalid(`${path}.axis 必須是 x | y | z（擠出方向）`, { path });
  if (o.mirror !== undefined && o.mirror !== null && !AXES.includes(o.mirror)) throw invalid(`${path}.mirror 必須是 null | x | y | z`, { path });
  if (o.rotateDeg !== undefined && !num(o.rotateDeg, -360, 360)) throw invalid(`${path}.rotateDeg 必須是 -360..360（繞擠出軸旋轉斷面）`, { path });
  if (!instance) return;
  if (o.position !== undefined && !(Array.isArray(o.position) && o.position.length === 3 && o.position.every((v) => num(v, -1e6, 1e6)))) throw invalid(`${path}.position 必須是 [x, y, z] mm（零件外框最小角，同 dsd 的 at）`, { path });
  if (o.size !== undefined && !(Array.isArray(o.size) && o.size.length === 3 && o.size.every((v) => num(v, 0, 1e6)))) throw invalid(`${path}.size 必須是 [x, y, z] mm`, { path });
  if (o.length !== undefined && !num(o.length, 0.001, 12000)) throw invalid(`${path}.length 必須是 0 < mm ≤ 12000`, { path });
}

function checkRecipe(doc) {
  if (!isObj(doc)) throw invalid('recipe 必須是物件');
  const allowed = ['schema', 'title', 'flow', 'length', 'material', 'bom', 'instances', 'rules', 'source'];
  for (const k of Object.keys(doc)) if (!allowed.includes(k)) throw invalid(`recipe.${k} 不支援（${allowed.join(', ')}）`, { path: k });
  if (doc.schema !== undefined && doc.schema !== 'cad-flow/recipe@1') throw invalid('recipe.schema 必須是 cad-flow/recipe@1');
  if (doc.title !== undefined && (typeof doc.title !== 'string' || doc.title.length > 200)) throw invalid('recipe.title 必須是 ≤ 200 字', { path: 'title' });
  checkFlow(doc.flow, 'flow');
  if (doc.length !== undefined && !num(doc.length, 0.001, 12000)) throw invalid('recipe.length 必須是 0 < mm ≤ 12000', { path: 'length' });
  if (doc.material !== undefined && typeof doc.material !== 'string') throw invalid('recipe.material 必須是字串', { path: 'material' });
  if (doc.bom !== undefined) {
    if (!Array.isArray(doc.bom) || doc.bom.length > 500) throw invalid('recipe.bom 必須是 ≤ 500 行', { path: 'bom' });
    for (const [i, l] of doc.bom.entries()) if (!isObj(l) || !NAME.test(l.code || '') || (l.qty !== undefined && !(Number.isInteger(l.qty) && l.qty >= 1))) throw invalid(`recipe.bom[${i}] 必須是 { code, qty? }`, { path: `bom.${i}` });
  }
  if (doc.instances !== undefined) {
    if (!Array.isArray(doc.instances) || doc.instances.length > 500) throw invalid('recipe.instances 必須是 ≤ 500 個', { path: 'instances' });
    const ids = new Set();
    for (const [i, it] of doc.instances.entries()) {
      const p = `instances[${i}]`;
      if (!isObj(it) || !/^[A-Za-z0-9_.-]{1,64}$/.test(it.id || '') || ids.has(it.id)) throw invalid(`${p}.id 必須唯一（英數 _ . -）`, { path: p });
      ids.add(it.id);
      if (!NAME.test(it.code || '')) throw invalid(`${p}.code（零件／型材代號）不合法`, { path: p });
      for (const k of Object.keys(it)) if (!['id', 'code', 'axis', 'mirror', 'rotateDeg', 'position', 'size', 'length'].includes(k)) throw invalid(`${p}.${k} 不支援`, { path: p });
      checkPlacement(it, p, { instance: true });
    }
  }
  checkRulesPatches(doc.rules, 'rules', ['verify', 'assembly']);
  if (doc.source !== undefined && !isObj(doc.source)) throw invalid('recipe.source 必須是物件', { path: 'source' });
}

function checkPart(doc) {
  if (!isObj(doc)) throw invalid('part 設定必須是物件');
  for (const k of Object.keys(doc)) if (!['schema', 'title', 'axis', 'mirror', 'rotateDeg', 'rules'].includes(k)) throw invalid(`part.${k} 不支援`, { path: k });
  if (doc.schema !== undefined && doc.schema !== 'cad-flow/part-config@1') throw invalid('part.schema 必須是 cad-flow/part-config@1');
  checkPlacement(doc, 'part', { instance: false });
  checkRulesPatches(doc.rules, 'rules', ['verify']);
}

// patch -> new rules object (validated again, hashed over the canonical document)
function applyPatch(rules, patch, tier, source) {
  if (!patch) return rules;
  const doc = JSON.parse(JSON.stringify(rules.doc));
  if (patch.params) doc.params = deepMerge(doc.params || {}, patch.params);
  for (const [code, p] of Object.entries(patch.decisions || {})) {
    const hits = doc.decisions.filter((d) => d.event && d.event.params && d.event.params.code === code);
    if (!hits.length) throw invalid(`${source}: 規則 ${code} 不存在於底層規則`, { code });
    if (p.conditions && hits.length !== 1) throw invalid(`${source}: ${code} 有 ${hits.length} 條規則，不能只用 code 改 conditions`, { code });
    if (p.disabled) { doc.decisions = doc.decisions.filter((d) => !hits.includes(d)); continue; }
    for (const d of hits) { if (p.type) d.event.type = p.type; if (p.conditions) d.conditions = p.conditions; }
  }
  return parseRules(Buffer.from(canonical(doc)), { prefix: TIERS[tier], source });
}

// ------------------------------------------------------------------------------------------------ store access
function createConfig({ store, ttlMs = Number(process.env.CONFIG_TTL_MS ?? 10000), now = Date.now, defaults = {} }) {
  const base = { verify: defaults.verify || loadRules(), assembly: defaults.assembly || loadAssemblyRules() };
  const cache = new Map();

  const keyOf = (scope, kind, name) => (scope === 'global' ? `config/global/${kind}/${name}.json` : `companies/${scope}/config/${kind}/${name}.json`);
  function checkAddress(scope, kind, name) {
    if (!KINDS[kind]) throw invalid(`kind 必須是 ${Object.keys(KINDS).join(' | ')}`, { path: 'kind' });
    if (!KINDS[kind].includes(scope === 'global' ? 'global' : 'company')) throw invalid(`${kind} 只能設在 ${KINDS[kind].join(' / ')} 層`, { path: 'kind' });
    if (kind === 'rules' && !TIERS[name]) throw invalid('rules 的 name 必須是 verify | assembly', { path: 'name' });
    if (kind === 'flow' && name !== 'default') throw invalid('flow 的 name 必須是 default', { path: 'name' });
    if (!NAME.test(name || '') || String(name).includes('..')) throw invalid(`name 不合法：${name}`, { path: 'name' });
  }

  // -> { doc, version, sha256 } | null; cached for ttlMs unless fresh
  async function read(scope, kind, name, { fresh = false } = {}) {
    const key = keyOf(scope, kind, name);
    const c = cache.get(key);
    if (!fresh && c && now() - c.at < ttlMs) return c.value;
    const r = await store.getV(key);
    const value = r ? { doc: JSON.parse(r.data.toString('utf8')), version: r.version, sha256: sha(r.data) } : null;
    cache.set(key, { at: now(), value });
    return value;
  }

  function validate(kind, name, doc) {
    if (kind === 'rules') parseRules(Buffer.from(JSON.stringify(doc)), { prefix: TIERS[name], source: `${name}.rules` });
    else if (kind === 'flow') checkFlow(doc, 'flow');
    else if (kind === 'recipe') checkRecipe(doc);
    else if (kind === 'part') checkPart(doc);
  }

  // effective base rules for a company (company replaces global replaces image default)
  async function baseRules(cid, tier, o) {
    const c = cid ? await read(cid, 'rules', tier, o) : null;
    if (c) return parseRules(Buffer.from(JSON.stringify(c.doc)), { prefix: TIERS[tier], source: `${cid}/${tier}.rules` });
    const g = await read('global', 'rules', tier, o);
    if (g) return parseRules(Buffer.from(JSON.stringify(g.doc)), { prefix: TIERS[tier], source: `global/${tier}.rules` });
    return base[tier];
  }

  // everything one job of one company runs with
  async function resolveJob(cid, job, o = {}) {
    const recipe = job.recipeId ? await read(cid, 'recipe', job.recipeId, o) : null;
    if (job.recipeId && !recipe) throw Object.assign(new Error(`${cid} 沒有配方 ${job.recipeId}`), { code: 'E_NOT_FOUND', status: 404 });
    const [gFlow, cFlow] = await Promise.all([read('global', 'flow', 'default', o), read(cid, 'flow', 'default', o)]);
    const flow = { ...FLOW_DEFAULT, ...(gFlow && gFlow.doc), ...(cFlow && cFlow.doc), ...(recipe && recipe.doc.flow) };
    const verifyBase = applyPatch(await baseRules(cid, 'verify', o), recipe && recipe.doc.rules && recipe.doc.rules.verify, 'verify', `recipe ${job.recipeId}`);
    const asmRules = applyPatch(await baseRules(cid, 'assembly', o), recipe && recipe.doc.rules && recipe.doc.rules.assembly, 'assembly', `recipe ${job.recipeId}`);
    const partMemo = new Map();
    const partConfig = (code) => {
      if (!code) return Promise.resolve(null);
      if (!partMemo.has(code)) partMemo.set(code, read(cid, 'part', code, o));
      return partMemo.get(code);
    };
    const rulesMemo = new Map();
    // per part code: recipe-patched base + the part's own patch (applied last)
    const partRules = (code) => {
      if (!code) return Promise.resolve(verifyBase);
      if (!rulesMemo.has(code)) rulesMemo.set(code, partConfig(code).then((pc) => applyPatch(verifyBase, pc && pc.doc.rules && pc.doc.rules.verify, 'verify', `part ${code}`)));
      return rulesMemo.get(code);
    };
    // recipe instances with part defaults filled in
    const instances = async () => {
      if (!recipe || !recipe.doc.instances) return null;
      return Promise.all(recipe.doc.instances.map(async (it) => {
        const pc = await partConfig(it.code);
        const d = (pc && pc.doc) || {};
        return { axis: d.axis || 'z', mirror: d.mirror ?? null, rotateDeg: d.rotateDeg || 0, ...it };
      }));
    };
    // job fields the recipe provides when the job leaves them out
    const r = recipe ? recipe.doc : {};
    const merged = {
      ...(r.length !== undefined && job.length === undefined ? { length: r.length } : {}),
      ...(r.material !== undefined && job.material === undefined ? { material: r.material } : {}),
      ...(r.bom !== undefined && job.bom === undefined ? { bom: r.bom } : {}),
      ...(flow.checkInterference && job.checkInterference === undefined ? { checkInterference: true } : {}),
      ...job,
    };
    return {
      job: merged, flow, recipe: recipe ? { id: job.recipeId, version: recipe.version, sha256: recipe.sha256 } : null,
      verifyBase, asmRules, partRules, partConfig, instances,
      versions: {
        verifyRules: verifyBase.sha256.slice(0, 16),
        assemblyRules: asmRules.sha256.slice(0, 16),
        flow: sha(canonical(flow)).slice(0, 16),
        recipe: recipe ? recipe.sha256.slice(0, 16) : null,
      },
    };
  }

  return {
    KINDS,
    read,
    async get(scope, kind, name) {
      checkAddress(scope, kind, name);
      const r = await read(scope, kind, name, { fresh: true });
      if (r) return { scope, kind, name, ...r };
      if (kind === 'rules' && scope !== 'global') return { scope, kind, name, doc: null, version: '0', inherited: (await baseRules(null, name, { fresh: true })).sha256 };
      return { scope, kind, name, doc: null, version: '0' };
    },
    async list(scope, kind) {
      if (!KINDS[kind]) throw invalid(`kind 必須是 ${Object.keys(KINDS).join(' | ')}`);
      const pre = scope === 'global' ? `config/global/${kind}/` : `companies/${scope}/config/${kind}/`;
      return (await store.list(pre)).map((k) => k.slice(pre.length).replace(/\.json$/, '')).sort();
    },
    // preview: validate + what the change does to the effective rules hash of that layer; nothing is written
    async set(scope, kind, name, doc, version, { preview = false } = {}) {
      checkAddress(scope, kind, name);
      validate(kind, name, doc);
      if (scope !== 'global') {
        if (kind === 'recipe' && doc.rules) {
          const cid = scope;
          applyPatch(await baseRules(cid, 'verify', { fresh: true }), doc.rules.verify, 'verify', `recipe ${name}`);
          applyPatch(await baseRules(cid, 'assembly', { fresh: true }), doc.rules.assembly, 'assembly', `recipe ${name}`);
        }
        if (kind === 'part' && doc.rules) applyPatch(await baseRules(scope, 'verify', { fresh: true }), doc.rules.verify, 'verify', `part ${name}`);
      }
      const bytes = Buffer.from(JSON.stringify(doc, null, 2));
      const cur = await read(scope, kind, name, { fresh: true });
      const live = cur ? cur.version : '0';
      if (version === undefined || version === null) throw invalid('version 必填（樂觀鎖：新建用 "0"，修改用 get 讀到的 version）', { path: 'version' });
      if (preview) return { scope, kind, name, preview: true, valid: true, liveVersion: live, versionMatches: String(version) === live, sha256: sha(bytes), changed: !cur || cur.sha256 !== sha(bytes) };
      const v = await store.putV(keyOf(scope, kind, name), bytes, String(version));
      cache.delete(keyOf(scope, kind, name));
      return { scope, kind, name, version: v, sha256: sha(bytes) };
    },
    async del(scope, kind, name, version) {
      checkAddress(scope, kind, name);
      if (version === undefined || version === null) throw invalid('version 必填（樂觀鎖）', { path: 'version' });
      await store.delV(keyOf(scope, kind, name), String(version));
      cache.delete(keyOf(scope, kind, name));
      return { scope, kind, name, deleted: true };
    },
    resolveJob,
    // what a job with this recipe / these part codes would run with (for editors and the MCP preview)
    async resolve(cid, { recipeId, codes = [] } = {}) {
      const r = await resolveJob(cid, { recipeId }, { fresh: true });
      const parts = {};
      for (const c of codes) { const pr = await r.partRules(c); const pc = await r.partConfig(c); parts[c] = { verifyRules: pr.sha256.slice(0, 16), partConfig: pc ? { version: pc.version, doc: pc.doc } : null, thresholds: pr.doc.decisions.map((d) => ({ code: d.event.params.code, type: d.event.type, conditions: d.conditions.all })) }; }
      const configSetHash = sha(canonical({ versions: r.versions, parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, v.verifyRules])) })).slice(0, 16);
      return { companyId: cid, recipe: r.recipe, flow: r.flow, versions: r.versions, instances: await r.instances(), parts, configSetHash };
    },
  };
}

module.exports = { createConfig, applyPatch, checkRecipe, checkPart, checkFlow, FLOW_DEFAULT, KINDS, canonical };
