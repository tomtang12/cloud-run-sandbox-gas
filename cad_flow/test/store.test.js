'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { createStore, getJson, keys } = require('../src/store');
const { GcsStore } = require('../src/store/gcs');
const { FakeBucket } = require('./helpers');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cadflow-store-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const backends = {
  memory: () => createStore('memory:'),
  file: () => createStore(pathToFileURL(fs.mkdtempSync(path.join(tmp, 'f-'))).href),
  gcs: () => createStore('gs://cad-bucket/env/dev', { bucket: new FakeBucket() }),
};

for (const [name, make] of Object.entries(backends)) {
  test(`${name}: same contract (get / put / putIfAbsent / list / del)`, async () => {
    const s = make();
    assert.equal(await s.get('jobs/a/state.json'), null);
    await s.put('jobs/a/state.json', JSON.stringify({ n: 1 }));
    await s.put('jobs/a/state.json', JSON.stringify({ n: 2 })); // overwrite
    assert.deepEqual(await getJson(s, 'jobs/a/state.json'), { n: 2 });
    await s.put('jobs/a/artifacts/x.svg', Buffer.from('<svg/>'));
    await s.putIfAbsent('jobs/a/claims/p1.json', '{}');
    await assert.rejects(() => s.putIfAbsent('jobs/a/claims/p1.json', '{}'), { code: 'E_CONFLICT', status: 409 });
    assert.deepEqual(await s.list('jobs/a/'), ['jobs/a/artifacts/x.svg', 'jobs/a/claims/p1.json', 'jobs/a/state.json']);
    await s.del('jobs/a/claims/p1.json');
    await s.del('jobs/a/claims/missing.json'); // idempotent
    await s.putIfAbsent('jobs/a/claims/p1.json', '{}'); // free again after del
    assert.equal((await s.get('jobs/a/artifacts/x.svg')).toString(), '<svg/>');
  });
}

test('createStore: URL selects the backend; bad URL is a usage error', () => {
  assert.equal(createStore('memory:').kind, 'memory');
  assert.equal(createStore(`file:${tmp}`).kind, 'file');
  const g = createStore('gs://b1/a/b/', { bucket: new FakeBucket() });
  assert.equal(g.kind, 'gcs');
  assert.equal(g.describe(), 'gs://b1/a/b');
  assert.equal(createStore('gs://b2', { bucket: new FakeBucket() }).describe(), 'gs://b2');
  assert.throws(() => createStore('s3://x'), { code: 'E_USAGE' });
});

test('gcs: object names carry the prefix; putIfAbsent sends ifGenerationMatch=0; content types set', async () => {
  const bucket = new FakeBucket();
  const s = createStore('gs://b/pre', { bucket });
  await s.putIfAbsent(keys.claim('J1', 'p'), '{}');
  await s.put(keys.artifact('J1', 'K1.projection.svg'), '<svg/>');
  assert.deepEqual([...bucket.objects.keys()].sort(), ['pre/jobs/J1/artifacts/K1.projection.svg', 'pre/jobs/J1/claims/p.json']);
  const save = bucket.calls.filter((c) => c[0] === 'save');
  assert.deepEqual(save[0][2].preconditionOpts, { ifGenerationMatch: 0 });
  assert.equal(save[0][2].contentType, 'application/json');
  assert.equal(save[1][2].contentType, 'image/svg+xml');
  assert.equal(save[1][2].preconditionOpts, undefined);
});

test('gcs: 429/5xx are retryable E_STORE, 403 is not, 404 on get is null', async () => {
  const bucket = new FakeBucket().fault({ op: 'save', status: 503 }).fault({ op: 'save', status: 429 }).fault({ op: 'download', status: 403 });
  const s = new GcsStore({ bucketName: 'b', bucket });
  await assert.rejects(() => s.put('k.json', '{}'), (e) => e.code === 'E_STORE' && e.retryable === true);
  await assert.rejects(() => s.put('k.json', '{}'), (e) => e.code === 'E_STORE' && e.retryable === true);
  await s.put('k.json', '{}');
  await assert.rejects(() => s.get('k.json'), (e) => e.code === 'E_STORE' && e.retryable === false);
  assert.equal(await s.get('nope.json'), null);
});

test('file: keys cannot escape the root; writes are atomic (no temp files left)', async () => {
  const s = createStore(`file:${fs.mkdtempSync(path.join(tmp, 'esc-'))}`);
  await assert.rejects(() => s.put('../outside.json', '{}'), { code: 'E_INPUT_SCHEMA' });
  await s.put('jobs/x/state.json', '{}');
  assert.deepEqual(fs.readdirSync(path.join(s.root, 'jobs', 'x')), ['state.json']);
});

test('real @google-cloud/storage Bucket has the methods GcsStore calls (no network)', () => {
  const s = new GcsStore({ bucketName: 'any-bucket' });
  const f = s.bucket.file('x.json');
  for (const m of ['save', 'download', 'delete']) assert.equal(typeof f[m], 'function', m);
  assert.equal(typeof s.bucket.getFiles, 'function');
});
