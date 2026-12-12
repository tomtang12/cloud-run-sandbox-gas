'use strict';
const fs = require('fs');
const path = require('path');

const FIX = path.join(__dirname, 'fixtures');
const b64 = (f) => fs.readFileSync(path.join(FIX, f)).toString('base64');
const text = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const reference = require('./fixtures/reference.json');

function job(id, files, extra = {}) {
  const sources = {};
  for (const [k, f] of Object.entries(files)) sources[k] = { name: f, base64: b64(f) };
  return { jobId: id, material: 'AL6063-T5', length: 1000, sources, ...extra };
}

// Fake of the @google-cloud/storage Bucket surface used by GcsStore: object generations, ifGenerationMatch
// preconditions (412), 404 on missing objects, and injectable faults ({ op, name: RegExp, status, times }).
class FakeBucket {
  constructor() { this.objects = new Map(); this.gen = 0; this.faults = []; this.calls = []; }
  fault(f) { this.faults.push({ times: 1, ...f }); return this; }
  maybeFail(op, name) {
    const f = this.faults.find((x) => x.op === op && x.times > 0 && (!x.name || x.name.test(name)));
    if (!f) return;
    f.times--;
    throw Object.assign(new Error(`fake ${f.status}`), { code: f.status });
  }
  file(name) {
    const b = this;
    return {
      name,
      async save(buf, opts = {}) {
        b.calls.push(['save', name, opts]);
        b.maybeFail('save', name);
        const pre = opts.preconditionOpts && opts.preconditionOpts.ifGenerationMatch;
        const cur = b.objects.get(name);
        if (pre !== undefined && (cur ? cur.generation : 0) !== pre) throw Object.assign(new Error('Precondition Failed'), { code: 412 });
        b.objects.set(name, { data: Buffer.from(buf), generation: ++b.gen, contentType: opts.contentType });
      },
      async download() {
        b.calls.push(['download', name]);
        b.maybeFail('download', name);
        const cur = b.objects.get(name);
        if (!cur) throw Object.assign(new Error('No such object'), { code: 404 });
        return [Buffer.from(cur.data)];
      },
      async delete(opts = {}) {
        b.calls.push(['delete', name]);
        b.maybeFail('delete', name);
        if (!b.objects.has(name) && !opts.ignoreNotFound) throw Object.assign(new Error('No such object'), { code: 404 });
        b.objects.delete(name);
      },
    };
  }
  async getFiles({ prefix = '' } = {}) {
    return [[...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name }))];
  }
}

const fast = { delays: { backoff: 1 }, retry: { baseMs: 1 } };

module.exports = { FIX, b64, text, reference, job, FakeBucket, fast };
