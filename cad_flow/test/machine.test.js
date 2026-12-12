// The flow alone, with stub actors: dynamic children, branching on the verdict, pause/resume, retries.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createActor, fromPromise, waitFor } = require('xstate');
const { cadImportMachine } = require('../src/machine');

const sec = { loops: [{ role: 'outer', points: [[0, 0], [1, 0], [1, 1]] }] };
const fakeImport = (key) => ({ label: key, source: { name: `${key}.dxf`, sha256: 'h', from: 'dxf' }, size: { width: 1, height: 1 }, area: { exact_mm2: 1 }, topology: { cavities: 0 }, dimensions: [], diagnostics: { dropped: [] }, section: sec });
const fakeModel = () => ({ model: { length: 10, volume_mm3: 10 }, projection: { area_mm2: 1, width: 1, height: 1, outlines: [], cavities: 0 }, loops: [] });

function stubs(over = {}) {
  const calls = { importSource: [], buildModel: [], verifyAll: 0, persistArtifacts: 0 };
  const actors = {
    importSource: fromPromise(async ({ input }) => { calls.importSource.push(input.key); return fakeImport(input.key); }),
    buildModel: fromPromise(async ({ input }) => { calls.buildModel.push(input.key); return fakeModel(); }),
    verifyAll: fromPromise(async ({ input }) => {
      calls.verifyAll++;
      const verdict = over.verdict || 'pass';
      return { verdict, sections: Object.fromEntries(Object.keys(input.imports).map((k) => [k, { verdict, findings: verdict === 'pass' ? [] : [{ severity: verdict, code: 'V_X' }], facts: {}, kgPerM: null }])) };
    }),
    persistArtifacts: fromPromise(async () => { calls.persistArtifacts++; if (over.persist) return over.persist(calls.persistArtifacts); return { files: ['summary.json'] }; }),
    ...(over.actors || {}),
  };
  return { calls, machine: cadImportMachine.provide({ actors, delays: { backoff: 1 } }) };
}

const job = (keys) => ({ jobId: 'J', length: 10, sources: Object.fromEntries(keys.map((k) => [k, { name: `${k}.dxf`, text: 'x' }])) });

async function run(machine, j, opts = {}) {
  const spawned = [];
  const a = createActor(machine, { input: { job: j, retry: opts.retry }, inspect: (ev) => { if (ev.type === '@xstate.actor' && ev.actorRef !== ev.actorRef.system?.root && ev.actorRef.id !== '(machine)') spawned.push(ev.actorRef.id); } });
  a.start();
  const s = await waitFor(a, (x) => x.status === 'done' || x.hasTag('paused'), { timeout: 5000 });
  return { a, s, spawned };
}

test('pass: one import child per source and one model child per section, all in parallel; then persisting -> done', async () => {
  const { machine, calls } = stubs();
  const { s, spawned } = await run(machine, job(['stile', 'rail', 'divider']));
  assert.equal(s.output.status, 'done');
  assert.deepEqual(calls.importSource.sort(), ['divider', 'rail', 'stile']);
  assert.deepEqual(calls.buildModel.sort(), ['divider', 'rail', 'stile']);
  for (const id of ['import:divider', 'import:rail', 'import:stile', 'model:divider', 'model:rail', 'model:stile']) assert.ok(spawned.includes(id), id);
  assert.equal(calls.persistArtifacts, 1);
  assert.deepEqual(Object.keys(s.output.sections), ['divider', 'rail', 'stile']);
});

test('the drawing bytes are dropped from the context after import (small snapshots)', async () => {
  const { machine } = stubs({ verdict: 'review' });
  const { s, a } = await run(machine, job(['a']));
  assert.deepEqual(s.context.job.sources, { a: { name: 'a.dxf', sha256: 'h', from: 'dxf' } });
  assert.ok(!JSON.stringify(a.getPersistedSnapshot()).includes('"text":"x"'));
});

test('verdict fail -> failed E_VERIFY_FAILED, nothing persisted', async () => {
  const { machine, calls } = stubs({ verdict: 'fail' });
  const { s } = await run(machine, job(['a', 'b']));
  assert.equal(s.output.status, 'failed');
  assert.equal(s.output.error.code, 'E_VERIFY_FAILED');
  assert.match(s.output.error.message, /a\(V_X\) b\(V_X\)/);
  assert.equal(calls.persistArtifacts, 0);
});

test('verdict review -> paused (tag), snapshot resumes in a NEW actor: APPROVE -> done, REJECT -> rejected', async () => {
  for (const [ev, status, persisted] of [['APPROVE', 'done', 1], ['REJECT', 'rejected', 0]]) {
    const { machine, calls } = stubs({ verdict: 'review' });
    const { s, a } = await run(machine, job(['a']));
    assert.equal(s.value, 'awaitingReview');
    const snap = JSON.parse(JSON.stringify(a.getPersistedSnapshot())); // what goes to GCS
    a.stop();
    const b = createActor(machine, { snapshot: snap, input: {} });
    b.start();
    b.send({ type: ev, by: 'qa', note: 'n' });
    const out = (await waitFor(b, (x) => x.status === 'done', { timeout: 5000 })).output;
    assert.equal(out.status, status);
    assert.deepEqual(out.review, { decision: ev === 'APPROVE' ? 'approved' : 'rejected', by: 'qa', note: 'n' });
    assert.equal(calls.persistArtifacts, persisted);
    assert.equal(calls.importSource.length, 1, 'import is not re-run on resume');
  }
});

test('a failing import child fails the whole job with its error', async () => {
  const { machine, calls } = stubs({ actors: { importSource: fromPromise(async ({ input }) => { if (input.key === 'b') throw Object.assign(new Error('bad'), { code: 'E_UNKNOWN_DWG_PATTERN' }); return fakeImport(input.key); }) } });
  const { s } = await run(machine, job(['a', 'b', 'c']));
  assert.equal(s.output.status, 'failed');
  assert.equal(s.output.error.code, 'E_UNKNOWN_DWG_PATTERN');
  assert.equal(calls.verifyAll, 0);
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

test('unprovided actor fails closed (E_ACTOR_MISSING)', async () => {
  const a = createActor(cadImportMachine, { input: { job: job(['a']) } });
  a.start();
  const s = await waitFor(a, (x) => x.status === 'done', { timeout: 5000 });
  assert.equal(s.output.error.code, 'E_ACTOR_MISSING');
});
