#!/usr/bin/env bash
# One-time setup so .github/workflows/cad-flow-deploy.yml can deploy cad-flow to Cloud Run from GitHub Actions
# with Workload Identity Federation (no GCP key stored in GitHub). Safe to re-run: every step checks first.
#
#   Cloud Shell (has gcloud; gh optional):
#     PROJECT_ID=my-proj GH_REPO=owner/repo [REGION=asia-east1] [BUCKET=my-proj-cad-flow] \
#     [PLATFORM_ADMINS="ops@corp.com;qa-lead@corp.com"] bash cad_flow/setup-github-cloudrun.sh
#
# Creates
#   APIs        run, artifactregistry, storage, iam, iamcredentials, sts
#   bucket      gs://$BUCKET  uniform access, public access prevention (private)
#   runtime SA  cad-flow-runtime   roles/storage.objectUser on that bucket ONLY
#   registry    $REGION-docker.pkg.dev/$PROJECT_ID/cad-flow
#   deploy SA   gh-deployer        run.admin + run.invoker (project), artifactregistry.writer (that repo),
#                                  serviceAccountUser (runtime SA only), tokenCreator on itself (ID token for smoke)
#   WIF         pool/provider "github", trusts ONLY assertion.repository == $GH_REPO
# Then prints the GitHub secrets / variables and, when `gh` is logged in, sets them (+ the production environment).
set -euo pipefail

