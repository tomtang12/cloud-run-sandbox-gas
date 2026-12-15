// setup-github-cloudrun.sh against stub gcloud / gh on PATH: what it creates on a fresh project, that a re-run
// creates nothing, that WIF trusts only the given repo, and that GitHub secrets / variables are set when gh is
// logged in. No network, no real GCP. Skipped where bash is not available.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'setup-github-cloudrun.sh');
const bash = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' });
const haveBash = bash.status === 0 && bash.stdout.trim() === 'ok';

function stubs({ exists, ghLoggedIn = true, gh = true }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadflow-setup-'));
  const log = path.join(dir, 'calls.log');
  // describe succeeds only when "exists"; projects describe always answers with a project number
  fs.writeFileSync(path.join(dir, 'gcloud'), `#!/usr/bin/env bash
echo "gcloud $*" >> "${log.replace(/\\/g, '/')}"
case "$*" in
  *"projects describe"*) echo 123456789; exit 0;;
  *" describe "*) ${exists ? 'exit 0' : 'exit 1'};;
esac
exit 0
`, { mode: 0o755 });
  if (gh) fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env bash
echo "gh $*" >> "${log.replace(/\\/g, '/')}"
[ "$1 $2" = "auth status" ] && exit ${ghLoggedIn ? 0 : 1}
exit 0
`, { mode: 0o755 });
  return { dir, log };
}

function run(env, st) {
  const sep = process.platform === 'win32' ? ';' : ':';
  // put the stubs first; bash on Windows converts the PATH it inherits
  const r = spawnSync('bash', [SCRIPT.replace(/\\/g, '/')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${st.dir}${sep}${process.env.PATH}`, ...env },
  });
  const calls = fs.existsSync(st.log) ? fs.readFileSync(st.log, 'utf8').trim().split('\n') : [];
  return { ...r, calls };
}

const ENV = { PROJECT_ID: 'my-proj', GH_REPO: 'tomtang12/cloud-run-sandbox-gas', REGION: 'asia-east1' };
const opts = { skip: !haveBash && 'bash not available' };

test('fresh project: creates bucket, both SAs, registry, WIF pool + provider; least-privilege bindings; gh sets everything', opts, () => {
  const st = stubs({ exists: false });
  const r = run(ENV, st);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const has = (re) => r.calls.some((c) => re.test(c));
  for (const re of [
    /services enable .*iamcredentials\.googleapis\.com .*sts\.googleapis\.com/,
    /storage buckets create gs:\/\/my-proj-cad-flow --location asia-east1 --uniform-bucket-level-access --public-access-prevention/,
    /iam service-accounts create cad-flow-runtime/,
    /iam service-accounts create gh-deployer/,
    /artifacts repositories create cad-flow --repository-format docker --location asia-east1/,
    /iam workload-identity-pools create github --location global/,
    /providers create-oidc github .*--issuer-uri https:\/\/token\.actions\.githubusercontent\.com/,
  ]) assert.ok(has(re), `missing: ${re}\n${r.calls.join('\n')}`);
  // WIF trusts only this repository, and only this repository may impersonate the deploy SA
  assert.ok(has(/--attribute-condition assertion\.repository=='tomtang12\/cloud-run-sandbox-gas'/));
  assert.ok(has(/add-iam-policy-binding gh-deployer@my-proj\.iam\.gserviceaccount\.com --role roles\/iam\.workloadIdentityUser --member principalSet:\/\/iam\.googleapis\.com\/projects\/123456789\/locations\/global\/workloadIdentityPools\/github\/attribute\.repository\/tomtang12\/cloud-run-sandbox-gas/));
  // runtime SA: the bucket only; deploy SA: may act as the runtime SA only, push to the one registry
  assert.ok(has(/storage buckets add-iam-policy-binding gs:\/\/my-proj-cad-flow --member serviceAccount:cad-flow-runtime@my-proj\.iam\.gserviceaccount\.com --role roles\/storage\.objectUser/));
  assert.ok(has(/service-accounts add-iam-policy-binding cad-flow-runtime@my-proj\.iam\.gserviceaccount\.com --member serviceAccount:gh-deployer@my-proj\.iam\.gserviceaccount\.com --role roles\/iam\.serviceAccountUser/));
  assert.ok(has(/artifacts repositories add-iam-policy-binding cad-flow .*roles\/artifactregistry\.writer/));
  assert.ok(!has(/roles\/(owner|editor)\b/), 'no basic roles');
  assert.ok(!has(/service-accounts keys create/), 'no service account keys');
  assert.ok(!has(/lifecycle/), 'no lifecycle rule that could delete job data');
  // GitHub side
  assert.ok(has(/^gh secret set GCP_WORKLOAD_IDENTITY_PROVIDER -R tomtang12\/cloud-run-sandbox-gas --body projects\/123456789\/locations\/global\/workloadIdentityPools\/github\/providers\/github$/));
  assert.ok(has(/^gh secret set GCP_DEPLOY_SA -R \S+ --body gh-deployer@my-proj\.iam\.gserviceaccount\.com$/));
  assert.ok(has(/^gh variable set GCP_PROJECT_ID -R \S+ --body my-proj$/));
  assert.ok(has(/^gh api -X PUT repos\/tomtang12\/cloud-run-sandbox-gas\/environments\/production$/));
  assert.ok(!has(/CAD_PLATFORM_ADMINS/), 'optional variable only when given');
});

test('re-run on an existing setup creates nothing (idempotent); bindings are re-applied', opts, () => {
  const st = stubs({ exists: true });
  const r = run({ ...ENV, PLATFORM_ADMINS: 'ops@corp.example;qa@corp.example' }, st);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.some((c) => / create( |-oidc )/.test(c)), r.calls.filter((c) => /create/.test(c)).join('\n'));
  assert.ok(r.calls.some((c) => /roles\/iam\.workloadIdentityUser/.test(c)));
  // a secret, not a variable: the deploy log of a public repo prints variables unmasked; an old variable is removed
  assert.ok(r.calls.some((c) => c === 'gh secret set CAD_PLATFORM_ADMINS -R tomtang12/cloud-run-sandbox-gas --body ops@corp.example;qa@corp.example'));
  assert.ok(r.calls.some((c) => c === 'gh variable delete CAD_PLATFORM_ADMINS -R tomtang12/cloud-run-sandbox-gas'));
  assert.ok(!r.calls.some((c) => /^gh variable set CAD_PLATFORM_ADMINS/.test(c)));
});

test('without a logged-in gh it only prints the values to enter by hand', opts, () => {
  const st = stubs({ exists: true, ghLoggedIn: false });
  const r = run(ENV, st);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.some((c) => /^gh (secret|variable|api)/.test(c)));
  assert.match(r.stdout, /secret {4}GCP_WORKLOAD_IDENTITY_PROVIDER = projects\/123456789\/locations\/global\/workloadIdentityPools\/github\/providers\/github/);
  assert.match(r.stdout, /Settings -> Secrets and variables -> Actions/);
});

test('refuses to run without PROJECT_ID / with a malformed GH_REPO, before touching gcloud', opts, () => {
  let st = stubs({ exists: false });
  let r = run({ PROJECT_ID: '', GH_REPO: 'a/b' }, st);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /PROJECT_ID/);
  st = stubs({ exists: false });
  r = run({ PROJECT_ID: 'p', GH_REPO: 'not a repo; rm -rf /' }, st);
  assert.equal(r.status, 2);
  assert.deepEqual(r.calls, []);
});
