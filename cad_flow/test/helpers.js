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
      metadata: {},
      async getMetadata() {
        b.calls.push(['getMetadata', name]);
        b.maybeFail('getMetadata', name);
        const cur = b.objects.get(name);
        if (!cur) throw Object.assign(new Error('No such object'), { code: 404 });
        return [{ generation: cur.generation }];
      },
      async save(buf, opts = {}) {
        b.calls.push(['save', name, opts]);
        b.maybeFail('save', name);
        const pre = opts.preconditionOpts && opts.preconditionOpts.ifGenerationMatch;
        const cur = b.objects.get(name);
        if (pre !== undefined && (cur ? cur.generation : 0) !== pre) throw Object.assign(new Error('Precondition Failed'), { code: 412 });
        b.objects.set(name, { data: Buffer.from(buf), generation: ++b.gen, contentType: opts.contentType });
        this.metadata = { generation: b.gen };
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
        if (opts.ifGenerationMatch !== undefined && b.objects.get(name).generation !== opts.ifGenerationMatch) throw Object.assign(new Error('Precondition Failed'), { code: 412 });
        b.objects.delete(name);
      },
    };
  }
  async getFiles({ prefix = '' } = {}) {
    return [[...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name }))];
  }
}

const fast = { delays: { backoff: 1 }, retry: { baseMs: 1 }, configTtlMs: 0 };

// ---------------------------------------------------------------- tiny DXF writer (synthetic profiles)
const g = (pairs) => pairs.map(([c, v]) => `${c}\n${v}`).join('\n');
const line = (a, b) => g([[0, 'LINE'], [8, '0'], [10, a[0]], [20, a[1]], [11, b[0]], [21, b[1]]]);
const rect = (x, y, w, h) => [line([x, y], [x + w, y]), line([x + w, y], [x + w, y + h]), line([x + w, y + h], [x, y + h]), line([x, y + h], [x, y])].join('\n');
const label = (p, s, h = 3) => g([[0, 'TEXT'], [8, '0'], [10, p[0]], [20, p[1]], [40, h], [1, s]]);
const dxf = (entities) => [g([[0, 'SECTION'], [2, 'HEADER'], [9, '$INSUNITS'], [70, 4], [0, 'ENDSEC']]), g([[0, 'SECTION'], [2, 'ENTITIES']]), entities, g([[0, 'ENDSEC'], [0, 'EOF']])].join('\n') + '\n';
// hollow rectangular tube w × h, wall t, named by a caption above it; at (x, y) on the sheet
const tube = (code, w, h, t = 2, x = 0, y = 0) => [rect(x, y, w, h), rect(x + t, y + t, w - 2 * t, h - 2 * t), label([x + 1, y + h + 4], code)].join('\n');
const tubeDxf = (code, w, h, t = 2) => dxf(tube(code, w, h, t));
// exact area of tube(): what the importer must report
const tubeArea = (w, h, t = 2) => w * h - (w - 2 * t) * (h - 2 * t);

// a Cloud Run-forwarded ID token as the service sees it: header.payload (signature already checked by Google)
const idToken = (email) => `Bearer ${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ email, sub: '1234567890' })).toString('base64url')}.sig`;

const kbaseSheet = () => require('zlib').gunzipSync(fs.readFileSync(path.join(FIX, 'Kbase.dxf.gz'))).toString('utf8');

module.exports = { FIX, b64, text, reference, job, FakeBucket, fast, dxf, tube, tubeDxf, tubeArea, idToken, kbaseSheet };
