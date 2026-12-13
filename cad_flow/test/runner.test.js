// Runner + real actors (compiled importer, JSCAD, json-rules-engine) + the GCS store backed by a fake bucket.
// Two runtimes over one bucket = two Cloud Run instances: pause on one, resume on the other. Every job belongs to
// a company; everything it writes lives under companies/<id>/.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRuntime, validateJob, validateCompanyId, httpStatusFor } = require('../src/runner');
const { createStore, getJson, keys } = require('../src/store');
const { loadRules } = require('../src/verify');
const { job, text, b64, FakeBucket, fast, reference } = require('./helpers');

const gcs = (bucket = new FakeBucket()) => ({ bucket, store: createStore('gs://cad-bucket/test', { bucket }) });
const runtime = (store, extra = {}) => createRuntime({ store, ...fast, ...extra });
const acme = (store, extra) => runtime(store, extra).company('acme');
const K1 = (id, extra) => job(id, { section: 'K1.dxf' }, { declared: { kgPerM: reference.K1.kg_per_m }, ...extra });
const obj = (bucket, k) => bucket.objects.get(`test/companies/acme/${k}`);

test('validateJob / validateCompanyId: schema errors are E_INPUT_SCHEMA / HTTP 400 with the path', () => {
  const ok = K1('OK-1');
  assert.equal(validateJob(ok).mode, 'part', 'mode defaults to part');
  const sheet = { ...ok, mode: 'assembly_single_dwg' };
  for (const [bad, p] of [
    [{ ...ok, jobId: '../x' }, 'jobId'], [{ ...ok, jobId: 'a/b' }, 'jobId'], [{ ...ok, sources: {} }, 'sources'],
    [{ ...ok, sources: { 'bad key': ok.sources.section } }, 'sources.bad key'], [{ ...ok, length: 0 }, 'length'],
    [{ ...ok, length: 20000 }, 'length'], [{ ...ok, material: 5 }, 'material'], [{ ...ok, mode: 'big' }, 'mode'],
    [{ ...sheet, sources: { a: ok.sources.section, b: ok.sources.section } }, 'sources'],
    [{ ...ok, sources: { a: { ...ok.sources.section, kind: 'sheet' } } }, 'sources.a.kind'],
    [{ ...ok, assemblyCode: 'X' }, 'assemblyCode'], [{ ...sheet, bom: [{ code: 'A' }, { code: 'A' }] }, 'bom.1.code'],
    [{ ...sheet, bom: [{ code: 'A', qty: 0 }] }, 'bom.0.qty'], [{ ...ok, exclude: 'x' }, 'exclude'],
    [{ ...ok, declared: { kgPerM: 'x' } }, 'declared.kgPerM'], [{ ...ok, maxParallel: 99 }, 'maxParallel'],
    [{ ...ok, recipeId: '../r' }, 'recipeId'], [{ ...ok, sources: { a: { name: 'a.dxf' } } }, 'sources.a'],
  ]) assert.throws(() => validateJob(bad), (e) => e.code === 'E_INPUT_SCHEMA' && e.status === 400 && (!e.details || e.details.path === p), JSON.stringify(p));
  assert.throws(() => validateJob(null), { code: 'E_INPUT_SCHEMA' });
  for (const bad of ['', 'A', 'Acme', 'a', '../x', 'a/b', 'x'.repeat(41)]) assert.throws(() => validateCompanyId(bad), { code: 'E_INPUT_SCHEMA' }, bad);
  assert.equal(validateCompanyId('acme-tw_01'), 'acme-tw_01');
});

