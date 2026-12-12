// Actor store: where XState snapshots, checkpoints, results and artifacts live. Chosen at runtime by URL:
//
//   STORE_URL=gs://bucket/prefix   Google Cloud Storage (production on Cloud Run: instances are stateless)
//   STORE_URL=file:///abs/dir      local directory (dev, Prefect on one host)
//   STORE_URL=memory:              in-process (tests)
//
// Every backend implements the same 5 calls. putIfAbsent is the concurrency primitive: on GCS it is an
// ifGenerationMatch=0 precondition, so two Cloud Run instances can never both resume the same paused actor.
//
//   get(key) -> Buffer | null          put(key, data, { contentType })        del(key)
//   putIfAbsent(key, data) -> throws { code: 'E_CONFLICT' } if the key exists    list(prefix) -> [key]
'use strict';
const path = require('path');
const { fileURLToPath } = require('url');
const { MemoryStore } = require('./memory');
const { FileStore } = require('./file');
const { GcsStore } = require('./gcs');

function createStore(url = process.env.STORE_URL || 'memory:', opts = {}) {
  if (url === 'memory:' || url === 'memory') return new MemoryStore();
  if (url.startsWith('file://')) return new FileStore(fileURLToPath(url));
  if (url.startsWith('file:')) return new FileStore(path.resolve(url.slice('file:'.length)));
  if (url.startsWith('gs://')) {
    const m = /^gs:\/\/([^/]+)\/?(.*)$/.exec(url);
    return new GcsStore({ bucketName: m[1], prefix: m[2].replace(/\/+$/, ''), bucket: opts.bucket, storage: opts.storage });
  }
  throw Object.assign(new Error(`STORE_URL 不支援：${url}（gs:// | file:// | memory:）`), { code: 'E_USAGE' });
}

async function getJson(store, key) {
  const b = await store.get(key);
  return b ? JSON.parse(b.toString('utf8')) : null;
}

// job keys: one folder per job id; the id is validated by the runner (no '/' or '..')
const keys = {
  snapshot: (id) => `jobs/${id}/snapshot.json`,
  claim: (id, n) => `jobs/${id}/claims/${n}.json`,
  state: (id) => `jobs/${id}/state.json`,
  result: (id) => `jobs/${id}/result.json`,
  artifact: (id, name) => `jobs/${id}/artifacts/${name}`,
};

module.exports = { createStore, getJson, keys };
