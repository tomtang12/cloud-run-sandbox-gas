#!/usr/bin/env bash
# Deploy cad-flow to Cloud Run with a private GCS bucket as the XState actor store.
#
#   PROJECT_ID=my-proj [REGION=asia-east1] [SERVICE=cad-flow] [BUCKET=my-proj-cad-flow] \
#   [CADCRAFT_PKG=/path/to/@getcadcraft/mcp | CADCRAFT_VERSION=0.13.0] bash cad_flow/deploy.sh
#   [PLATFORM_ADMINS="ops@corp.com;ci-deploy@proj.iam.gserviceaccount.com"]  (default: your gcloud account)
#
# The service runs AUTH_MODE=iam: cad-flow verifies the ID token in X-Cad-Id-Token, reads the email and checks the caller's
# role in companies/<id>/company.json. A platform admin creates each company first:
#   T=$(gcloud auth print-identity-token); curl -X PUT -H "Authorization: Bearer $T" -H "X-Cad-Id-Token: $T" -d '{"name":"ACME","members":{"qa@acme.com":"reviewer"}}' $URL/v1/companies/acme
#
# Creates (idempotent): the bucket (uniform access, public access prevention),
# a runtime service account with roles/storage.objectUser on that bucket ONLY, and a private Cloud Run service.
set -euo pipefail
cd "$(dirname "$0")"

PROJECT_ID=${PROJECT_ID:?set PROJECT_ID}
REGION=${REGION:-asia-east1}
SERVICE=${SERVICE:-cad-flow}
BUCKET=${BUCKET:-${PROJECT_ID}-cad-flow}
SA_NAME=${SA_NAME:-cad-flow-runtime}
SA="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com storage.googleapis.com --project "$PROJECT_ID"

if ! gcloud storage buckets describe "gs://${BUCKET}" --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://${BUCKET}" --project "$PROJECT_ID" --location "$REGION" \
    --uniform-bucket-level-access --public-access-prevention
fi

if ! gcloud iam service-accounts describe "$SA" --project "$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$SA_NAME" --project "$PROJECT_ID" --display-name "cad-flow runtime"
fi
gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" --member "serviceAccount:${SA}" --role roles/storage.objectUser >/dev/null

# DWG support: vendor the CadCraft engine into the image (not committed: 73 MB)
#   CADCRAFT_PKG set      -> copy that folder
#   otherwise             -> fetch @getcadcraft/mcp@${CADCRAFT_VERSION} (public npm, Apache-2.0) unless already vendored
CADCRAFT_VERSION=${CADCRAFT_VERSION:-0.13.0}
if [ -n "${CADCRAFT_PKG:-}" ]; then
  rm -rf vendor/cadcraft && cp -r "$CADCRAFT_PKG" vendor/cadcraft
elif [ ! -f vendor/cadcraft/cli/headless/cad.mjs ]; then
  npm pack "@getcadcraft/mcp@${CADCRAFT_VERSION}" --silent
  mkdir -p vendor/cadcraft && tar xzf getcadcraft-mcp-*.tgz -C vendor/cadcraft --strip-components 1 && rm -f getcadcraft-mcp-*.tgz
fi

gcloud run deploy "$SERVICE" --project "$PROJECT_ID" --region "$REGION" --source . \
  --service-account "$SA" \
  --cpu 2 --memory 2Gi --concurrency 4 --timeout 300 \
  --min-instances 0 --max-instances 10 --cpu-boost \
  --no-allow-unauthenticated \
  --set-env-vars "STORE_URL=gs://${BUCKET}/cad-flow,MAX_BODY_MB=32,AUTH_MODE=iam,CONFIG_TTL_MS=10000,PLATFORM_ADMINS=${PLATFORM_ADMINS:-$(gcloud config get-value account 2>/dev/null)}"

URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT_ID" --region "$REGION" --format 'value(status.url)')
echo "cad-flow: ${URL}"
echo "store:    gs://${BUCKET}/cad-flow"
echo "smoke:    curl -s -H \"Authorization: Bearer \$(gcloud auth print-identity-token)\" ${URL}/health   (not /healthz: Cloud Run reserves paths ending in z)"
