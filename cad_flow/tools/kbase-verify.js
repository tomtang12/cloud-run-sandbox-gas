#!/usr/bin/env node
// Regression over a drawing library: every DWG/DXF -> cad-flow (XState + JSCAD + rules) -> compared with an
// independent reference (_reference.json from the Python planar-subdivision path of PrefectcompileAI).
//
//   node tools/kbase-verify.js --dir <folder of .dxf|.dwg> [--ref _reference.json] [--out report.json] [--length 1000]
'use strict';
const fs = require('fs');
const path = require('path');
const { createRuntime } = require('../src/runner');
const { createStore } = require('../src/store');

function args(argv) {
  const o = { length: 1000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') o.dir = argv[++i];
    else if (a === '--ref') o.ref = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--length') o.length = Number(argv[++i]);
    else throw new Error(`unknown arg ${a}`);
  }
  if (!o.dir) throw new Error('--dir is required');
  return o;
}

async function main() {
  const o = args(process.argv.slice(2));
  const ref = o.ref && fs.existsSync(o.ref) ? JSON.parse(fs.readFileSync(o.ref, 'utf8')).parts : {};
  const files = fs.readdirSync(o.dir).filter((f) => /\.(dxf|dwg)$/i.test(f)).sort();
  const rt = createRuntime({ store: createStore('memory:'), delays: { backoff: 1 } });
  const rows = [];
  const t0 = Date.now();
  for (const [i, f] of files.entries()) {
    const code = f.replace(/\.(dxf|dwg)$/i, '');
    const rf = ref[code];
    const job = {
      jobId: `KB-${i}`,
      material: 'AL6063-T5',
      length: o.length,
      ...(rf ? { declared: { kgPerM: rf.kg_per_m } } : {}),
      sources: { section: { name: f, base64: fs.readFileSync(path.join(o.dir, f)).toString('base64') } },
    };
    const t = Date.now();
    const r = await rt.runJob(job);
    const s = r.sections && r.sections.section;
    const row = { file: f, status: r.status, verdict: r.verdict || null, ms: Date.now() - t, error: r.error ? r.error.code : null };
    if (s) {
      row.findings = s.findings.map((x) => x.code);
      row.area = s.area_mm2;
      row.kgPerM = s.kgPerM;
      if (rf) {
        row.reference = { area_mm2: rf.area_mm2, kg_per_m: rf.kg_per_m, cavities: rf.cavities, ambiguous: rf.ambiguous };
        row.refAreaRelDiff = Math.abs(s.area_mm2.model - rf.area_mm2) / rf.area_mm2;
      }
    } else if (rf) row.reference = { ambiguous: rf.ambiguous, area_mm2: rf.area_mm2 };
    rows.push(row);
    process.stderr.write(`${String(i + 1).padStart(3)}/${files.length} ${row.status.padEnd(14)} ${(row.verdict || row.error || '').padEnd(22)} ${f}\n`);
  }
  const count = (fn) => rows.filter(fn).length;
  const report = {
    schema: 'cad-flow/kbase-report@1',
    dir: path.basename(path.resolve(o.dir)),
    total: rows.length,
    ms: Date.now() - t0,
    counts: {
      done_pass: count((r) => r.status === 'done' && r.verdict === 'pass'),
      awaitingReview: count((r) => r.status === 'awaitingReview'),
      failed_verify: count((r) => r.error === 'E_VERIFY_FAILED'),
      failed_import: count((r) => r.status === 'failed' && r.error !== 'E_VERIFY_FAILED'),
    },
    // the reference marks parts the planar subdivision could not resolve: they must fail closed here too
    referenceAgreement: {
      withReference: count((r) => r.reference),
      ambiguousInReference: count((r) => r.reference && r.reference.ambiguous),
      ambiguousAndFailedClosed: count((r) => r.reference && r.reference.ambiguous && r.status === 'failed'),
      resolvedAndAreaWithin0_1pct: count((r) => r.refAreaRelDiff !== undefined && r.refAreaRelDiff < 1e-3),
      maxRefAreaRelDiff: Math.max(0, ...rows.filter((r) => r.refAreaRelDiff !== undefined).map((r) => r.refAreaRelDiff)),
    },
    rows,
  };
  const out = JSON.stringify(report, null, 2);
  if (o.out) { fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true }); fs.writeFileSync(o.out, out); }
  process.stdout.write(JSON.stringify({ total: report.total, ms: report.ms, counts: report.counts, referenceAgreement: report.referenceAgreement }, null, 2) + '\n');
}

main().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(2); });
