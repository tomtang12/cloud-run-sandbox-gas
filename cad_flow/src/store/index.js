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
//
// Config objects (recipes, rules, part settings) use the versioned trio — optimistic locking for editors:
//   getV(key) -> { data, version } | null    putV(key, data, ifVersion) -> version    delV(key, ifVersion)
//   ifVersion '0' = must not exist; a stale version throws E_CONFLICT (409) with details.current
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

// Company scope: every company sees the same 5 calls on its own prefix (companies/<companyId>/...). A company's
// runtime only ever holds its scoped view, so a job, cache entry, library record or rules file of another company
// is not reachable by key: isolation by construction, not by checks sprinkled over the code.
function scoped(store, prefix) {
  const p = prefix.replace(/\/+$/, '');
  const k = (key) => `${p}/${key}`;
  return {
    kind: store.kind,
    prefix: p,
    get: (key) => store.get(k(key)),
    put: (key, data, o) => store.put(k(key), data, o),
    putIfAbsent: (key, data, o) => store.putIfAbsent(k(key), data, o),
    del: (key) => store.del(k(key)),
    getV: (key) => store.getV(k(key)),
    putV: (key, data, v) => store.putV(k(key), data, v),
    delV: (key, v) => store.delV(k(key), v),
    list: async (pre = '') => (await store.list(k(pre))).map((x) => x.slice(p.length + 1)),
    describe: () => `${store.describe()}/${p}`,
  };
}

// keys inside one company's scope. Ids / codes are validated by the runner (no '/' or '..').
const keys = {
  company: () => 'company.json',
  snapshot: (id) => `jobs/${id}/snapshot.json`,
  claim: (id, n) => `jobs/${id}/claims/${n}.json`,
  state: (id) => `jobs/${id}/state.json`,
  result: (id) => `jobs/${id}/result.json`,
  artifact: (id, name) => `jobs/${id}/artifacts/${name}`,
  cacheIndex: (dk) => `cache/dwg/${dk}/index.json`,            // one converted + imported drawing
  cachePart: (dk, pid) => `cache/dwg/${dk}/parts/${pid}.json`,  // one part: import + JSCAD model + 2D read back
  part: (code) => `library/parts/${code}.json`,
  assembly: (code) => `library/assemblies/${code}.json`,
};

module.exports = { createStore, getJson, keys, scoped };
