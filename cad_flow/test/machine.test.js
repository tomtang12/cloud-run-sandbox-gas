// The flow alone, with stub actors: dwg:<key> child machines with part:<id> grandchildren, bounded fan-out,
// aggregation of partial failures, exclusions, branching on the verdict, pause/resume, retries, requireApproval.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createActor, fromPromise, waitFor } = require('xstate');
const { cadImportMachine, provideAll } = require('../src/machine');

const tick = () => new Promise((r) => setTimeout(r, 2));

// a drawing of `n` parts (sheet) or one part; stub part results carry the verdict asked for by id
function stubs(over = {}) {
  const calls = { loadDwg: [], runPart: [], saveDwgIndex: [], verifyAssembly: 0, persistArtifacts: 0, maxDwgs: 0, maxParts: 0 };
  let dwgsNow = 0, partsNow = 0;
  const partsOf = (key, kind) => (kind === 'sheet' ? Array.from({ length: over.sheetParts || 3 }, (_, i) => ({ id: `${key}.R1C${i + 1}`, label: `P${i + 1}`, code: `P${i + 1}`, ok: true })) : [{ id: key, label: key, code: key, ok: true }]);
  const actors = {
    loadDwg: fromPromise(async ({ input }) => {
      calls.loadDwg.push(input.key);
      dwgsNow++; calls.maxDwgs = Math.max(calls.maxDwgs, dwgsNow);
      await tick();
      dwgsNow--;
      if (over.dwgError && over.dwgError[input.key]) throw over.dwgError[input.key];
      const parts = partsOf(input.key, input.kind);
      if (over.rejected) for (const p of parts) if (over.rejected.includes(p.id)) Object.assign(p, { ok: false, error: { code: 'E_UNKNOWN_DWG_PATTERN', message: 'x', retryable: false } });
      const cached = !!(over.cached && over.cached.includes(input.key));
      return { dk: `dk-${input.key}`, cached, index: { dk: `dk-${input.key}`, source: { name: `${input.key}.dxf`, sha256: 'h', from: 'dxf' }, parts }, imports: cached ? null : Object.fromEntries(parts.map((p) => [p.id, { fake: true }])) };
    }),
    runPart: fromPromise(async ({ input }) => {
      calls.runPart.push({ id: input.id, imp: !!input.imp, declared: input.declaredKgPerM });
      partsNow++; calls.maxParts = Math.max(calls.maxParts, partsNow);
      await tick();
      partsNow--;
      const base = { id: input.id, dwg: input.dwg, label: input.label, code: input.code };
      if (over.partError && over.partError[input.id]) return { ...base, verdict: null, error: over.partError[input.id] };
      const verdict = (over.verdicts && over.verdicts[input.id]) || 'pass';
      return { ...base, verdict, findings: verdict === 'pass' ? [] : [{ severity: verdict, code: 'V_X' }], facts: {}, kgPerM: 1, area_mm2: { drawing: 1, model: 1 }, size: { drawing: { width: 1, height: 1 } }, cavities: 0, rulesSha: 'r' };
    }),
    saveDwgIndex: fromPromise(async ({ input }) => { calls.saveDwgIndex.push(input.index); return true; }),
    verifyAssembly: fromPromise(async ({ input }) => { calls.verifyAssembly++; calls.asmParts = input.parts.map((p) => p.id); const v = over.asmVerdict || 'pass'; return { verdict: v, findings: v === 'pass' ? [] : [{ severity: v, code: 'A_X' }], facts: {} }; }),
    persistArtifacts: fromPromise(async ({ input }) => { calls.persistArtifacts++; calls.persisted = input.parts.map((p) => p.id); if (over.persist) return over.persist(calls.persistArtifacts); return { files: ['summary.json'] }; }),
  };
  return { calls, machine: provideAll(actors, { delays: { backoff: 1 } }) };
}

const srcs = (keys, extra = {}) => Object.fromEntries(keys.map((k) => [k, { name: `${k}.dxf`, text: `bytes-${k}`, ...extra }]));
const job = (keys, extra = {}) => ({ jobId: 'J', mode: 'part', length: 10, sources: srcs(keys), ...extra });

async function run(machine, j, input = {}) {
  const spawned = [];
  const a = createActor(machine, { input: { job: j, companyId: 'acme', ...input }, inspect: (ev) => { if (ev.type === '@xstate.actor' && ev.actorRef.id && /^(dwg|part):/.test(ev.actorRef.id)) spawned.push(ev.actorRef.id); } });
  a.start();
  const s = await waitFor(a, (x) => x.status === 'done' || x.hasTag('paused'), { timeout: 10000 });
  return { a, s, spawned };
}