test('pass: artifacts, state history, result, cache and library land under companies/acme/ in GCS; HTTP 200', async () => {
  const { bucket, store } = gcs();
  const r = await acme(store).runJob(K1('K1-PASS'));
  assert.equal(r.status, 'done');
  assert.equal(r.verdict, 'pass');
  assert.equal(r.companyId, 'acme');
  assert.equal(httpStatusFor(r), 200);
  assert.deepEqual(r.artifacts.files, ['section.jscad.js', 'section.projection.svg', 'section.verify.json', 'summary.json']);
  const names = [...bucket.objects.keys()].sort();
  assert.ok(names.every((n) => n.startsWith('test/companies/acme/')), names.join('\n'));
  assert.ok(obj(bucket, 'jobs/K1-PASS/result.json') && obj(bucket, 'library/parts/K1.json'));
  assert.ok(names.some((n) => /cache\/dwg\/[0-9a-f]{32}\/index\.json$/.test(n)));
  assert.ok(!names.some((n) => n.endsWith('snapshot.json')), 'no snapshot for a job that never paused');
  const co = acme(store);
  const st = await getJson(co.store, keys.state('K1-PASS'));
  assert.deepEqual(st.history.map((h) => h.state), ['processing', 'assembling', 'persisting', 'done']);
  const summary = await getJson(co.store, keys.artifact('K1-PASS', 'summary.json'));
  assert.equal(summary.parts.section.label, 'K1');
  assert.equal(summary.sources.section.from, 'dxf');
  assert.deepEqual(await co.listParts(), { companyId: 'acme', parts: ['K1'] });
  const lib = await co.getPart('K1');
  assert.equal(lib.latest.jobId, 'K1-PASS');
  assert.equal(lib.latest.area_mm2, 261.834737);
});

test('company isolation: same jobId and same drawing in two companies -> two jobs, two caches, two libraries', async () => {
  const { bucket, store } = gcs();
  const rt = runtime(store);
  const a = rt.company('acme'), b = rt.company('beta');
  await a.runJob(K1('SAME-ID'));
  const rb = await b.runJob(K1('SAME-ID', { length: 2000 }));
  assert.equal(rb.cached, undefined, 'beta does not see acme\'s result');
  assert.equal(rb.counts.cachedDwgs, 0, 'nor acme\'s drawing cache');
  assert.equal((await a.getJob('SAME-ID')).result.parts.section.volume_mm3 * 2, (await b.getJob('SAME-ID')).result.parts.section.volume_mm3);
  await assert.rejects(() => rt.company('gamma').getJob('SAME-ID'), { code: 'E_NOT_FOUND' });
  await assert.rejects(() => rt.company('gamma').getPart('K1'), { code: 'E_NOT_FOUND' });
  assert.ok([...bucket.objects.keys()].some((k) => k.startsWith('test/companies/beta/library/parts/K1.json')));
});

test('idempotent: same job + same versions -> cached result; another job with the same drawing reuses the drawing cache', async () => {
  const { bucket, store } = gcs();
  const co = acme(store);
  await co.runJob(K1('K1-IDEM'));
  const saves = bucket.calls.filter((c) => c[0] === 'save').length;
  const again = await co.runJob(K1('K1-IDEM'));
  assert.equal(again.cached, true);
  assert.equal(bucket.calls.filter((c) => c[0] === 'save').length, saves, 'nothing written');
  const other = await co.runJob(K1('K1-IDEM-2'));
  assert.equal(other.counts.cachedDwgs, 1, 'same company, same bytes, same length: no second import / model');
  const changed = await co.runJob(K1('K1-IDEM', { length: 2000 }));
  assert.equal(changed.cached, undefined);
  assert.equal(changed.counts.cachedDwgs, 0, 'the length is part of the cache key');
  assert.equal(changed.parts.section.volume_mm3 > again.parts.section.volume_mm3, true);
});

