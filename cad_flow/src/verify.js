// Verification tier: facts measured from (original drawing import, JSCAD model + its 2D projection) -> json-rules-engine
// rules (rules/verify.rules.json) -> verdict pass | review | fail.
//
// The flow (XState) never reads a threshold: it only branches on the verdict. Thresholds live in the rules file.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Engine } = require('json-rules-engine');
const { distanceToOutlines } = require('./jscad');

const RULES_FILE = path.resolve(__dirname, '..', 'rules', 'verify.rules.json');
const ASSEMBLY_RULES_FILE = path.resolve(__dirname, '..', 'rules', 'assembly.rules.json');
const VERDICTS = ['pass', 'review', 'fail'];

// rules document -> { doc, sha256 }. One validator for both tiers: section rules (V_*) and assembly rules (A_*).
// A company override arrives as bytes from the store; the default comes from the image.
function parseRules(bytes, { prefix = 'V', source = 'rules' } = {}) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(typeof bytes === 'string' ? bytes : JSON.stringify(bytes));
  let doc;
  try { doc = JSON.parse(buf.toString('utf8')); } catch (e) { throw Object.assign(new Error(`${source}: JSON 無效（${e.message}）`), { code: 'E_RULES_INVALID', status: 400, details: { problems: ['json'] } }); }
  const attrs = new Set((doc.attributes || []).map((a) => a.name));
  const problems = [];
  const code = new RegExp(`^${prefix}_[A-Z][A-Z0-9_]*$`);
  if (!Array.isArray(doc.decisions) || !doc.decisions.length) problems.push('decisions 為空');
  for (const [i, d] of (doc.decisions || []).entries()) {
    const ev = d.event || {};
    if (!['fail', 'review'].includes(ev.type)) problems.push(`decisions[${i}]: event.type 必須是 fail | review`);
    if (!ev.params || !code.test(ev.params.code || '')) problems.push(`decisions[${i}]: event.params.code 必須是 ${prefix}_*`);
    for (const c of (d.conditions && d.conditions.all) || []) if (!attrs.has(c.fact)) problems.push(`decisions[${i}]: fact ${c.fact} 未列在 attributes`);
  }
  if (problems.length) throw Object.assign(new Error(`${source}: 驗證規則無效（${problems.length} 項）：${problems.slice(0, 3).join('；')}`), { code: 'E_RULES_INVALID', status: 400, details: { problems } });
  return { doc, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

function loadRules(file = process.env.VERIFY_RULES || RULES_FILE) {
  return parseRules(fs.readFileSync(file), { prefix: 'V', source: path.basename(file) });
}

function loadAssemblyRules(file = process.env.ASSEMBLY_RULES || ASSEMBLY_RULES_FILE) {
  return parseRules(fs.readFileSync(file), { prefix: 'A', source: path.basename(file) });
}

const rel = (a, b) => (b === 0 ? (a === 0 ? 0 : Infinity) : Math.abs(a - b) / Math.abs(b));
const r6 = (x) => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : x);

// facts for one section: imp = importer result (dxf-import@1), built = jscad.buildModel(...)
function computeFacts(imp, built, opts = {}) {
  const params = opts.params || {};
  const tol = params.anchorTol_mm ?? 0.05;
  const p = built.projection;
  const dims = imp.dimensions || [];
  let dimValueMismatch = 0, dimUnanchored = 0, dimDetachedInDrawing = 0;
  const dimChecks = [];
  for (const d of dims) {
    if (!d.p1 || !d.p2 || !['rotated', 'aligned', 'linear'].includes(d.kind)) continue;
    const dx = d.p2[0] - d.p1[0], dy = d.p2[1] - d.p1[1];
    let span;
    if (d.kind === 'aligned') span = Math.hypot(dx, dy);
    else { const a = ((d.angleDeg || 0) * Math.PI) / 180; span = Math.abs(dx * Math.cos(a) + dy * Math.sin(a)); }
    const value = Number(d.value);
    const step = 10 ** -(d.decimals ?? 2);
    const valueOk = Math.abs(span - value) <= Math.max(step / 2, tol);
    const a1 = distanceToOutlines(d.p1, p.outlines), a2 = distanceToOutlines(d.p2, p.outlines);
    const anchored = a1 <= tol && a2 <= tol;
    if (!valueOk) dimValueMismatch++;
    // a dimension the importer found detached from the DRAWING's own geometry is a drafting choice (informational);
    // one attached in the drawing but not on the MODEL outline is a model inconsistency
    if (d.attached === false) dimDetachedInDrawing++;
    else if (!anchored) dimUnanchored++;
    dimChecks.push({ id: d.id, text: d.text, value, measured: r6(span), anchorDist: [r6(a1), r6(a2)], valueOk, anchored, attachedInDrawing: d.attached !== false });
  }
  const area = imp.area.exact_mm2;
  const facts = {
    areaRelDiff: r6(rel(p.area_mm2, area)),
    bboxDiffMax_mm: r6(Math.max(Math.abs(p.width - imp.size.width), Math.abs(p.height - imp.size.height))),
    cavityDelta: p.cavities - imp.topology.cavities,
    volumeRelDiff: r6(rel(built.model.volume_mm3, built.model.sectionArea_mm2 * built.model.length)),
    dimValueMismatch,
    dimUnanchored,
    dimCount: dimChecks.length,
    dimDetachedInDrawing,
    kgPerMRelDiff: 0,
    droppedEntities: ((imp.diagnostics && imp.diagnostics.dropped) || []).length,
    capsMismatch: p.capsAgree === false ? 1 : 0,
  };
  let kgPerM = null;
  const dens = (params.densities_g_cm3 || {})[opts.material];
  if (dens) {
    kgPerM = r6(area * dens * 1e-3); // mm² × g/cm³ × 1000 mm / 1e6 → kg/m
    if (opts.declaredKgPerM > 0) facts.kgPerMRelDiff = r6(rel(kgPerM, opts.declaredKgPerM));
  }
  return { facts, dimChecks, kgPerM };
}

async function evaluate(facts, rules) {
  const engine = new Engine([], { allowUndefinedFacts: false });
  for (const d of rules.doc.decisions) engine.addRule({ name: d.name, conditions: d.conditions, event: d.event });
  const { events } = await engine.run({ ...facts });
  const findings = events.map((e) => ({ severity: e.type, code: e.params.code, fact: e.params.fact, value: facts[e.params.fact] }))
    .sort((a, b) => a.code.localeCompare(b.code));
  const verdict = findings.some((f) => f.severity === 'fail') ? 'fail' : findings.length ? 'review' : 'pass';
  return { verdict, findings };
}

// one section: imp + built -> { verdict, findings, facts, dimChecks, kgPerM }
async function verifySection(imp, built, opts, rules = loadRules()) {
  const f = computeFacts(imp, built, { ...opts, params: rules.doc.params });
  const r = await evaluate(f.facts, rules);
  return { ...r, facts: f.facts, dimChecks: f.dimChecks, kgPerM: f.kgPerM, rulesSha256: rules.sha256 };
}

const worst = (verdicts) => VERDICTS[Math.max(0, ...verdicts.map((v) => VERDICTS.indexOf(v)))];

module.exports = { parseRules, loadRules, loadAssemblyRules, computeFacts, evaluate, verifySection, worst, RULES_FILE, ASSEMBLY_RULES_FILE };