test('part mode: one dwg:<key> child per source, one part:<key> grandchild each; assembly then persisting -> done', async () => {
  const { machine, calls } = stubs();
  const { s, spawned } = await run(machine, job(['stile', 'rail', 'divider']));
  assert.equal(s.output.status, 'done');
  assert.equal(s.output.companyId, 'acme');
  for (const id of ['dwg:divider', 'dwg:rail', 'dwg:stile', 'part:divider', 'part:rail', 'part:stile']) assert.ok(spawned.includes(id), id);
  assert.deepEqual(Object.keys(s.output.parts), ['divider', 'rail', 'stile']);
  assert.deepEqual(s.output.counts, { dwgs: 3, cachedDwgs: 0, parts: 3, pass: 3, review: 0, fail: 0, error: 0, excluded: 0 });
  assert.equal(calls.verifyAssembly, 1);
  assert.equal(calls.persistArtifacts, 1);
  assert.equal(calls.saveDwgIndex.length, 3, 'every fresh drawing is cached');
});

test('assembly_single_dwg: one drawing fans out into part:<sheet.RnCm> actors, at most partParallel at a time', async () => {
  const { machine, calls } = stubs({ sheetParts: 7 });
  const { s, spawned } = await run(machine, { ...job(['sheet']), mode: 'assembly_single_dwg' }, { partParallel: 2 });
  assert.equal(s.output.status, 'done');
  assert.equal(Object.keys(s.output.parts).length, 7);
  assert.ok(spawned.includes('part:sheet.R1C7'));
  assert.equal(calls.maxParts, 2, 'bounded: never more than partParallel part actors');
  assert.deepEqual(s.output.dwgs.sheet.parts.length, 7);
});

test('huge_assembly_multi_dwg: drawings queue behind maxParallel; identical drawings are read once (sameAs)', async () => {
  const { machine, calls } = stubs();
  const j = { jobId: 'H', mode: 'huge_assembly_multi_dwg', length: 10, maxParallel: 2, sources: { ...srcs(['a', 'b', 'c', 'd', 'e']), a2: { name: 'a-copy.dxf', text: 'bytes-a' } } };
  const { s } = await run(machine, j);
  assert.equal(s.output.status, 'done');
  assert.equal(calls.maxDwgs, 2, 'never more than maxParallel drawings at once');
  assert.deepEqual(calls.loadDwg.sort(), ['a', 'b', 'c', 'd', 'e'], 'a2 has the same bytes as a: not loaded again');
  assert.equal(s.output.dwgs.a2.sameAs, 'a');
  assert.equal(s.output.counts.dwgs, 6);
});

test('partial failure: every part still runs; the job fails with all failures listed (one code -> that code)', async () => {
  const { machine, calls } = stubs({ sheetParts: 4, rejected: ['s.R1C2'], partError: { 's.R1C3': { code: 'E_UNKNOWN_DWG_PATTERN', message: 'no', retryable: false } } });
  const { s } = await run(machine, { ...job(['s']), mode: 'assembly_single_dwg' });
  assert.equal(s.output.status, 'failed');
  assert.equal(s.output.error.code, 'E_UNKNOWN_DWG_PATTERN');
  assert.equal(s.output.error.retryable, false);
  assert.deepEqual(s.output.error.details.failures.map((f) => f.part).sort(), ['s.R1C2', 's.R1C3']);
  assert.deepEqual(s.output.counts, { dwgs: 1, cachedDwgs: 0, parts: 4, pass: 2, review: 0, fail: 0, error: 2, excluded: 0 });
  assert.equal(calls.runPart.length, 3, 'rejected part is not modelled; the others are');
  assert.equal(calls.verifyAssembly, 0);
  // deterministic failures are cached as failed: the next run does not retry them
  assert.deepEqual(calls.saveDwgIndex[0].parts.filter((p) => !p.ok).map((p) => p.id).sort(), ['s.R1C2', 's.R1C3']);
});

test('mixed failures -> E_PARTIAL_FAILURE; a transient one makes the job retryable and is NOT cached', async () => {
  const { machine, calls } = stubs({
    dwgError: { b: Object.assign(new Error('gcs 503'), { code: 'E_STORE', retryable: true }) },
    partError: { c: { code: 'E_EMPTY_GEOMETRY', message: 'x', retryable: false } },
  });
  const { s } = await run(machine, { jobId: 'M', mode: 'huge_assembly_multi_dwg', length: 10, sources: srcs(['a', 'b', 'c']) });
  assert.equal(s.output.error.code, 'E_PARTIAL_FAILURE');
  assert.equal(s.output.error.retryable, true);
  assert.match(s.output.error.message, /2 項失敗：b\(E_STORE\) c\(E_EMPTY_GEOMETRY\)/);
  assert.deepEqual(calls.saveDwgIndex.map((i) => i.dk).sort(), ['dk-a', 'dk-c'], 'b failed before an index existed');
});

test('exclude (part id, code or drawing key): excluded parts do not count for verdict, assembly, artifacts', async () => {
  const { machine, calls } = stubs({ sheetParts: 3, rejected: ['s.R1C1'], verdicts: { 's.R1C2': 'fail' } });
  const { s } = await run(machine, { ...job(['s']), mode: 'assembly_single_dwg', exclude: ['s.R1C1', 'P2'] });
  assert.equal(s.output.status, 'done');
  assert.equal(s.output.counts.excluded, 2);
  assert.deepEqual(calls.asmParts, ['s.R1C3']);
  assert.deepEqual(calls.persisted, ['s.R1C3']);
  assert.equal(s.output.parts['s.R1C1'].excluded, true);
});