test('review -> snapshot in GCS (no drawing bytes) -> resumed by ANOTHER instance -> done', async () => {
  const { bucket, store } = gcs();
  const a = acme(store);
  const j = job('MULTI-REV', { section: 'K1.dxf', rail: '1001.dxf' }, { declared: { kgPerM: { section: 0.9, rail: reference['1001'].kg_per_m } } });
  const p = await a.runJob(j);
  assert.equal(p.status, 'awaitingReview');
  assert.equal(httpStatusFor(p), 202);
  assert.deepEqual(p.parts.section.findings.map((f) => f.code), ['V_KGPM_DECLARED']);
  assert.equal(p.parts.rail.verdict, 'pass');
  const snapRaw = obj(bucket, 'jobs/MULTI-REV/snapshot.json').data.toString();
  assert.ok(!snapRaw.includes(j.sources.section.base64.slice(0, 200)), 'drawing bytes are not in the snapshot');
  assert.ok(snapRaw.length < 60000, `snapshot ${snapRaw.length} bytes`);
  assert.equal((await a.getJob('MULTI-REV')).awaitingReview, true);
  assert.equal((await a.runJob(j)).pending, true, 're-submitting while paused does not start a second actor');
  await assert.rejects(() => a.runJob({ ...j, length: 5 }), { code: 'E_CONFLICT', status: 409 });

  const b = acme(createStore('gs://cad-bucket/test', { bucket })); // a different Cloud Run instance
  const r = await b.resumeJob('MULTI-REV', { type: 'APPROVE', by: 'qa-lead', note: 'declared kg/m was for the old die' });
  assert.equal(r.status, 'done');
  assert.deepEqual(r.review, { decision: 'approved', by: 'qa-lead', note: 'declared kg/m was for the old die' });
  assert.ok(!obj(bucket, 'jobs/MULTI-REV/snapshot.json'), 'snapshot removed after final');
  const st = await getJson(b.store, keys.state('MULTI-REV'));
  assert.deepEqual(st.history.map((h) => h.state), ['processing', 'assembling', 'awaitingReview', 'persisting', 'done']);
  await assert.rejects(() => b.resumeJob('MULTI-REV', { type: 'APPROVE' }), { code: 'E_NOT_FOUND', status: 404 });
  await assert.rejects(() => runtime(store).company('beta').resumeJob('MULTI-REV', { type: 'APPROVE' }), { code: 'E_NOT_FOUND' }, 'another company cannot approve it');
});

test('REJECT -> rejected, no artifacts, nothing in the library', async () => {
  const { bucket, store } = gcs();
  const co = acme(store);
  await co.runJob(K1('K1-REJ', { declared: { kgPerM: 2 } }));
  const r = await co.resumeJob('K1-REJ', { type: 'REJECT', by: 'qa' });
  assert.equal(r.status, 'rejected');
  assert.equal(httpStatusFor(r), 200);
  assert.ok(![...bucket.objects.keys()].some((k) => k.includes('/artifacts/') || k.includes('/library/')));
});

test('race: two instances approve the same pause at once -> exactly one wins (GCS ifGenerationMatch=0)', async () => {
  const { bucket, store } = gcs();
  await acme(store).runJob(K1('K1-RACE', { declared: { kgPerM: 2 } }));
  const i1 = acme(createStore('gs://cad-bucket/test', { bucket }));
  const i2 = acme(createStore('gs://cad-bucket/test', { bucket }));
  const rs = await Promise.allSettled([i1.resumeJob('K1-RACE', { type: 'APPROVE', by: 'a' }), i2.resumeJob('K1-RACE', { type: 'REJECT', by: 'b' })]);
  assert.equal(rs.filter((x) => x.status === 'fulfilled').length, 1);
  const bad = rs.filter((x) => x.status === 'rejected');
  assert.equal(bad.length, 1);
  assert.ok(['E_CONFLICT', 'E_NOT_FOUND'].includes(bad[0].reason.code), bad[0].reason.code);
});

test('drift: company rules changed while paused -> E_MODULE_DRIFT (409) unless allowDrift', async () => {
  const { store } = gcs();
  const rt = runtime(store);
  await rt.company('acme').runJob(K1('K1-DRIFT', { declared: { kgPerM: 2 } }));
  const doc = loadRules().doc;
  doc.description += ' (company edit)';
  await rt.config.set('acme', 'rules', 'verify', doc, '0');
  await assert.rejects(() => rt.company('acme').resumeJob('K1-DRIFT', { type: 'APPROVE' }), (e) => e.code === 'E_MODULE_DRIFT' && e.status === 409 && e.details.atPause.verifyRules !== e.details.now.verifyRules);
  const r = await rt.company('acme').resumeJob('K1-DRIFT', { type: 'APPROVE', allowDrift: true });
  assert.equal(r.status, 'done');
});

