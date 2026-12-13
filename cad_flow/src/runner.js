// Runner: one job of one company -> one XState actor. Owns every interaction between the actor and the store:
//
//   company      runtime.company(id) works on companies/<id>/… only (scoped store): jobs, cache, library, rules
//   config       config.resolveJob(): image default -> global -> company -> recipe -> part (rules, flow, placement)
//   checkpoint   state.json rewritten on every root state change (what Prefect / GAS poll)
//   pause        awaitingReview -> snapshot.json (getPersistedSnapshot) + actor stopped; the request returns 202
//   resume       claim (putIfAbsent: exactly one instance wins) -> createActor({ snapshot }) -> APPROVE / REJECT
//   final        result.json; the snapshot is removed once the job can no longer be resumed
//   idempotency  same company + same job bytes + same module / rules versions + result done -> cached result
'use strict';
const crypto = require('crypto');
const { createActor } = require('xstate');
const { provideAll, summaryOf } = require('./machine');
const { createActors } = require('./actors');
const { createConfig } = require('./config');
const { getJson, keys, scoped } = require('./store');

const JOB_ID = /^[\p{L}\p{N}_.()（）-]{1,64}$/u;
const CODE = /^[\p{L}\p{N}_.()（）-]{1,64}$/u;
const COMPANY_ID = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const MODES = { part: [1, 20], assembly_single_dwg: [1, 1], huge_assembly_multi_dwg: [1, 200] };
const ROLES = ['admin', 'reviewer', 'member'];

function usage(message, details) { return Object.assign(new Error(message), { code: 'E_INPUT_SCHEMA', status: 400, details: details || null }); }
const notFound = (m) => Object.assign(new Error(m), { code: 'E_NOT_FOUND', status: 404 });
const okCode = (c) => typeof c === 'string' && CODE.test(c) && !c.includes('..');

function validateCompanyId(id) {
  if (typeof id !== 'string' || !COMPANY_ID.test(id)) throw usage(`companyId 不合法：${id}（小寫英數、_、-，2..40 字）`, { path: 'companyId' });
  return id;
}