: "${PROJECT_ID:?set PROJECT_ID}"
: "${GH_REPO:?set GH_REPO=owner/repo}"
REGION=${REGION:-asia-east1}
BUCKET=${BUCKET:-${PROJECT_ID}-cad-flow}
POOL=${POOL:-github}
RUNTIME_SA="cad-flow-runtime@${PROJECT_ID}.iam.gserviceaccount.com"
DEPLOY_SA="gh-deployer@${PROJECT_ID}.iam.gserviceaccount.com"
[[ "$GH_REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { echo "GH_REPO must look like owner/repo" >&2; exit 2; }

g() { gcloud --project "$PROJECT_ID" --quiet "$@"; }
step() { printf '\n== %s\n' "$*"; }

step "project"
PROJECT_NUM=$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')
echo "$PROJECT_ID ($PROJECT_NUM), region $REGION, repo $GH_REPO"

step "APIs"
g services enable run.googleapis.com artifactregistry.googleapis.com storage.googleapis.com \
  iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com

step "bucket gs://$BUCKET"
if ! g storage buckets describe "gs://${BUCKET}" >/dev/null 2>&1; then
  # no lifecycle rule: jobs, caches, libraries and config must stay; claims are a few bytes each
  g storage buckets create "gs://${BUCKET}" --location "$REGION" --uniform-bucket-level-access --public-access-prevention
else echo "exists"; fi

step "service accounts"
for sa in cad-flow-runtime gh-deployer; do
  if ! g iam service-accounts describe "${sa}@${PROJECT_ID}.iam.gserviceaccount.com" >/dev/null 2>&1; then
    g iam service-accounts create "$sa" --display-name "$sa"
  else echo "$sa exists"; fi
done
g storage buckets add-iam-policy-binding "gs://${BUCKET}" --member "serviceAccount:${RUNTIME_SA}" --role roles/storage.objectUser >/dev/null

step "artifact registry"
if ! g artifacts repositories describe cad-flow --location "$REGION" >/dev/null 2>&1; then
  g artifacts repositories create cad-flow --repository-format docker --location "$REGION"
else echo "exists"; fi

step "deploy SA permissions"
for role in roles/run.admin roles/run.invoker; do
  g projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:${DEPLOY_SA}" --role "$role" --condition None >/dev/null
done
g artifacts repositories add-iam-policy-binding cad-flow --location "$REGION" --member "serviceAccount:${DEPLOY_SA}" --role roles/artifactregistry.writer >/dev/null
g iam service-accounts add-iam-policy-binding "$RUNTIME_SA" --member "serviceAccount:${DEPLOY_SA}" --role roles/iam.serviceAccountUser >/dev/null
g iam service-accounts add-iam-policy-binding "$DEPLOY_SA" --member "serviceAccount:${DEPLOY_SA}" --role roles/iam.serviceAccountTokenCreator >/dev/null

step "workload identity federation (only $GH_REPO)"
if ! g iam workload-identity-pools describe "$POOL" --location global >/dev/null 2>&1; then
  g iam workload-identity-pools create "$POOL" --location global --display-name "GitHub Actions"
else echo "pool exists"; fi
if ! g iam workload-identity-pools providers describe github --workload-identity-pool "$POOL" --location global >/dev/null 2>&1; then
  g iam workload-identity-pools providers create-oidc github --workload-identity-pool "$POOL" --location global \
    --issuer-uri https://token.actions.githubusercontent.com \
    --attribute-mapping google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref \
    --attribute-condition "assertion.repository=='${GH_REPO}'"
else echo "provider exists"; fi
g iam service-accounts add-iam-policy-binding "$DEPLOY_SA" --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/${PROJECT_NUM}/locations/global/workloadIdentityPools/${POOL}/attribute.repository/${GH_REPO}" >/dev/null

PROVIDER="projects/${PROJECT_NUM}/locations/global/workloadIdentityPools/${POOL}/providers/github"
step "GitHub settings for $GH_REPO"
cat <<EOF
  secret    GCP_WORKLOAD_IDENTITY_PROVIDER = ${PROVIDER}
  secret    GCP_DEPLOY_SA                  = ${DEPLOY_SA}
  variable  GCP_PROJECT_ID                 = ${PROJECT_ID}
  variable  GCP_REGION                     = ${REGION}
  variable  CAD_FLOW_BUCKET                = ${BUCKET}
  secret    CAD_PLATFORM_ADMINS            = ${PLATFORM_ADMINS:-<optional: emails separated by ;>}   (secret, not variable: Actions prints variables unmasked)
  environment production                   (Settings -> Environments; add Required reviewers if wanted)
EOF

if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  step "setting them with gh"
  gh secret set GCP_WORKLOAD_IDENTITY_PROVIDER -R "$GH_REPO" --body "$PROVIDER"
  gh secret set GCP_DEPLOY_SA -R "$GH_REPO" --body "$DEPLOY_SA"
  gh variable set GCP_PROJECT_ID -R "$GH_REPO" --body "$PROJECT_ID"
  gh variable set GCP_REGION -R "$GH_REPO" --body "$REGION"
  gh variable set CAD_FLOW_BUCKET -R "$GH_REPO" --body "$BUCKET"
  if [ -n "${PLATFORM_ADMINS:-}" ]; then
    gh secret set CAD_PLATFORM_ADMINS -R "$GH_REPO" --body "$PLATFORM_ADMINS"
    # older versions of this script stored it as a variable, which Actions prints unmasked
    gh variable delete CAD_PLATFORM_ADMINS -R "$GH_REPO" >/dev/null 2>&1 || true
  fi
  gh api -X PUT "repos/${GH_REPO}/environments/production" >/dev/null
  echo "done: secrets, variables and the production environment are set"
else
  echo
  echo "gh not available or not logged in: enter the values above in GitHub -> Settings -> Secrets and variables -> Actions"
fi

cat <<EOF

Next: deploy from GitHub (the first run creates the service; later runs go canary -> smoke -> 100 %)
  git tag cad-flow-v0.2.0 && git push origin cad-flow-v0.2.0
  # or Actions -> "cad-flow deploy" -> Run workflow (needs the workflow on the default branch)
Then, as a platform admin, create a company:
  URL=\$(gcloud run services describe cad-flow --region ${REGION} --project ${PROJECT_ID} --format 'value(status.url)')
  curl -X PUT -H "Authorization: Bearer \$(gcloud auth print-identity-token)" -H 'content-type: application/json' \\
    -d '{"name":"ACME","members":{"qa@acme.com":"reviewer"}}' \$URL/v1/companies/acme
EOF