test('ambiguous drawing (H12) fails closed: E_UNKNOWN_DWG_PATTERN, HTTP 422, result stored', async () => {
  const { store } = gcs();
  const co = acme(store);
  const r = await co.runJob(job('H12-BAD', { section: 'H12.dxf' }));
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_UNKNOWN_DWG_PATTERN');
  assert.equal(httpStatusFor(r), 422);
  assert.equal((await getJson(co.store, keys.result('H12-BAD'))).status, 'failed');
});

test('verification fail -> E_VERIFY_FAILED (422) with the failing rule codes (company rules)', async () => {
  const store = createStore('memory:');
  const rt = runtime(store);
  const doc = loadRules().doc;
  doc.decisions[0].conditions.all[0].value = 0; // any area difference is a hard fail
  await rt.config.set('acme', 'rules', 'verify', doc, '0');
  const r = await rt.company('acme').runJob(K1('K1-STRICT'));
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_VERIFY_FAILED');
  assert.match(r.error.message, /section\(V_AREA_MISMATCH\)/);
  assert.equal(r.parts.section.verdict, 'fail');
  assert.equal((await rt.company('beta').runJob(K1('K1-STRICT'))).status, 'done', 'beta keeps the default rules');
});

test('DWG source: converted by the injected converter; converter missing / bad file / crash map to the right codes', async () => {
  const conv = async (bytes) => { assert.equal(bytes.subarray(0, 4).toString('latin1'), 'AC10'); return { text: text('K1.dxf'), format: 'dxf2000' }; };
  const r = await acme(createStore('memory:'), { convert: conv }).runJob(job('K1-DWG', { section: 'K1.dwg' }));
  assert.equal(r.status, 'done');
  assert.equal(r.dwgs.section.from, 'dwg');
  assert.equal(r.parts.section.area_mm2.drawing, 261.834737);

  const missing = async () => { throw Object.assign(new Error('no engine'), { code: 'E_CONVERTER_MISSING' }); };
  let x = await acme(createStore('memory:'), { convert: missing }).runJob(job('K1-DWG2', { section: 'K1.dwg' }));
  assert.deepEqual([x.error.code, httpStatusFor(x)], ['E_CONVERTER_MISSING', 422]);
  const crash = async () => { throw Object.assign(new Error('engine died'), { code: 'E_DWG_CONVERT', retryable: true }); };
  x = await acme(createStore('memory:'), { convert: crash }).runJob(job('K1-DWG3', { section: 'K1.dwg' }));
  assert.deepEqual([x.error.code, x.error.retryable, httpStatusFor(x)], ['E_DWG_CONVERT', true, 503]);
});

test('gs:// source uri is read through readUri (Cloud Run reads the DWG straight from the bucket)', async () => {
  const seen = [];
  const readUri = async (uri) => { seen.push(uri); return Buffer.from(b64('1001.dxf'), 'base64'); };
  const r = await acme(createStore('memory:'), { readUri }).runJob({ jobId: 'URI-1001', length: 600, material: 'AL6063-T5', sources: { section: { uri: 'gs://cad-bucket/in/1001.dxf' } } });
  assert.equal(r.status, 'done');
  assert.deepEqual(seen, ['gs://cad-bucket/in/1001.dxf']);
  assert.equal(r.parts.section.label, '1001');
});

test('transient GCS outage while persisting: retried inside the actor, then succeeds', async () => {
  const bucket = new FakeBucket().fault({ op: 'save', name: /artifacts\/summary\.json$/, status: 503, times: 2 });
  const r = await acme(createStore('gs://cad-bucket/test', { bucket })).runJob(K1('K1-FLAKY'));
  assert.equal(r.status, 'done');
  assert.equal(r.retries, 2);
});