// -> the normalized job (mode defaulted). Every rejection is E_INPUT_SCHEMA / HTTP 400 with the offending path.
function validateJob(job) {
  if (!job || typeof job !== 'object') throw usage('job 必須是物件');
  if (typeof job.jobId !== 'string' || !JOB_ID.test(job.jobId) || job.jobId.includes('..')) throw usage(`jobId 不合法：${job.jobId}`, { path: 'jobId' });
  const mode = job.mode === undefined ? 'part' : job.mode;
  if (!MODES[mode]) throw usage(`mode 必須是 ${Object.keys(MODES).join(' | ')}`, { path: 'mode' });
  if (!job.sources || typeof job.sources !== 'object' || Array.isArray(job.sources)) throw usage('sources 必須是 { key: { name, base64 | text | uri } }', { path: 'sources' });
  const ks = Object.keys(job.sources);
  const [lo, hi] = MODES[mode];
  if (ks.length < lo || ks.length > hi) throw usage(`${mode}: sources 數量必須是 ${lo}..${hi}`, { path: 'sources' });
  for (const k of ks) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(k)) throw usage(`source key 不合法：${k}`, { path: `sources.${k}` });
    const s = job.sources[k];
    if (!s || typeof s !== 'object' || !(s.uri || (s.name && (typeof s.base64 === 'string' || typeof s.text === 'string')))) throw usage(`sources.${k} 必須是 { name, base64 | text } 或 { uri }`, { path: `sources.${k}` });
    if (s.kind !== undefined && (mode !== 'huge_assembly_multi_dwg' || !['part', 'sheet'].includes(s.kind))) throw usage(`sources.${k}.kind 只用於 huge_assembly_multi_dwg，值為 part | sheet`, { path: `sources.${k}.kind` });
    if (s.partCode !== undefined && (!okCode(s.partCode) || mode === 'assembly_single_dwg' || s.kind === 'sheet')) throw usage(`sources.${k}.partCode 不合法（單一零件的圖才可指定）`, { path: `sources.${k}.partCode` });
  }
  if (!(typeof job.length === 'number' && job.length > 0 && job.length <= 12000)) throw usage('length 必須是 0 < mm ≤ 12000', { path: 'length' });
  if (job.material !== undefined && typeof job.material !== 'string') throw usage('material 必須是字串', { path: 'material' });
  if (job.assemblyCode !== undefined && (mode === 'part' || !okCode(job.assemblyCode))) throw usage('assemblyCode 不合法（只用於組件模式）', { path: 'assemblyCode' });
  if (job.bom !== undefined) {
    if (!Array.isArray(job.bom) || !job.bom.length || job.bom.length > 500) throw usage('bom 必須是 1..500 行 [{ code, qty?, length? }]', { path: 'bom' });
    const seen = new Set();
    job.bom.forEach((l, i) => {
      if (!l || !okCode(l.code) || seen.has(l.code)) throw usage(`bom[${i}].code 不合法或重複`, { path: `bom.${i}.code` });
      seen.add(l.code);
      if (l.qty !== undefined && !(Number.isInteger(l.qty) && l.qty >= 1 && l.qty <= 10000)) throw usage(`bom[${i}].qty 必須是 1..10000 的整數`, { path: `bom.${i}.qty` });
      if (l.length !== undefined && !(typeof l.length === 'number' && l.length > 0 && l.length <= 12000)) throw usage(`bom[${i}].length 必須是 0 < mm ≤ 12000`, { path: `bom.${i}.length` });
    });
  }
  if (job.exclude !== undefined && !(Array.isArray(job.exclude) && job.exclude.length <= 500 && job.exclude.every((x) => typeof x === 'string' && x.length <= 96))) throw usage('exclude 必須是零件 id / code / 圖檔 key 的陣列', { path: 'exclude' });
  if (job.declared !== undefined) {
    const d = job.declared;
    if (!d || typeof d !== 'object') throw usage('declared 必須是物件', { path: 'declared' });
    if (d.kgPerM !== undefined && typeof d.kgPerM !== 'number' && (!d.kgPerM || typeof d.kgPerM !== 'object' || Object.values(d.kgPerM).some((v) => typeof v !== 'number'))) throw usage('declared.kgPerM 必須是數字或 { 零件 id | code: 數字 }', { path: 'declared.kgPerM' });
    if (d.assemblyKg !== undefined && !(typeof d.assemblyKg === 'number' && d.assemblyKg > 0)) throw usage('declared.assemblyKg 必須是 > 0 的數字', { path: 'declared.assemblyKg' });
  }
  if (job.checkInterference !== undefined && typeof job.checkInterference !== 'boolean') throw usage('checkInterference 必須是 true | false', { path: 'checkInterference' });
  if (job.maxParallel !== undefined && !(Number.isInteger(job.maxParallel) && job.maxParallel >= 1 && job.maxParallel <= 16)) throw usage('maxParallel 必須是 1..16', { path: 'maxParallel' });
  if (job.recipeId !== undefined && !okCode(job.recipeId)) throw usage(`recipeId 不合法：${job.recipeId}`, { path: 'recipeId' });
  return { ...job, mode };
}

function validateProfile(p) {
  if (!p || typeof p !== 'object') throw usage('company 設定必須是物件');
  if (p.name !== undefined && (typeof p.name !== 'string' || p.name.length > 100)) throw usage('name 必須是 ≤ 100 字的字串', { path: 'name' });
  const m = p.members || {};
  if (typeof m !== 'object' || Array.isArray(m)) throw usage('members 必須是 { email | sub:<id>: admin | reviewer | member }', { path: 'members' });
  for (const [who, role] of Object.entries(m)) {
    if (!/^(sub:[0-9]{5,30}|[^@\s]{1,64}@[^@\s]{1,190})$/.test(who)) throw usage(`成員格式不合法：${who}`, { path: `members.${who}` });
    if (!ROLES.includes(role)) throw usage(`角色必須是 ${ROLES.join(' | ')}：${who}`, { path: `members.${who}` });
  }
  return { name: p.name || null, members: Object.fromEntries(Object.entries(m).map(([k, v]) => [k.toLowerCase(), v])) };
}

