#!/usr/bin/env bash
# End-to-end smoke test of a running cad-flow service: every public function once, through HTTP and MCP.
# Used by .github/workflows/cad-flow-deploy.yml against the new Cloud Run revision, by cad-flow.yml against the
# Docker image, and by test/smoke-script.test.js against a local server.
#
#   BASE_URL=https://...   service (or canary tag) URL                             required
#   TOKEN=<id token>       Bearer token (AUTH_MODE=iam); empty = AUTH_MODE=none
#   COMPANY=gh-smoke       company created / used by the test (caller must be a platform admin in iam mode)
#   RUN_ID=<id>            makes job ids unique per run (same id + same input = cached result, also fine)
#   SMOKE_DWG=1            also import a real .dwg (needs CadCraft in the image); 0 = DXF only
#   EXPECT_PRIVATE=1       a request without a token must be refused by Cloud Run (401/403)
#   FIXTURES=dir           default: test/fixtures next to this script
#
# NOTE Cloud Run reserves URL paths ending in "z" (/healthz, /readyz, ...): Google answers them with its own 404
# before the request reaches the container. The health route on Cloud Run is /health.
set -euo pipefail

: "${BASE_URL:?BASE_URL is required}"
BASE_URL=${BASE_URL%/}
COMPANY=${COMPANY:-gh-smoke}
RUN_ID=${RUN_ID:-local}
SMOKE_DWG=${SMOKE_DWG:-1}
EXPECT_PRIVATE=${EXPECT_PRIVATE:-0}
HERE=$(cd "$(dirname "$0")" && pwd)
FIXTURES=${FIXTURES:-$HERE/../test/fixtures}
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

pass=0
ok()   { pass=$((pass + 1)); printf '  ok   %s\n' "$*"; }
fail() { printf '  FAIL %s\n' "$*" >&2; [ -s "$TMP/body" ] && { head -c 2000 "$TMP/body" >&2; echo >&2; }; exit 1; }

# req METHOD PATH [json-file] -> $CODE, body in $TMP/body
req() {
  local args=(-sS -o "$TMP/body" -w '%{http_code}' -X "$1")
  [ -n "${TOKEN:-}" ] && args+=(-H "Authorization: Bearer $TOKEN" -H "X-Cad-Id-Token: $TOKEN")
  [ -n "${3:-}" ] && args+=(-H 'content-type: application/json' --data-binary "@$3")
  CODE=$(curl "${args[@]}" "$BASE_URL$2") || CODE=000
}
# js 'expression over b (parsed body)' -> prints the value; non-zero exit when it is falsy
js() { node -e "const b=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const v=($1);if(!v)process.exit(1);if(v!==true)console.log(typeof v==='string'?v:JSON.stringify(v))" "$TMP/body"; }
expect() { [ "$CODE" = "$1" ] || fail "$2: HTTP $CODE (expected $1)"; }
b64() { node -e "process.stdout.write(require('fs').readFileSync(process.argv[1]).toString('base64'))" "$1"; }

echo "cad-flow smoke: $BASE_URL (company $COMPANY, run $RUN_ID, dwg $SMOKE_DWG)"

# 1. service is private (Cloud Run IAM refuses a request without a token before the app sees it)
if [ "$EXPECT_PRIVATE" = 1 ]; then
  CODE=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE_URL/health") || CODE=000
  case "$CODE" in 401|403) ok "private: no token -> $CODE";; *) fail "service answers without a token: HTTP $CODE";; esac
fi

# 2. health (reserved /healthz must not be what we depend on)
req GET /health; expect 200 "GET /health"
js 'b.ok === true' >/dev/null || fail "health not ok"
dwg=$(js 'b.dwg') || true
ok "GET /health: app $(js 'b.versions && b.versions.app' || echo '?'), dwg engine ${dwg:-?}"
if [ "$SMOKE_DWG" = 1 ] && [ "$dwg" != cadcraft ]; then fail "DWG engine missing in the image (dwg=$dwg)"; fi

# 2b. a token whose signature does not verify must never name the caller, even behind a valid Cloud Run token
if [ -n "${TOKEN:-}" ]; then
  FORGED="${TOKEN%.*}.AAAA"
  for H in "X-Cad-Id-Token: $FORGED" "Authorization: Bearer $FORGED"; do
    CODE=$(curl -sS -o "$TMP/body" -w '%{http_code}' -H "X-Serverless-Authorization: Bearer $TOKEN" -H "$H" "$BASE_URL/v1/config/flow") || CODE=000
    [ "$CODE" = 401 ] || fail "forged ${H%%:*} accepted: HTTP $CODE"
  done
  ok "forged ID token refused -> 401"
fi

# 3. company (platform admin)
printf '{"name":"Smoke test","members":{}}' > "$TMP/company.json"
req PUT "/v1/companies/$COMPANY" "$TMP/company.json"; expect 200 "PUT company"
req GET "/v1/companies/$COMPANY"; expect 200 "GET company"
js "b.companyId === '$COMPANY'" >/dev/null || fail "company id"
ok "company $COMPANY created / read"