test('GCS outage that outlasts the retries -> failed retryable (HTTP 503: Prefect retries the job)', async () => {
  const bucket = new FakeBucket().fault({ op: 'save', name: /artifacts\//, status: 503, times: 99 });
  const r = await acme(createStore('gs://cad-bucket/test', { bucket }), { retry: { max: 2, baseMs: 1 } }).runJob(K1('K1-DOWN'));
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'E_STORE');
  assert.equal(httpStatusFor(r), 503);
});

test('GCS outage while caching a part model -> that part fails retryable, the drawing is not cached, a retry recovers', async () => {
  const bucket = new FakeBucket().fault({ op: 'save', name: /cache\/dwg\/.*\/parts\//, status: 503, times: 1 });
  const store = createStore('gs://cad-bucket/test', { bucket });
  const r = await acme(store).runJob(K1('K1-CACHE503'));
  assert.deepEqual([r.status, r.error.code, httpStatusFor(r)], ['failed', 'E_STORE', 503]);
  assert.ok(![...bucket.objects.keys()].some((k) => k.endsWith('index.json')), 'no index for a half-built drawing');
  assert.equal((await acme(store).runJob(K1('K1-CACHE503'))).status, 'done');
});

test('getJob / getArtifact: 404s and name validation', async () => {
  const co = acme(createStore('memory:'));
  await co.runJob(K1('K1-GET'));
  const g = await co.getJob('K1-GET');
  assert.equal(g.result.status, 'done');
  assert.match((await co.getArtifact('K1-GET', 'section.projection.svg')).toString(), /^<svg/);
  await assert.rejects(() => co.getJob('NOPE'), { code: 'E_NOT_FOUND' });
  await assert.rejects(() => co.getArtifact('K1-GET', '..%2fx'), { code: 'E_INPUT_SCHEMA' });
  await assert.rejects(() => co.getArtifact('K1-GET', 'missing.json'), { code: 'E_NOT_FOUND' });
});

test('K11: two drawn cavities split by a zero-thickness line -> one cavity in the solid -> review V_CAVITY_ZERO_WALL', async () => {
  const r = await acme(createStore('memory:')).runJob(job('K11-ZW', { section: 'K11.dxf' }, { declared: { kgPerM: reference.K11.kg_per_m } }));
  assert.equal(r.status, 'awaitingReview');
  assert.deepEqual(r.parts.section.findings.map((f) => f.code), ['V_CAVITY_ZERO_WALL']);
  assert.equal(r.parts.section.facts.cavityDelta, -1);
  assert.ok(r.parts.section.facts.areaRelDiff < 1e-3, 'area unchanged: the divider had no thickness');
  assert.ok(r.parts.section.area_mm2, 'paused response carries the same part summary as a final one');
});

test('resume: store outage while writing the result frees the claim; the same pause can be approved again', async () => {
  const { bucket, store } = gcs();
  await acme(store).runJob(K1('K1-CLAIM', { declared: { kgPerM: 2 } }));
  bucket.fault({ op: 'save', name: /K1-CLAIM\/result\.json$/, status: 503, times: 1 });
  await assert.rejects(() => acme(store).resumeJob('K1-CLAIM', { type: 'APPROVE' }), (e) => e.code === 'E_STORE' && e.retryable === true);
  assert.ok(obj(bucket, 'jobs/K1-CLAIM/snapshot.json'), 'snapshot kept');
  assert.ok(![...bucket.objects.keys()].some((k) => k.includes('K1-CLAIM/claims/')), 'claim released');
  const r = await acme(store).resumeJob('K1-CLAIM', { type: 'APPROVE' });
  assert.equal(r.status, 'done');
  assert.ok(!obj(bucket, 'jobs/K1-CLAIM/snapshot.json'));
});
