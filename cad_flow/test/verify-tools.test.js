// The two acceptance scripts in tools/, so they run in CI: every HTTP route x every role (with company isolation,
// the 413 limit and pause / restart / approve across two server processes), and every public function of
// gas/CadImport.js against a real server.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const run = (f) => spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', f)], { encoding: 'utf8', timeout: 240000 });
const haveCurl = spawnSync('curl', ['--version']).status === 0;

test('tools/verify-routes.mjs: 26 routes x 6 roles, isolation, limits, resume on another instance', () => {
  const r = run('verify-routes.mjs');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /26 x 6 roles = 156 requests, \d+ more checks, 0 failed/);
  assert.match(r.stdout, /ok +body over MAX_BODY_MB -> 413/);
});

test('tools/verify-gas.mjs: every public function of the Apps Script client', { skip: !haveCurl && 'curl not available' }, () => {
  const r = run('verify-gas.mjs');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /gas: 9 checks, 0 failed/);
});
