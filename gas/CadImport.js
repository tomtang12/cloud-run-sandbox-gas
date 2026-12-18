/**
 * CadImport.js - Google Workspace front end for the cad-flow Cloud Run service
 * ==============================================================================
 * Send DWG/DXF drawings from Google Drive to cad-flow (XState + JSCAD + json-rules-engine on Cloud Run), get back
 * the verification verdict, and approve / reject jobs that wait for review. Job state lives in GCS, so a job paused
 * today can be approved tomorrow from any Apps Script execution.
 *
 * Everything is per company: /v1/companies/<companyId>/... The caller is whoever the ID token names (the service
 * account of SERVICE_ACCOUNT_KEY, or the script owner); that identity needs a role in the company
 * (member to import, reviewer to APPROVE / REJECT), set by a platform admin with PUT /v1/companies/<id>.
 *
 * Script Properties:
 *   CAD_FLOW_URL         https://cad-flow-xxxxx.a.run.app (required)
 *   CAD_FLOW_COMPANY     default company id, e.g. "acme" (required unless passed in opts.companyId)
 *   SERVICE_ACCOUNT_KEY  optional; same as Auth.js (private service => ID token)
 * ==============================================================================
 */

function getCadFlowUrl_() {
  var url = PropertiesService.getScriptProperties().getProperty("CAD_FLOW_URL");
  if (!url) throw new Error("Script Property CAD_FLOW_URL is not set.");
  return url.replace(/\/+$/, "");
}

function cadCompany_(companyId) {
  var cid = companyId || PropertiesService.getScriptProperties().getProperty("CAD_FLOW_COMPANY");
  if (!cid) throw new Error("companyId missing: pass opts.companyId or set Script Property CAD_FLOW_COMPANY.");
  return "/v1/companies/" + encodeURIComponent(cid);
}

function cadFetch_(method, path, body) {
  var base = getCadFlowUrl_();
  var headers = CloudRunAuth_.getAuthHeaders_(base);
  // Cloud Run strips the signature from Authorization; cad-flow verifies this copy itself
  if (headers["Authorization"]) headers["X-Cad-Id-Token"] = headers["Authorization"].replace(/^Bearer /, "");
  var options = {
    method: method,
    contentType: "application/json",
    headers: headers,
    muteHttpExceptions: true
  };
  if (body) options.payload = JSON.stringify(body);
  var res = UrlFetchApp.fetch(base + path, options);
  var code = res.getResponseCode();
  var json;
  try { json = JSON.parse(res.getContentText()); } catch (e) { json = { status: "error", raw: res.getContentText().slice(0, 300) }; }
  return { code: code, body: json };
}

function jobIdFor_(name) {
  return (name.replace(/\.[^.]+$/, "").replace(/[^\w.()-]/g, "_") + "-" + Utilities.formatDate(new Date(), "UTC", "yyyyMMddHHmmss")).slice(0, 64);
}

function driveSource_(fileId) {
  var file = DriveApp.getFileById(fileId);
  return { name: file.getName(), base64: Utilities.base64Encode(file.getBlob().getBytes()) };
}

function summarize_(r, jobId) {
  var b = r.body || {};
  var parts = b.parts || {};
  var findings = {};
  Object.keys(parts).forEach(function (id) {
    var codes = (parts[id].findings || []).map(function (f) { return f.code; });
    if (parts[id].error) codes.push(parts[id].error.code);
    if (codes.length) findings[id] = codes;
  });
  return {
    http: r.code,
    jobId: b.jobId || jobId,
    mode: b.mode || null,
    status: b.status,
    verdict: b.verdict || null,
    counts: b.counts || null,
    findings: findings,
    assembly: ((b.assembly || {}).findings || []).map(function (f) { return f.code; }),
    error: b.error || null
  };
}

/**
 * Import ONE part drawing (mode "part") from Drive and verify it.
 * @param {string} fileId  Drive file id of a .dwg or .dxf
 * @param {number} lengthMm extrusion length in mm
 * @param {Object=} opts   { companyId, jobId, material, declaredKgPerM }
 * @return {Object} { http, jobId, status, verdict, findings, area_mm2, kgPerM, error }
 */