const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object'
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function createRuntime(opts) {
  const root = opts.store;
  const now = opts.clock || (() => new Date().toISOString());
  const config = opts.config || createConfig({ store: root, ttlMs: opts.configTtlMs, defaults: { verify: opts.rules, assembly: opts.asmRules } });
  const versions = createActors({ store: root }).versions;

  function company(companyId) {
    validateCompanyId(companyId);
    const store = scoped(root, `companies/${companyId}`);

    // everything this job runs with: the company's config layers resolved for this job (recipe, part patches)
    async function compile(job, o) {
      const resolved = await config.resolveJob(companyId, job, o);
      const built = createActors({ store, convert: opts.convert, readUri: opts.readUri, config: resolved, clock: now });
      return { resolved, built, machine: provideAll(built.actors, opts.delays ? { delays: opts.delays } : {}) };
    }

    // drive one actor until it is final or paused. Store writes are chained so they land in order and are awaited.
    function drive(actor, jobId, built, meta) {
      let chain = Promise.resolve();
      let lastState = meta.lastState || null;
      let seq = meta.seq || 0;
      const history = meta.history || [];
      const write = (fn) => { chain = chain.then(fn); return chain; };
      return new Promise((resolve) => {
        let settled = false;
        const finish = (r) => { if (!settled) { settled = true; sub.unsubscribe(); resolve(chain.then(() => r)); } };
        const sub = actor.subscribe({
          next: (snap) => {
            const v = JSON.stringify(snap.value);
            if (v !== lastState) {
              lastState = v;
              history.push({ state: snap.value, at: now() });
              const doc = { companyId, jobId, state: snap.value, seq: ++seq, status: snap.status === 'done' ? snap.output.status : snap.hasTag('paused') ? 'awaitingReview' : 'running', history: history.slice() };
              write(() => store.put(keys.state(jobId), JSON.stringify(doc, null, 2)));
            }
            if (snap.status === 'done') finish({ kind: 'final', output: snap.output });
            else if (snap.hasTag('paused') && !meta.resuming) {
              const persisted = { pauseId: crypto.randomUUID(), companyId, jobId, versions: built.versions, inputSha256: meta.inputSha256, seq, history: history.slice(), snapshot: actor.getPersistedSnapshot() };
              write(() => store.put(keys.snapshot(jobId), JSON.stringify(persisted)));
              actor.stop();
              finish({ kind: 'paused', output: { status: 'awaitingReview', ...summaryOf(snap.context) } });
            }
          },
          error: (e) => finish({ kind: 'final', output: { status: 'failed', companyId, jobId, error: { code: 'E_INTERNAL', message: String((e && e.message) || e), retryable: false } } }),
        });
        actor.start();
        if (meta.resuming) {
          meta.resuming = false;
          actor.send(meta.event);
        }
      }).then(async (r) => {
        await chain;
        return r;
      });
    }

    async function writeResult(jobId, output, extra) {
      const doc = { ...output, ...extra, finishedAt: now() };
      await store.put(keys.result(jobId), JSON.stringify(doc, null, 2));
      return doc;
    }

    async function runJob(input) {
      validateJob({ length: 1, ...input }); // shape first; the recipe may supply length / material / bom
      const { resolved, built, machine } = await compile(input);
      const job = validateJob(resolved.job);
      const jobId = job.jobId;
      const inputSha256 = sha256(canonical({ companyId, job, versions: built.versions }));
      const prev = await getJson(store, keys.result(jobId));
      if (prev && prev.status === 'done' && prev.inputSha256 === inputSha256) return { ...prev, cached: true };
      const pending = await getJson(store, keys.snapshot(jobId));
      if (pending) {
        if (pending.inputSha256 === inputSha256) return { status: 'awaitingReview', companyId, jobId, pending: true, pauseId: pending.pauseId };
        throw Object.assign(new Error(`${jobId} 正在等待審核，請先 APPROVE / REJECT`), { code: 'E_CONFLICT', status: 409 });
      }
      const actor = createActor(machine, { input: { job, companyId, retry: opts.retry, partParallel: opts.partParallel, flow: resolved.flow }, inspect: opts.inspect });
      const r = await drive(actor, jobId, built, { inputSha256 });
      if (r.kind === 'paused') return r.output;
      return writeResult(jobId, r.output, { inputSha256, versions: built.versions });
    }

    async function resumeJob(jobId, event) {
      if (!JOB_ID.test(jobId || '')) throw usage(`jobId 不合法：${jobId}`);
      if (!event || !['APPROVE', 'REJECT'].includes(event.type)) throw usage('event.type 必須是 APPROVE | REJECT');
      const persisted = await getJson(store, keys.snapshot(jobId));
      if (!persisted) throw notFound(`${jobId} 沒有等待審核的快照`);
      // the config as it is NOW (fresh, no TTL cache) for the job as it was: any change since the pause is drift
      const { resolved, built, machine } = await compile(persisted.snapshot.context.job, { fresh: true });
      const drift = Object.keys(built.versions).filter((k) => persisted.versions[k] !== built.versions[k]);
      for (const p of Object.values(persisted.snapshot.context.parts || {})) {
        if (p.excluded || p.error || !p.rulesSha) continue;
        if ((await resolved.partRules(p.code)).sha256.slice(0, 16) !== p.rulesSha) drift.push(`part:${p.code || p.id}`);
      }
      if (drift.length && !event.allowDrift) {
        throw Object.assign(new Error(`暫停後模組或規則已變更：${drift.join(', ')}；請重跑工作或加 allowDrift`), { code: 'E_MODULE_DRIFT', status: 409, details: { atPause: persisted.versions, now: built.versions } });
      }
      // exactly one Cloud Run instance may resume a given pause (GCS: ifGenerationMatch=0)
      const claim = keys.claim(jobId, persisted.pauseId);
      await store.putIfAbsent(claim, JSON.stringify({ by: event.by || null, type: event.type, at: now() }));
      let result;
      try {
        const actor = createActor(machine, { snapshot: persisted.snapshot, input: { job: { jobId, sources: {} } }, inspect: opts.inspect });
        const r = await drive(actor, jobId, built, { resuming: true, lastState: JSON.stringify(persisted.snapshot.value), event: { type: event.type, by: event.by, note: event.note }, seq: persisted.seq, history: persisted.history });
        // result first, snapshot last: a crash in between leaves the job resumable, never lost
        result = await writeResult(jobId, r.output, { inputSha256: persisted.inputSha256, versions: built.versions });
      } catch (e) {
        // store failure (checkpoint / result write): free the claim so the same pause can be approved again
        await store.del(claim).catch(() => {});
        throw Object.assign(e, { retryable: e.retryable !== false, status: e.status || 503 });
      }
      if (result.status === 'failed' && result.error && result.error.retryable) await store.del(claim); // retry may claim again
      else await store.del(keys.snapshot(jobId));
      return result;
    }

    async function getJob(jobId) {
      if (!JOB_ID.test(jobId || '')) throw usage(`jobId 不合法：${jobId}`);
      const [state, result, snap] = await Promise.all([getJson(store, keys.state(jobId)), getJson(store, keys.result(jobId)), getJson(store, keys.snapshot(jobId))]);
      if (!state && !result) throw notFound(`找不到工作 ${jobId}`);
      return { companyId, jobId, state, result, awaitingReview: !!snap, pauseId: snap ? snap.pauseId : null };
    }

    async function getArtifact(jobId, name) {
      if (!JOB_ID.test(jobId || '') || !/^[A-Za-z0-9_.-]{1,128}$/.test(name || '') || name.includes('..')) throw usage('artifact 名稱不合法');
      const b = await store.get(keys.artifact(jobId, name));
      if (!b) throw notFound(`找不到 ${jobId}/${name}`);
      return b;
    }

    const listCodes = async (dir) => (await store.list(`library/${dir}/`)).map((k) => k.slice(`library/${dir}/`.length).replace(/\.json$/, '')).sort();
    async function getRecord(kind, code) {
      if (!okCode(code)) throw usage(`code 不合法：${code}`);
      const r = await getJson(store, kind === 'parts' ? keys.part(code) : keys.assembly(code));
      if (!r) throw notFound(`${companyId} 沒有${kind === 'parts' ? '零件' : '組件'} ${code}`);
      return r;
    }

    return {
      companyId, store, runJob, resumeJob, getJob, getArtifact,
      listParts: async () => ({ companyId, parts: await listCodes('parts') }),
      listAssemblies: async () => ({ companyId, assemblies: await listCodes('assemblies') }),
      getPart: (code) => getRecord('parts', code),
      getAssembly: (code) => getRecord('assemblies', code),
      getProfile: () => getJson(store, keys.company()),
      putProfile: async (p) => { const doc = { companyId, ...validateProfile(p), updatedAt: now() }; await store.put(keys.company(), JSON.stringify(doc, null, 2)); return doc; },
    };
  }

  return { company, versions, store: root, config };
}

// HTTP status for a runner result (contract with Prefect / GAS)
function httpStatusFor(r) {
  if (r.status === 'done' || r.status === 'rejected') return 200;
  if (r.status === 'awaitingReview') return 202;
  if (r.status === 'failed') return r.error && r.error.retryable ? 503 : 422;
  return 500;
}

module.exports = { createRuntime, validateJob, validateCompanyId, validateProfile, httpStatusFor, canonical, MODES, ROLES };
