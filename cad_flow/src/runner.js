// Runner: one job -> one XState actor. Owns every interaction between the actor and the store:
//
//   checkpoint   state.json rewritten on every root state change (what Prefect / GAS poll)
//   pause        awaitingReview -> snapshot.json (getPersistedSnapshot) + actor stopped; the request returns 202
//   resume       claim (putIfAbsent: exactly one instance wins) -> createActor({ snapshot }) -> APPROVE / REJECT
//   final        result.json; the snapshot is removed once the job can no longer be resumed
//   idempotency  same job bytes + same module versions + result done -> cached result, no second run
'use strict';
const crypto = require('crypto');
const { createActor } = require('xstate');
const { cadImportMachine, sectionSummary } = require('./machine');
const { createActors } = require('./actors');
const { getJson, keys } = require('./store');

const JOB_ID = /^[\p{L}\p{N}_.()（）-]{1,64}$/u;
const MAX_SOURCES = 20;

function usage(message, details) { return Object.assign(new Error(message), { code: 'E_INPUT_SCHEMA', status: 400, details: details || null }); }

function validateJob(job) {
  if (!job || typeof job !== 'object') throw usage('job 必須是物件');
  if (typeof job.jobId !== 'string' || !JOB_ID.test(job.jobId) || job.jobId.includes('..')) throw usage(`jobId 不合法：${job.jobId}`, { path: 'jobId' });
  if (!job.sources || typeof job.sources !== 'object' || Array.isArray(job.sources)) throw usage('sources 必須是 { key: { name, base64 | text | uri } }', { path: 'sources' });
  const ks = Object.keys(job.sources);
  if (!ks.length || ks.length > MAX_SOURCES) throw usage(`sources 數量必須是 1..${MAX_SOURCES}`, { path: 'sources' });
  for (const k of ks) if (!/^[A-Za-z0-9_-]{1,32}$/.test(k)) throw usage(`source key 不合法：${k}`, { path: `sources.${k}` });
  if (!(typeof job.length === 'number' && job.length > 0 && job.length <= 12000)) throw usage('length 必須是 0 < mm ≤ 12000', { path: 'length' });
  if (job.material !== undefined && typeof job.material !== 'string') throw usage('material 必須是字串', { path: 'material' });
}

const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object'
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function createRuntime(opts) {
  const { store } = opts;
  const built = opts.compiled || createActors(opts);
  const machine = cadImportMachine.provide({ actors: built.actors, ...(opts.delays ? { delays: opts.delays } : {}) });
  const now = opts.clock || (() => new Date().toISOString());

  // drive one actor until it is final or paused. Store writes are chained so they land in order and are awaited.
  function drive(actor, jobId, meta) {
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
            const doc = { jobId, state: snap.value, seq: ++seq, status: snap.status === 'done' ? snap.output.status : snap.hasTag('paused') ? 'awaitingReview' : 'running', history: history.slice() };
            write(() => store.put(keys.state(jobId), JSON.stringify(doc, null, 2)));
          }
          if (snap.status === 'done') finish({ kind: 'final', output: snap.output });
          else if (snap.hasTag('paused') && !meta.resuming) {
            const persisted = { pauseId: crypto.randomUUID(), jobId, versions: built.versions, inputSha256: meta.inputSha256, seq, history: history.slice(), snapshot: actor.getPersistedSnapshot() };
            write(() => store.put(keys.snapshot(jobId), JSON.stringify(persisted)));
            actor.stop();
            finish({ kind: 'paused', output: { status: 'awaitingReview', jobId, verdict: snap.context.verification.verdict, sections: sectionSummary(snap.context) } });
          }
        },
        error: (e) => finish({ kind: 'final', output: { status: 'failed', jobId, error: { code: 'E_INTERNAL', message: String((e && e.message) || e), retryable: false } } }),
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

  async function runJob(job) {
    validateJob(job);
    const jobId = job.jobId;
    const inputSha256 = sha256(canonical({ job, versions: built.versions }));
    const prev = await getJson(store, keys.result(jobId));
    if (prev && prev.status === 'done' && prev.inputSha256 === inputSha256) return { ...prev, cached: true };
    const pending = await getJson(store, keys.snapshot(jobId));
    if (pending) {
      if (pending.inputSha256 === inputSha256) return { status: 'awaitingReview', jobId, pending: true, pauseId: pending.pauseId };
      throw Object.assign(new Error(`${jobId} 正在等待審核，請先 APPROVE / REJECT`), { code: 'E_CONFLICT', status: 409 });
    }
    const actor = createActor(machine, { input: { job, retry: opts.retry }, inspect: opts.inspect });
    const r = await drive(actor, jobId, { inputSha256 });
    if (r.kind === 'paused') return r.output;
    return writeResult(jobId, r.output, { inputSha256, versions: built.versions });
  }

  async function resumeJob(jobId, event) {
    if (!JOB_ID.test(jobId || '')) throw usage(`jobId 不合法：${jobId}`);
    if (!event || !['APPROVE', 'REJECT'].includes(event.type)) throw usage('event.type 必須是 APPROVE | REJECT');
    const persisted = await getJson(store, keys.snapshot(jobId));
    if (!persisted) throw Object.assign(new Error(`${jobId} 沒有等待審核的快照`), { code: 'E_NOT_FOUND', status: 404 });
    const drift = Object.keys(built.versions).filter((k) => persisted.versions[k] !== built.versions[k]);
    if (drift.length && !event.allowDrift) {
      throw Object.assign(new Error(`暫停後模組已變更：${drift.join(', ')}；請重跑工作或加 allowDrift`), { code: 'E_MODULE_DRIFT', status: 409, details: { atPause: persisted.versions, now: built.versions } });
    }
    // exactly one Cloud Run instance may resume a given pause (GCS: ifGenerationMatch=0)
    const claim = keys.claim(jobId, persisted.pauseId);
    await store.putIfAbsent(claim, JSON.stringify({ by: event.by || null, type: event.type, at: now() }));
    let result;
    try {
      const actor = createActor(machine, { snapshot: persisted.snapshot, input: { job: { jobId } }, inspect: opts.inspect });
      const r = await drive(actor, jobId, { resuming: true, lastState: JSON.stringify(persisted.snapshot.value), event: { type: event.type, by: event.by, note: event.note }, seq: persisted.seq, history: persisted.history });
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
    if (!state && !result) throw Object.assign(new Error(`找不到工作 ${jobId}`), { code: 'E_NOT_FOUND', status: 404 });
    return { jobId, state, result, awaitingReview: !!snap, pauseId: snap ? snap.pauseId : null };
  }

  async function getArtifact(jobId, name) {
    if (!JOB_ID.test(jobId || '') || !/^[A-Za-z0-9_.-]{1,96}$/.test(name || '') || name.includes('..')) throw usage('artifact 名稱不合法');
    const b = await store.get(keys.artifact(jobId, name));
    if (!b) throw Object.assign(new Error(`找不到 ${jobId}/${name}`), { code: 'E_NOT_FOUND', status: 404 });
    return b;
  }

  return { runJob, resumeJob, getJob, getArtifact, versions: built.versions, store };
}

// HTTP status for a runner result (contract with Prefect / GAS)
function httpStatusFor(r) {
  if (r.status === 'done' || r.status === 'rejected') return 200;
  if (r.status === 'awaitingReview') return 202;
  if (r.status === 'failed') return r.error && r.error.retryable ? 503 : 422;
  return 500;
}

module.exports = { createRuntime, validateJob, httpStatusFor, canonical };