# 4. import a DXF: must pass, with weight
job() { # job <jobId> <file> <kgPerM>
  printf '{"jobId":"%s","material":"AL6063-T5","length":1000,"declared":{"kgPerM":%s},"sources":{"section":{"name":"%s","base64":"%s"}}}' \
    "$1" "$3" "$(basename "$2")" "$(b64 "$2")" > "$TMP/job.json"
  req POST "/v1/companies/$COMPANY/jobs" "$TMP/job.json"
}
J1="smoke-dxf-$RUN_ID"
job "$J1" "$FIXTURES/K1.dxf" 0.707; expect 200 "POST job K1.dxf"
v=$(js 'b.verdict') || true; [ "$v" = pass ] || fail "K1.dxf verdict $v"
ok "job K1.dxf: pass, $(js 'b.parts.section.kgPerM') kg/m, area $(js 'b.parts.section.area_mm2.model') mm2"

# 5. import a real DWG through CadCraft
if [ "$SMOKE_DWG" = 1 ]; then
  J2="smoke-dwg-$RUN_ID"
  job "$J2" "$FIXTURES/K1.dwg" 0.707; expect 200 "POST job K1.dwg"
  v=$(js 'b.verdict') || true; [ "$v" = pass ] || fail "K1.dwg verdict $v"
  ok "job K1.dwg (CadCraft): pass, from $(js 'b.dwgs.section.from')"
fi

# 6. job state, artifacts
req GET "/v1/companies/$COMPANY/jobs/$J1"; expect 200 "GET job"
js "b.state.status === 'done'" >/dev/null || fail "job state not done"
ok "GET job: $(js 'b.state.history.map(h=>h.state).join(">")')"
CT=$(curl -sS -o "$TMP/svg" -w '%{content_type}' ${TOKEN:+-H "Authorization: Bearer $TOKEN" -H "X-Cad-Id-Token: $TOKEN"} "$BASE_URL/v1/companies/$COMPANY/jobs/$J1/artifacts/section.projection.svg") || CT=
case "$CT" in image/svg+xml*) grep -q '<svg' "$TMP/svg" && ok "artifact section.projection.svg ($(wc -c < "$TMP/svg") bytes)" || fail "svg body";; *) fail "artifact content-type '$CT'";; esac

# 7. library
req GET "/v1/companies/$COMPANY/parts"; expect 200 "GET parts"
js "b.parts.includes('K1')" >/dev/null || fail "K1 not in the part library"
req GET "/v1/companies/$COMPANY/parts/K1"; expect 200 "GET part K1"
ok "library: parts $(req GET "/v1/companies/$COMPANY/parts"; js 'b.parts.join(",")'), K1 latest $(req GET "/v1/companies/$COMPANY/parts/K1"; js 'b.latest.verdict')"
req GET "/v1/companies/$COMPANY/assemblies"; expect 200 "GET assemblies"
ok "assemblies list"

# 8. config: resolve, list, preview a part setting (no write)
printf '{"codes":["K1"]}' > "$TMP/resolve.json"
req POST "/v1/companies/$COMPANY/config/resolve" "$TMP/resolve.json"; expect 200 "config resolve"
ok "config resolve: configSetHash $(js 'b.configSetHash'), rules $(js 'b.versions.verifyRules')"
req GET "/v1/companies/$COMPANY/config/part"; expect 200 "config list"
printf '{"doc":{"rules":{"verify":{"decisions":{"V_AREA_DRIFT":{"type":"fail"}}}}},"version":"0"}' > "$TMP/part.json"
req PUT "/v1/companies/$COMPANY/config/part/K1?preview=1" "$TMP/part.json"; expect 200 "config preview"
js 'b.valid === true && b.preview === true' >/dev/null || fail "config preview not valid"
ok "config preview (nothing written)"

# 9. MCP over HTTP
mcp() { printf '{"jsonrpc":"2.0","id":1,"method":"%s","params":%s}' "$1" "$2" > "$TMP/mcp.json"; req POST /mcp "$TMP/mcp.json"; expect 200 "MCP $1"; }
mcp initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}'
ok "MCP initialize: $(js 'b.result.serverInfo.name + " " + b.result.serverInfo.version')"
mcp tools/list '{}'
n=$(js 'b.result.tools.length'); [ "$n" -ge 14 ] || fail "MCP tools/list: $n tools"
ok "MCP tools/list: $n tools"
mcp tools/call '{"name":"cadflow_app_info","arguments":{}}'
js '!b.result.isError' >/dev/null || fail "MCP cadflow_app_info error"
ok "MCP cadflow_app_info: auth $(js 'b.result.structuredContent.auth'), store $(js 'b.result.structuredContent.store')"
mcp tools/call "{\"name\":\"cadflow_parts_list\",\"arguments\":{\"companyId\":\"$COMPANY\"}}"
js "b.result.structuredContent.parts.includes('K1')" >/dev/null || fail "MCP cadflow_parts_list"
ok "MCP cadflow_parts_list: K1 present"

# 10. errors are mapped, not 500
req GET "/v1/companies/$COMPANY/jobs/does-not-exist"; expect 404 "unknown job"
req GET "/v1/companies/BAD%20ID/parts"; expect 400 "bad company id"
ok "errors: unknown job 404, bad company id 400"

echo "cad-flow smoke: all $pass checks passed"
