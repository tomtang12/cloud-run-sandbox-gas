// .github/workflows/cad-flow-deploy.yml, Cloud Run job (google-github-actions/deploy-cloudrun@v3):
// the step order and inputs are checked as text, and the job's own shell steps run for real against a stub gcloud:
// first deploy vs. existing service (no_traffic / canary tag), canary URL, traffic moved to exactly the new revision.
// No network, no GCP. Shell steps are skipped where bash is not available.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WF = path.resolve(__dirname, '..', '..', '.github', 'workflows', 'cad-flow-deploy.yml');
const text = fs.readFileSync(WF, 'utf8').replace(/\r\n/g, '\n');
const haveBash = (() => { const r = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' }); return r.status === 0 && r.stdout.trim() === 'ok'; })();

// the cloudrun job's text, and its steps split on "      - " (6-space step indent)
const cloudrun = text.slice(text.indexOf('\n  cloudrun:\n'), text.indexOf('\n  fc:\n'));
const steps = cloudrun.split('\n      - ').slice(1).map((s) => '- ' + s);
const step = (re) => { const s = steps.find((x) => re.test(x)); assert.ok(s, `step ${re}`); return s; };
const at = (re) => steps.findIndex((x) => re.test(x));
// the "run: |" block of a step, dedented
function runBlock(s) {
  const lines = s.split('\n');
  const i = lines.findIndex((l) => /^\s+run: \|/.test(l));
  if (i < 0) return s.match(/^\s+run: (.+)$/m)[1];
  const body = lines.slice(i + 1).filter((l) => l.trim() !== '');
  const ind = Math.min(...body.map((l) => l.match(/^ */)[0].length));
  return body.map((l) => l.slice(ind)).join('\n') + '\n';
}

test('cloudrun job: WIF auth@v3, deploy-cloudrun@v3 with the right inputs, no keys, private service', () => {
  assert.match(text, /id-token: write/);
  assert.doesNotMatch(text, /credentials_json/, 'no service-account key in GitHub');
  assert.equal((cloudrun.match(/google-github-actions\/auth@v3/g) || []).length, 2, 'deploy auth + ID-token auth');
  assert.match(cloudrun, /google-github-actions\/setup-gcloud@v3/);
  assert.doesNotMatch(cloudrun, /@v2\b/);

  const dep = step(/uses: google-github-actions\/deploy-cloudrun@v3/);
  assert.equal((cloudrun.match(/deploy-cloudrun@/g) || []).length, 1, 'the action is used once: it always runs `run deploy`');
  for (const k of ['service: ${{ env.SERVICE }}', 'project_id: ${{ env.PROJECT_ID }}', 'region: ${{ env.REGION }}',
    'image: ${{ env.IMAGE }}', 'no_traffic: ${{ steps.first.outputs.no_traffic }}', 'tag: ${{ steps.first.outputs.tag }}',
    'suffix: ${{ env.SUFFIX }}', 'env_vars_update_strategy: merge']) assert.ok(dep.includes(k), k);
  for (const v of ['STORE_URL=gs://${{ env.BUCKET }}/cad-flow', 'AUTH_MODE=iam', 'MAX_BODY_MB=32',
    'PLATFORM_ADMINS=${{ secrets.GCP_DEPLOY_SA }};${{ secrets.CAD_PLATFORM_ADMINS }}']) assert.ok(dep.includes(v), v);
  // people's addresses only from secrets: the repo is public and Actions prints variable values in the log
  assert.doesNotMatch(text, /\$\{\{\s*vars\.CAD_PLATFORM_ADMINS\s*\}\}/);
  assert.match(step(/must be a secret, not a variable/), /if: vars\.CAD_PLATFORM_ADMINS != ''/);
  // no action still on the deprecated Node 20 runtime
  assert.doesNotMatch(text, /actions\/(checkout|setup-node)@v4/);
  assert.doesNotMatch(dep, /^\s+timeout:/m, 'the action timeout input is gcloud --timeout: it is set once, in flags');
  assert.match(dep, /--service-account=cad-flow-runtime@/);
  assert.match(dep, /--timeout=300/);
  assert.doesNotMatch(cloudrun.replace(/#.*$/gm, ''), /allow-unauthenticated/, 'new services stay private; never toggled by CI');
  assert.doesNotMatch(cloudrun.replace(/#.*$/gm, ''), /revision_traffic|tag_traffic/);
});

test('cloudrun job: build -> first? -> deploy -> URLs -> ID token -> smoke -> traffic, traffic only after the smoke test', () => {
  const order = [/Build and push image/, /id: first/, /deploy-cloudrun@v3/, /Resolve URLs/, /id: idtok/, /Smoke test/, /Shift 100 %/].map(at);
  assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  const shift = step(/Shift 100 %/);
  assert.match(shift, /if: env.FIRST_DEPLOY == '0'/);
  assert.match(shift, /--to-revisions "\$\{SERVICE\}-\$\{SUFFIX\}=100"/, 'exactly the smoke-tested revision, not LATEST');
  const smoke = step(/Smoke test/);
  assert.match(smoke, /BASE_URL="\$CANARY_URL"/);
  assert.match(smoke, /SMOKE_DWG=1 EXPECT_PRIVATE=1 bash cad_flow\/tools\/smoke\.sh/);
  assert.match(smoke, /TOKEN: \$\{\{ steps\.idtok\.outputs\.id_token \}\}/);
});

function stub(exists) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadflow-wf-'));
  const fwd = (p) => p.replace(/\\/g, '/');
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(path.join(dir, 'gcloud'), `#!/usr/bin/env bash
echo "gcloud $*" >> "${fwd(log)}"
case "$*" in
  *"services describe"*"--format"*) echo "https://cad-flow-abc123-de.a.run.app"; exit 0;;
  *"services describe"*) ${exists ? 'exit 0' : 'exit 1'};;
esac
exit 0
`, { mode: 0o755 });
  const env = path.join(dir, 'env'); const out = path.join(dir, 'out');
  fs.writeFileSync(env, ''); fs.writeFileSync(out, '');
  const sh = (script, extra = {}) => {
    // stubs first on PATH; bash on Windows converts the PATH it inherits
    const r = spawnSync('bash', ['-ec', script], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, SERVICE: 'cad-flow', PROJECT_ID: 'p1', REGION: 'asia-east1', GITHUB_RUN_NUMBER: '7', GITHUB_RUN_ATTEMPT: '2',
        GITHUB_SHA: 'abcdef1234567', GITHUB_ENV: fwd(env), GITHUB_OUTPUT: fwd(out), ...extra },
    });
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  const kv = (f) => Object.fromEntries(fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { sh, env: () => kv(env), out: () => kv(out), calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

test('shell steps, existing service: canary revision with no traffic, canary URL, traffic to exactly that revision', { skip: !haveBash && 'bash not available' }, () => {
  const s = stub(true);
  s.sh(runBlock(step(/id: first/)));
  assert.deepEqual(s.out(), { no_traffic: 'true', tag: 'canary' });
  assert.deepEqual(s.env(), { SUFFIX: 'r7-2-abcdef1', FIRST_DEPLOY: '0' });
  s.sh(runBlock(step(/Resolve URLs/)).replace(/\$\{\{[^}]+\}\}/g, ''), s.env());
  assert.equal(s.env().SVC_URL, 'https://cad-flow-abc123-de.a.run.app');
  assert.equal(s.env().CANARY_URL, 'https://canary---cad-flow-abc123-de.a.run.app');
  s.sh(runBlock(step(/Shift 100 %/)), s.env());
  assert.match(s.calls(), /gcloud run services update-traffic cad-flow --project p1 --region asia-east1 --to-revisions cad-flow-r7-2-abcdef1=100/);
});

test('shell steps, first deploy: straight to 100 %, no tag, smoke test against the service URL', { skip: !haveBash && 'bash not available' }, () => {
  const s = stub(false);
  s.sh(runBlock(step(/id: first/)));
  assert.deepEqual(s.out(), { no_traffic: 'false', tag: '' });
  assert.equal(s.env().FIRST_DEPLOY, '1');
  s.sh(runBlock(step(/Resolve URLs/)).replace(/\$\{\{[^}]+\}\}/g, ''), s.env());
  assert.equal(s.env().CANARY_URL, s.env().SVC_URL);
  assert.doesNotMatch(s.calls(), /update-traffic/);
});
