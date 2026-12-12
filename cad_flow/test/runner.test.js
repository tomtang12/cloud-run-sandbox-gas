// Runner + real actors (compiled importer, JSCAD, json-rules-engine) + the GCS store backed by a fake bucket.
// Two runtimes over one bucket = two Cloud Run instances: pause on one, resume on the other.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRuntime, validateJob, httpStatusFor } = require('../src/runner');
const { createStore, getJson, keys } = require('../src/store');
const { loadRules } = require('../src/verify');
const { job, text, b64, FakeBucket, fast, reference } = require('./helpers');

const gcs = (bucket = new FakeBucket()) => ({ bucket, store: createStore('gs://cad-bucket/test', { bucket }) });
const runtime = (store, extra = {}) => createRuntime({ store, ...fast, ...extra });
const K1 = (id, extra) => job(id, { section: 'K1.dxf' }, { declared: { kgPerM: reference.K1.kg_per_m }, ...extra });

test('validateJob: schema errors are E_INPUT_SCHEMA / HTTP 400', () => {
  const ok = K1('OK-1');
  validateJob(ok);
  for (const [bad, p] of [
    [{ ...ok, jobId: '../x' }, 'jobId'], [{ ...ok, jobId: 'a/b' }, 'jobId'], [{ ...ok, sources: {} }, 'sources'],
    [{ ...ok, sources: { 'bad key': ok.sources.section } }, 'sources.bad key'], [{ ...ok, length: 0 }, 'length'],
    [{ ...ok, length: 20000 }, 'length'], [{ ...ok, material: 5 }, 'material'],
  ]) assert.throws(() => validateJob(bad), (e) => e.code === 'E_INPUT_SCHEMA' && e.status === 400 && (!e.details || e.details.path === p), JSON.stringify(p));
  assert.throws(() => validateJob(null), { code: 'E_INPUT_SCHEMA' });
});

test('pass: artifacts, state history and result land in GCS; HTTP 200', async () => {
  const { bucket, store } = gcs();
  const r = await runtime(store).runJob(K1('K1-PASS'));
  assert.equal(r.status, 'done');
  assert.equal(r.verdict, 'pass');
  assert.equal(httpStatusFor(r), 200);
  assert.deepEqual(r.artifacts.files, ['section.jscad.js', 'section.projection.svg', 'section.verify.json', 'summary.json']);
  const names = [...bucket.objects.keys()].sort();
  assert.ok(names.includes('test/jobs/K1-PASS/result.json') && names.includes('test/jobs/K1-PASS/artifacts/summary.json'));
  assert.ok(!names.some((n) => n.endsWith('snapshot.json')), 'no snapshot for a job that never paused');
  const st = await getJson(store, keys.state('K1-PASS'));
  assert.deepEqual(st.history.map((h) => h.state), ['importing', 'modeling', 'verifying', 'persisting', 'done']);
  assert.equal(st.status, 'done');
  const summary = await getJson(store, keys.artifact('K1-PASS', 'summary.json'));
  assert.equal(summary.sections.section.label, 'K1');
  assert.equal(summary.sources.section.from, 'dxf');
});

test('idempotent: same job + same versions -> cached result, no second run; changed job -> runs again', async () => {
  const { bucket, store } = gcs();
  const rt = runtime(store);
  await rt.runJob(K1('K1-IDEM'));
  const saves = bucket.calls.filter((c) => c[0] === 'save').length;
  const again = await rt.runJob(K1('K1-IDEM'));
  assert.equal(again.cached, true);
  assert.equal(bucket.calls.filter((c) => c[0] === 'save').length, saves, 'nothing written');
  const changed = await rt.runJob(K1('K1-IDEM', { length: 2000 }));
  assert.equal(changed.cached, undefined);
  assert.equal(changed.sections.section.volume_mm3 > again.sections.section.volume_mm3, true);
});

test('review -> snapshot in GCS (no drawing bytes) -> resumed by ANOTHER instance -> done', async () => {
  const { bucket, store } = gcs();
  const a = runtime(store);
  const j = job('MULTI-REV', { section: 'K1.dxf', rail: '1001.dxf' }, { declared: { kgPerM: { section: 0.9, rail: reference['1001'].kg_per_m } } });
  const p = await a.runJob(j);
  assert.equal(p.status, 'awaitingReview');
  assert.equal(httpStatusFor(p), 202);
  assert.deepEqual(p.sections.section.findings.map((f) => f.code), ['V_KGPM_DECLARED']);
  assert.equal(p.sections.rail.verdict, 'pass');
  const snapRaw = bucket.objects.get('test/jobs/MULTI-REV/snapshot.json').data.toString();
  assert.ok(!snapRaw.includes(j.sources.section.base64.slice(0, 200)), 'drawing bytes are not in the snapshot');
  assert.ok(snapRaw.length < 200000, `snapshot ${snapRaw.length} bytes`);
  assert.equal((await a.getJob('MULTI-REV')).awaitingReview, true);
  // re-submitting the same job while paused does not start a second actor
  assert.equal((await a.runJob(j)).pending, true);
  await assert.rejects(() => a.runJob({ ...j, length: 5 }), { code: 'E_CONFLICT', status: 409 });

  const b = runtime(createStore('gs://cad-bucket/test', { bucket })); // a different Cloud Run instance
  const r = await b.resumeJob('MULTI-REV', { type: 'APPROVE', by: 'qa-lead', note: 'declared kg/m was for the old die' });
  assert.equal(r.status, 'done');
  assert.deepEqual(r.review, { decision: 'approved', by: 'qa-lead', note: 'declared kg/m was for the old die' });
  assert.ok(!bucket.objects.has('test/jobs/MULTI-REV/snapshot.json'), 'snapshot removed after final');
  const st = await getJson(store, keys.state('MULTI-REV'));
  assert.deepEqual(st.history.map((h) => h.state), ['importing', 'modeling', 'verifying', 'awaitingReview', 'persisting', 'done']);
  await assert.rejects(() => b.resumeJob('MULTI-REV', { type: 'APPROVE' }), { code: 'E_NOT_FOUND', status: 404 });
});