function cadImportFromDrive(fileId, lengthMm, opts) {
  opts = opts || {};
  var src = driveSource_(fileId);
  var job = { jobId: opts.jobId || jobIdFor_(src.name), material: opts.material || "AL6063-T5", length: lengthMm, sources: { section: src } };
  if (opts.declaredKgPerM) job.declared = { kgPerM: opts.declaredKgPerM };
  var r = cadFetch_("post", cadCompany_(opts.companyId) + "/jobs", job);
  var out = summarize_(r, job.jobId);
  var section = ((r.body || {}).parts || {}).section || {};
  out.area_mm2 = section.area_mm2 || null;
  out.kgPerM = section.kgPerM || null;
  console.log(JSON.stringify(out, null, 2));
  return out;
}

/**
 * Import an assembly: one sheet with many parts (assembly_single_dwg, one fileId) or many drawings of one product
 * (huge_assembly_multi_dwg, several fileIds).
 * @param {string|string[]} fileIds Drive file id(s)
 * @param {number} lengthMm  default extrusion length
 * @param {Object=} opts { companyId, jobId, assemblyCode, recipeId, material, bom: [{code, qty}], exclude: [...] }
 */
function cadImportAssemblyFromDrive(fileIds, lengthMm, opts) {
  opts = opts || {};
  var ids = [].concat(fileIds);
  var sources = {};
  ids.forEach(function (id, i) {
    var s = driveSource_(id);
    sources[ids.length === 1 ? "sheet" : s.name.replace(/\.[^.]+$/, "").replace(/[^\w-]/g, "_") + "_" + i] = s;
  });
  var job = {
    jobId: opts.jobId || jobIdFor_(opts.assemblyCode || DriveApp.getFileById(ids[0]).getName()),
    mode: ids.length === 1 ? "assembly_single_dwg" : "huge_assembly_multi_dwg",
    material: opts.material || "AL6063-T5",
    length: lengthMm,
    sources: sources
  };
  ["assemblyCode", "recipeId", "bom", "exclude", "declared", "checkInterference"].forEach(function (k) { if (opts[k] !== undefined) job[k] = opts[k]; });
  var out = summarize_(cadFetch_("post", cadCompany_(opts.companyId) + "/jobs", job), job.jobId);
  console.log(JSON.stringify(out, null, 2));
  return out;
}

/** Approve or reject a job waiting for review. decision = "APPROVE" | "REJECT". The reviewer is the token's identity. */
function cadReview(jobId, decision, note, companyId) {
  var r = cadFetch_("post", cadCompany_(companyId) + "/jobs/" + encodeURIComponent(jobId) + "/events", {
    type: decision || "APPROVE",
    note: (note ? note + " " : "") + "(apps-script: " + (Session.getActiveUser().getEmail() || "unknown") + ")"
  });
  console.log(r.code + " " + JSON.stringify(r.body));
  return r.body;
}

/** Current state + result of a job (state history comes from the GCS checkpoint). */
function cadJobStatus(jobId, companyId) {
  var r = cadFetch_("get", cadCompany_(companyId) + "/jobs/" + encodeURIComponent(jobId));
  console.log(JSON.stringify(r.body, null, 2));
  return r.body;
}

/** Effective configuration (rules thresholds, flow, recipe, per-part placement) for some part codes. */
function cadConfigResolve(codes, recipeId, companyId) {
  var r = cadFetch_("post", cadCompany_(companyId) + "/config/resolve", { codes: [].concat(codes || []), recipeId: recipeId || undefined });
  console.log(JSON.stringify(r.body, null, 2));
  return r.body;
}

/** Health check of the cad-flow service. /health, not /healthz: Cloud Run answers paths ending in "z" itself (404). */
function cadHealth() {
  var r = cadFetch_("get", "/health");
  console.log(r.code + " " + JSON.stringify(r.body));
  return r.body;
}
