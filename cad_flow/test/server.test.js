'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { job, FakeBucket, fast, reference } = require('./helpers');

let base, server, bucket;
test.before(async () => {
  const { createServer } = await import('../src/server.mjs');
  const { createStore } = require('../src/store');
  bucket = new FakeBucket();
  server = createServer({ store: createStore('gs://cad-bucket/http', { bucket }), quiet: true, ...fast });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise((r) => server.close(r)));

const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('GET /healthz', async () => {
  const r = await fetch(`${base}/healthz`);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.ok, true);
  assert.equal(b.store, 'gs://cad-bucket/http');
  assert.match(b.versions.importer, /^1\.0\.0-/);
});

test('POST /v1/jobs pass -> 200, then artifacts are downloadable with the right content type', async () => {
  const r = await post('/v1/jobs', job('HTTP-K9', { section: 'K9.dxf' }, { declared: { kgPerM: reference.K9.kg_per_m } }));
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.verdict, 'pass');
  const svg = await fetch(`${base}/v1/jobs/HTTP-K9/artifacts/section.projection.svg`);
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
  const js = await fetch(`${base}/v1/jobs/HTTP-K9/artifacts/section.jscad.js`);
  assert.match(await js.text(), /extrudeLinear\(\{ height: 1000 \}/);
  const g = await (await fetch(`${base}/v1/jobs/HTTP-K9`)).json();
  assert.equal(g.result.status, 'done');
  assert.equal(g.state.state, 'done');
});

test('review -> 202, GET shows awaitingReview, events APPROVE -> 200, second approve -> 404', async () => {
  const r = await post('/v1/jobs', job('HTTP-REV', { section: 'K1.dxf' }, { declared: { kgPerM: 1.5 } }));
  assert.equal(r.status, 202);
  assert.equal((await r.json()).status, 'awaitingReview');
  assert.equal((await (await fetch(`${base}/v1/jobs/HTTP-REV`)).json()).awaitingReview, true);
  const a = await post('/v1/jobs/HTTP-REV/events', { type: 'APPROVE', by: 'qa' });
  assert.equal(a.status, 200);
  assert.equal((await a.json()).status, 'done');
  assert.equal((await post('/v1/jobs/HTTP-REV/events', { type: 'APPROVE' })).status, 404);
});

test('error mapping: 400 bad JSON / schema, 422 deterministic failure, 404 unknown route / job', async () => {
  assert.equal((await post('/v1/jobs', '{not json')).status, 400);
  assert.equal((await post('/v1/jobs', { jobId: 'x' })).status, 400);
  const bad = await post('/v1/jobs', job('HTTP-H12', { section: 'H12.dxf' }));
  assert.equal(bad.status, 422);
  assert.equal((await bad.json()).error.code, 'E_UNKNOWN_DWG_PATTERN');
  assert.equal((await post('/v1/jobs/X/events', { type: 'MAYBE' })).status, 400);
  assert.equal((await fetch(`${base}/v1/nothing`)).status, 404);
  assert.equal((await fetch(`${base}/v1/jobs/NOPE`)).status, 404);
});
