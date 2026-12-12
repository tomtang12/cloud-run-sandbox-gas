/**
 * CadImport.js - Google Workspace front end for the cad-flow Cloud Run service
 * ==============================================================================
 * Send a DWG/DXF profile drawing from Google Drive to cad-flow (XState + JSCAD + json-rules-engine on Cloud Run),
 * get back the verification verdict, and approve / reject jobs that wait for review. Job state lives in GCS, so a
 * job paused today can be approved tomorrow from any Apps Script execution.
 *
 * Script Properties:
 *   CAD_FLOW_URL         https://cad-flow-xxxxx.a.run.app (required)
 *   SERVICE_ACCOUNT_KEY  optional; same as Auth.js (private service => ID token)
 * ==============================================================================
 */

function getCadFlowUrl_() {
  var url = PropertiesService.getScriptProperties().getProperty("CAD_FLOW_URL");
  if (!url) throw new Error("Script Property CAD_FLOW_URL is not set.");
  return url.replace(/\/+$/, "");
}

function cadFetch_(method, path, body) {
  var base = getCadFlowUrl_();
  var options = {
    method: method,
    headers: CloudRunAuth_.getAuthHeaders_(base),
    muteHttpExceptions: true
  };
  if (body) options.payload = JSON.stringify(body);
  var res = UrlFetchApp.fetch(base + path, options);
  var code = res.getResponseCode();
  var json;
  try { json = JSON.parse(res.getContentText()); } catch (e) { json = { status: "error", raw: res.getContentText().slice(0, 300) }; }
  return { code: code, body: json };
}

/**
 * Import one drawing from Drive and verify it.
 * @param {string} fileId  Drive file id of a .dwg or .dxf
 * @param {number} lengthMm extrusion length in mm
 * @param {Object=} opts   { jobId, material, declaredKgPerM }
 * @return {Object} { http, status, verdict, findings }
 */
function cadImportFromDrive(fileId, lengthMm, opts) {
  opts = opts || {};
  var file = DriveApp.getFileById(fileId);
  var name = file.getName();
  var job = {
    jobId: opts.jobId || (name.replace(/\.[^.]+$/, "").replace(/[^\w.()-]/g, "_") + "-" + Utilities.formatDate(new Date(), "UTC", "yyyyMMddHHmmss")).slice(0, 64),
    material: opts.material || "AL6063-T5",
    length: lengthMm,
    sources: { section: { name: name, base64: Utilities.base64Encode(file.getBlob().getBytes()) } }
  };
  if (opts.declaredKgPerM) job.declared = { kgPerM: opts.declaredKgPerM };
  var r = cadFetch_("post", "/v1/jobs", job);
  var section = (r.body.sections || {}).section || {};
  var out = {
    http: r.code,
    jobId: r.body.jobId || job.jobId,
    status: r.body.status,
    verdict: r.body.verdict || null,
    findings: (section.findings || []).map(function (f) { return f.code; }),
    area_mm2: section.area_mm2 || null,
    kgPerM: section.kgPerM || null,
    error: r.body.error || null
  };
  console.log(JSON.stringify(out, null, 2));
  return out;
}

/** Approve or reject a job waiting for review. decision = "APPROVE" | "REJECT" */
function cadReview(jobId, decision, note) {
  var r = cadFetch_("post", "/v1/jobs/" + encodeURIComponent(jobId) + "/events", {
    type: decision || "APPROVE",
    by: Session.getActiveUser().getEmail() || "apps-script",
    note: note || null
  });
  console.log(r.code + " " + JSON.stringify(r.body));
  return r.body;
}

/** Current state + result of a job (state history comes from the GCS checkpoint). */
function cadJobStatus(jobId) {
  var r = cadFetch_("get", "/v1/jobs/" + encodeURIComponent(jobId));
  console.log(JSON.stringify(r.body, null, 2));
  return r.body;
}

/** Health check of the cad-flow service. */
function cadHealth() {
  var r = cadFetch_("get", "/healthz");
  console.log(r.code + " " + JSON.stringify(r.body));
  return r.body;
}