test('verdict fail -> E_VERIFY_FAILED naming parts and assembly codes; nothing persisted', async () => {
  const { machine, calls } = stubs({ verdicts: { a: 'fail', b: 'fail' }, asmVerdict: 'fail' });
  const { s } = await run(machine, job(['a', 'b', 'c']));
  assert.equal(s.output.status, 'failed');
  assert.equal(s.output.error.code, 'E_VERIFY_FAILED');
  assert.match(s.output.error.message, /a\(V_X\) b\(V_X\) assembly\(A_X\)/);
  assert.equal(calls.persistArtifacts, 0);
});

test('review -> paused; the snapshot (no bytes) resumes in a NEW actor: APPROVE -> done, REJECT -> rejected', async () => {
  for (const [ev, status, persisted] of [['APPROVE', 'done', 1], ['REJECT', 'rejected', 0]]) {
    const { machine, calls } = stubs({ verdicts: { a: 'review' } });
    const { s, a } = await run(machine, job(['a', 'b']));
    assert.equal(s.value, 'awaitingReview');
    assert.equal(s.context.verdict, 'review');
    const snap = JSON.parse(JSON.stringify(a.getPersistedSnapshot())); // what goes to GCS
    assert.ok(!JSON.stringify(snap).includes('bytes-a'), 'drawing bytes are not in the snapshot');
    a.stop();
    const b = createActor(machine, { snapshot: snap, input: {} });
    b.start();
    b.send({ type: ev, by: 'qa', note: 'n' });
    const out = (await waitFor(b, (x) => x.status === 'done', { timeout: 5000 })).output;
    assert.equal(out.status, status);
    assert.deepEqual(out.review, { decision: ev === 'APPROVE' ? 'approved' : 'rejected', by: 'qa', note: 'n' });
    assert.equal(calls.persistArtifacts, persisted);
    assert.equal(calls.loadDwg.length, 2, 'nothing is re-imported on resume');
  }
});

test('flow.requireApproval (recipe / company config): a clean pass still waits for a human', async () => {
  const { machine } = stubs();
  const { s } = await run(machine, job(['a']), { flow: { requireApproval: true } });
  assert.equal(s.value, 'awaitingReview');
  assert.equal(s.context.verdict, 'pass');
});

test('flow.maxParallel / partParallel come from config; the job\'s own maxParallel wins', async () => {
  let r = stubs();
  await run(r.machine, { jobId: 'F', mode: 'huge_assembly_multi_dwg', length: 10, sources: srcs(['a', 'b', 'c', 'd']) }, { flow: { maxParallel: 1 } });
  assert.equal(r.calls.maxDwgs, 1);
  r = stubs();
  await run(r.machine, { jobId: 'F', mode: 'huge_assembly_multi_dwg', length: 10, maxParallel: 3, sources: srcs(['a', 'b', 'c', 'd']) }, { flow: { maxParallel: 1 } });
  assert.equal(r.calls.maxDwgs, 3);
});

test('cache hit: no index rewrite, parts read from the cache (no imp passed), declared kg/m resolved per id or code', async () => {
  const { machine, calls } = stubs({ cached: ['a'] });
  await run(machine, job(['a', 'b'], { declared: { kgPerM: { a: 0.5, b: 0.7 } } }));
  assert.deepEqual(calls.saveDwgIndex.map((i) => i.dk), ['dk-b']);
  assert.deepEqual(calls.runPart.sort((x, y) => x.id.localeCompare(y.id)), [{ id: 'a', imp: false, declared: 0.5 }, { id: 'b', imp: true, declared: 0.7 }]);
});

test('persisting: retryable error -> retryWait -> success; exhausted -> failed retryable; non-retryable -> failed at once', async () => {
  const flaky = (n) => (k) => { if (k <= n) throw Object.assign(new Error('gcs 503'), { code: 'E_STORE', retryable: true }); return { files: [] }; };
  let r = await run(stubs({ persist: flaky(2) }).machine, job(['a']));
  assert.equal(r.s.output.status, 'done');
  assert.equal(r.s.output.retries, 2);
  r = await run(stubs({ persist: flaky(99) }).machine, job(['a']), { retry: { max: 3 } });
  assert.equal(r.s.output.status, 'failed');
  assert.equal(r.s.output.retries, 3);
  assert.equal(r.s.output.error.retryable, true);
  const fatal = stubs({ persist: () => { throw Object.assign(new Error('403'), { code: 'E_STORE', retryable: false }); } });
  r = await run(fatal.machine, job(['a']));
  assert.equal(r.s.output.status, 'failed');
  assert.equal(fatal.calls.persistArtifacts, 1);
});

test('unprovided actors fail closed (E_ACTOR_MISSING)', async () => {
  const a = createActor(cadImportMachine, { input: { job: job(['a']) } });
  a.start();
  const s = await waitFor(a, (x) => x.status === 'done', { timeout: 5000 });
  assert.equal(s.output.status, 'failed');
  assert.equal(s.output.error.code, 'E_ACTOR_MISSING');
});
