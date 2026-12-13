// Google Cloud Storage backend. On Cloud Run the client authenticates as the service's own service account
// (metadata server, no key file). Grant it roles/storage.objectUser on the bucket only.
'use strict';
const { conflict } = require('./memory');

const toBuf = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(typeof d === 'string' ? d : JSON.stringify(d)));
const contentType = (key) => (key.endsWith('.json') ? 'application/json' : key.endsWith('.svg') ? 'image/svg+xml' : key.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
const statusOf = (e) => e && (e.code || (e.response && e.response.status));

// transient GCS errors (429 / 5xx / network) are marked retryable: the runner maps them to HTTP 503 so Prefect retries
function wrap(e, key) {
  const s = statusOf(e);
  if (s === 412) return conflict(key);
  const retryable = s === 429 || (typeof s === 'number' && s >= 500) || ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(s);
  return Object.assign(new Error(`GCS ${key}: ${e.message}`), { code: 'E_STORE', retryable, details: { status: s ?? null } });
}

class GcsStore {
  // bucket: an object with file(name) / getFiles({ prefix }) (the real @google-cloud/storage Bucket, or a test fake)
  constructor({ bucketName, prefix = '', bucket, storage }) {
    this.kind = 'gcs';
    this.bucketName = bucketName;
    this.prefix = prefix;
    if (bucket) this.bucket = bucket;
    else {
      const { Storage } = require('@google-cloud/storage');
      this.bucket = (storage || new Storage()).bucket(bucketName);
    }
  }
  name(key) { return this.prefix ? `${this.prefix}/${key}` : key; }
  async get(key) {
    try { const [buf] = await this.bucket.file(this.name(key)).download(); return buf; } catch (e) {
      if (statusOf(e) === 404) return null;
      throw wrap(e, key);
    }
  }
  async put(key, data) {
    try { await this.bucket.file(this.name(key)).save(toBuf(data), { contentType: contentType(key), resumable: false }); } catch (e) { throw wrap(e, key); }
  }
  async putIfAbsent(key, data) {
    try {
      await this.bucket.file(this.name(key)).save(toBuf(data), { contentType: contentType(key), resumable: false, preconditionOpts: { ifGenerationMatch: 0 } });
    } catch (e) { throw wrap(e, key); }
  }
  async del(key) {
    try { await this.bucket.file(this.name(key)).delete({ ignoreNotFound: true }); } catch (e) { throw wrap(e, key); }
  }
  // versioned access for config objects: version = GCS generation ('0' = must not exist). The compare-and-set is
  // done by GCS itself (ifGenerationMatch), so two editors can never silently overwrite each other.
  async getV(key) {
    try {
      const f = this.bucket.file(this.name(key));
      const [meta] = await f.getMetadata();
      const [buf] = await this.bucket.file(this.name(key), { generation: meta.generation }).download();
      return { data: buf, version: String(meta.generation) };
    } catch (e) {
      if (statusOf(e) === 404) return null;
      throw wrap(e, key);
    }
  }
  async putV(key, data, ifVersion) {
    const f = this.bucket.file(this.name(key));
    try {
      await f.save(toBuf(data), { contentType: contentType(key), resumable: false, preconditionOpts: { ifGenerationMatch: Number(ifVersion) } });
      // the upload response's generation (set on f.metadata by the client): a later getMetadata could see someone else's write
      return String((f.metadata && f.metadata.generation) || (await f.getMetadata())[0].generation);
    } catch (e) { throw wrap(e, key); }
  }
  async delV(key, ifVersion) {
    try { await this.bucket.file(this.name(key)).delete({ ifGenerationMatch: Number(ifVersion) }); } catch (e) {
      if (statusOf(e) === 404) throw conflict(key);
      throw wrap(e, key);
    }
  }
  async list(prefix) {
    try {
      const [files] = await this.bucket.getFiles({ prefix: this.name(prefix) });
      const cut = this.prefix ? this.prefix.length + 1 : 0;
      return files.map((f) => f.name.slice(cut)).sort();
    } catch (e) { throw wrap(e, prefix); }
  }
  describe() { return `gs://${this.bucketName}${this.prefix ? '/' + this.prefix : ''}`; }
}

module.exports = { GcsStore };