test('REJECT -> rejected, no artifacts', async () => {
  const { bucket, store } = gcs();
  const rt = runtime(store);
  await rt.runJob(K1('K1-REJ', { declared: { kgPerM: 2 } }));
  const r = await rt.resumeJob('K1-REJ', { type: 'REJECT', by: 'qa' });
  assert.equal(r.status, 'rejected');
  assert.equal(httpStatusFor(r), 200);
  assert.ok(![...bucket.objects.keys()].some((k) => k.includes('/artifacts/')));
});

test('race: two instances approve the same pause at once -> exactly one wins (GCS ifGenerationMatch=0)', async () => {
  const { bucket, store } = gcs();
  await runtime(store).runJob(K1('K1-RACE', { declared: { kgPerM: 2 } }));
  const i1 = runtime(createStore('gs://cad-bucket/test', { bucket }));
  const i2 = runtime(createStore('gs://cad-bucket/test', { bucket }));
  const rs = await Promise.allSettled([i1.resumeJob('K1-RACE', { type: 'APPROVE', by: 'a' }), i2.resumeJob('K1-RACE', { type: 'REJECT', by: 'b' })]);
  const ok = rs.filter((x) => x.status === 'fulfilled');
  const bad = rs.filter((x) => x.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(bad.length, 1);
  assert.ok(['E_CONFLICT', 'E_NOT_FOUND'].includes(bad[0].reason.code), bad[0].reason.code);
});

test('drift: rules changed while paused -> E_MODULE_DRIFT (409) unless allowDrift', async () => {
  const { bucket, store } = gcs();
  await runtime(store).runJob(K1('K1-DRIFT', { declared: { kgPerM: 2 } }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
  const f = path.join(dir, 'verify.rules.json');
  const doc = loadRules().doc;
  doc.description += ' (edited)';
  fs.writeFileSync(f, JSON.stringify(doc));
  const later = runtime(createStore('gs://cad-bucket/test', { bucket }), { rules: loadRules(f) });
  await assert.rejects(() => later.resumeJob('K1-DRIFT', { type: 'APPROVE' }), (e) => e.code === 'E_MODULE_DRIFT' && e.status === 409 && e.details.atPause.verifyRules !== e.details.now.verifyRules);
  const r = await later.resumeJob('K1-DRIFT', { type: 'APPROVE', allowDrift: true });
  assert.equal(r.status, 'done');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ambiguous drawing (H12) fails closed: E_UNKNOWN_DWG_PATTERN, HTTP 422, result stored', async () => {
  const { store } = gcs();
  const r = await runtime(store).runJob(job('H12-BAD', { section: 'H12.dxf' }));
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_UNKNOWN_DWG_PATTERN');
  assert.equal(httpStatusFor(r), 422);
  assert.equal((await getJson(store, keys.result('H12-BAD'))).status, 'failed');
});

test('verification fail -> E_VERIFY_FAILED (422) with the failing rule codes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
  const f = path.join(dir, 'strict.json');
  const doc = loadRules().doc;
  doc.decisions[0].conditions.all[0].value = 0; // any area difference is a hard fail
  fs.writeFileSync(f, JSON.stringify(doc));
  const r = await runtime(createStore('memory:'), { rules: loadRules(f) }).runJob(K1('K1-STRICT'));
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_VERIFY_FAILED');
  assert.match(r.error.message, /section\(V_AREA_MISMATCH\)/);
  assert.equal(r.sections.section.verdict, 'fail');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('DWG source: converted by the injected converter; converter missing / bad file / crash map to the right codes', async () => {
  const conv = async (bytes, name) => { assert.equal(bytes.subarray(0, 4).toString('latin1'), 'AC10'); return { text: text('K1.dxf'), format: 'dxf2000' }; };
  const r = await runtime(createStore('memory:'), { convert: conv }).runJob(job('K1-DWG', { section: 'K1.dwg' }));
  assert.equal(r.status, 'done');
  assert.equal(r.sections.section.from, 'dwg');
  assert.equal(r.sections.section.area_mm2.drawing, 261.834737);

  const missing = async () => { throw Object.assign(new Error('no engine'), { code: 'E_CONVERTER_MISSING' }); };
  let x = await runtime(createStore('memory:'), { convert: missing }).runJob(job('K1-DWG2', { section: 'K1.dwg' }));
  assert.deepEqual([x.error.code, httpStatusFor(x)], ['E_CONVERTER_MISSING', 422]);
  const crash = async () => { throw Object.assign(new Error('engine died'), { code: 'E_DWG_CONVERT', retryable: true }); };
  x = await runtime(createStore('memory:'), { convert: crash }).runJob(job('K1-DWG3', { section: 'K1.dwg' }));
  assert.deepEqual([x.error.code, x.error.retryable, httpStatusFor(x)], ['E_DWG_CONVERT', true, 503]);
});

test('gs:// source uri is read through readUri (Cloud Run reads the DWG straight from the bucket)', async () => {
  const seen = [];
  const readUri = async (uri) => { seen.push(uri); return Buffer.from(b64('1001.dxf'), 'base64'); };
  const r = await runtime(createStore('memory:'), { readUri }).runJob({ jobId: 'URI-1001', length: 600, material: 'AL6063-T5', sources: { section: { uri: 'gs://cad-bucket/in/1001.dxf' } } });
  assert.equal(r.status, 'done');
  assert.deepEqual(seen, ['gs://cad-bucket/in/1001.dxf']);
  assert.equal(r.sections.section.label, '1001');
});

test('transient GCS outage while persisting: retried inside the actor, then succeeds', async () => {
  const bucket = new FakeBucket().fault({ op: 'save', name: /artifacts\/summary\.json$/, status: 503, times: 2 });
  const store = createStore('gs://cad-bucket/test', { bucket });
  const r = await runtime(store).runJob(K1('K1-FLAKY'));
  assert.equal(r.status, 'done');
  assert.equal(r.retries, 2);
});

test('GCS outage that outlasts the retries -> failed retryable (HTTP 503: Prefect retries the job)', async () => {
  const bucket = new FakeBucket().fault({ op: 'save', name: /artifacts\//, status: 503, times: 99 });
  const r = await runtime(createStore('gs://cad-bucket/test', { bucket }), { retry: { max: 2, baseMs: 1 } }).runJob(K1('K1-DOWN'));
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_STORE');
  assert.equal(httpStatusFor(r), 503);
});

test('getJob / getArtifact: 404s and name validation', async () => {
  const rt = runtime(createStore('memory:'));
  await rt.runJob(K1('K1-GET'));
  const g = await rt.getJob('K1-GET');
  assert.equal(g.result.status, 'done');
  assert.match((await rt.getArtifact('K1-GET', 'section.projection.svg')).toString(), /^<svg/);
  await assert.rejects(() => rt.getJob('NOPE'), { code: 'E_NOT_FOUND' });
  await assert.rejects(() => rt.getArtifact('K1-GET', '..%2fx'), { code: 'E_INPUT_SCHEMA' });
  await assert.rejects(() => rt.getArtifact('K1-GET', 'missing.json'), { code: 'E_NOT_FOUND' });
});

test('K11: two drawn cavities split by a zero-thickness line -> one cavity in the solid -> review V_CAVITY_ZERO_WALL', async () => {
  const r = await runtime(createStore('memory:')).runJob(job('K11-ZW', { section: 'K11.dxf' }, { declared: { kgPerM: reference.K11.kg_per_m } }));
  assert.equal(r.status, 'awaitingReview');
  assert.deepEqual(r.sections.section.findings.map((f) => f.code), ['V_CAVITY_ZERO_WALL']);
  assert.equal(r.sections.section.facts.cavityDelta, -1);
  assert.ok(r.sections.section.facts.areaRelDiff < 1e-3, 'area unchanged: the divider had no thickness');
  assert.ok(r.sections.section.area_mm2, 'paused response carries the same section summary as a final one');
});

test('resume: store outage while writing the result frees the claim; the same pause can be approved again', async () => {
  const { bucket, store } = gcs();
  await runtime(store).runJob(K1('K1-CLAIM', { declared: { kgPerM: 2 } }));
  bucket.fault({ op: 'save', name: /K1-CLAIM\/result\.json$/, status: 503, times: 1 });
  await assert.rejects(() => runtime(store).resumeJob('K1-CLAIM', { type: 'APPROVE' }), (e) => e.code === 'E_STORE' && e.retryable === true);
  assert.ok(bucket.objects.has('test/jobs/K1-CLAIM/snapshot.json'), 'snapshot kept');
  assert.ok(![...bucket.objects.keys()].some((k) => k.includes('K1-CLAIM/claims/')), 'claim released');
  const r = await runtime(store).resumeJob('K1-CLAIM', { type: 'APPROVE' });
  assert.equal(r.status, 'done');
  assert.ok(!bucket.objects.has('test/jobs/K1-CLAIM/snapshot.json'));
});
