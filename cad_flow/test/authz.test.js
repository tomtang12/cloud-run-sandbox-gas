// AUTH_MODE=iam: the service verifies the caller's ID token itself. Cloud Run strips the signature from Authorization,
// drops that header for gcloud user tokens, and passes it on unchecked when X-Serverless-Authorization is present.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { signToken } = require('../tools/test-token.js');
const { identityOf, audiencesFor, testCerts } = require('../src/authz.js');

const ADMIN = 'owner@corp.example';
const refused = (headers, re = /./) => assert.rejects(identityOf(headers, 'iam'), (e) => e.status === 401 && e.code === 'E_UNAUTHENTICATED' && re.test(e.message));

test('a verified token names the caller, from X-Cad-Id-Token (first) or a fully signed Authorization', async () => {
  const t = signToken('Owner@Corp.example');
  assert.deepEqual(await identityOf({ 'x-cad-id-token': t }, 'iam'), { email: ADMIN, sub: '1234567890' });
  assert.equal((await identityOf({ authorization: `Bearer ${t}` }, 'iam')).email, ADMIN);
  assert.equal((await identityOf({ 'x-cad-id-token': t, authorization: `Bearer ${signToken('other@corp.example')}` }, 'iam')).email, ADMIN);
});

test('forged, altered, expired or foreign tokens are refused; unverified email is never used', async () => {
  const t = signToken(ADMIN); const [h, , s] = t.split('.');
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const body = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  for (const bad of [
    `${body({ alg: 'RS256' })}.${body({ email: ADMIN, sub: '1' })}.sig`, `${body({ alg: 'none' })}.${body({ email: ADMIN })}.`,
    `${h}.${body({ email: ADMIN, email_verified: true, sub: '1' })}.${s}`, signToken(ADMIN, {}, other),
    signToken(ADMIN, { iat: 1000, exp: 2000 }), signToken(ADMIN, { aud: 'https://evil.example' }), signToken(ADMIN, { iss: 'https://evil.example' }), 'x', 'a.b.c',
  ]) { await refused({ 'x-cad-id-token': bad }); await refused({ authorization: `Bearer ${bad}` }); }
  await refused({ 'x-cad-id-token': 'a.b.c', authorization: `Bearer ${t}` }); // no fallback after a bad token
  assert.deepEqual(await identityOf({ 'x-cad-id-token': signToken(ADMIN, { email_verified: false }) }, 'iam'), { email: null, sub: '1234567890' });
});

test('what Cloud Run forwards: stripped signature or no header -> 401 that says what to send', async () => {
  const stripped = signToken(ADMIN).replace(/[^.]+$/, 'SIGNATURE_REMOVED_BY_GOOGLE');
  await refused({ authorization: `Bearer ${stripped}` }, /X-Cad-Id-Token/);
  await refused({}, /X-Cad-Id-Token/);
  assert.equal((await identityOf({ authorization: `Bearer ${stripped}`, 'x-cad-id-token': signToken(ADMIN) }, 'iam')).email, ADMIN);
});

test('audience: own run.app URL (also behind a canary tag) and ID_TOKEN_AUDIENCES; a foreign Host adds nothing', async () => {
  const svc = 'https://cad-flow-x-de.a.run.app';
  const t = signToken('ci@p.iam.gserviceaccount.com', { aud: svc });
  for (const host of ['cad-flow-x-de.a.run.app', 'canary---cad-flow-x-de.a.run.app']) assert.ok((await identityOf({ host, 'x-cad-id-token': t }, 'iam')).email);
  await refused({ host: 'other-x-de.a.run.app', 'x-cad-id-token': t });
  assert.equal(audiencesFor({ host: 'evil.example' }, {}).length, 1);
  assert.ok(audiencesFor({}, { ID_TOKEN_AUDIENCES: 'a;b' }).includes('b'));
});

test('test keys are refused on a hosted runtime', () => {
  for (const k of ['K_SERVICE', 'FC_FUNCTION_NAME']) assert.throws(() => testCerts({ [k]: 'x', ID_TOKEN_TEST_CERTS: '{}' }), /只供測試/);
  assert.equal(testCerts({ K_SERVICE: 'x' }), null);
});

test('proxy: sends both headers; a 401 / 403 is reported at once instead of leaving the client waiting', async () => {
  const { proxyHandler, gcloudCommand } = await import('../src/mcp-stdio.mjs');
  let seen; let reply = { status: 401, body: '{"status":"error","error":{"code":"E_UNAUTHENTICATED","message":"no token"}}' };
  const srv = http.createServer((q, r) => { seen = q.headers; r.writeHead(reply.status); r.end(reply.body); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const h = proxyHandler({ CAD_FLOW_URL: `http://127.0.0.1:${srv.address().port}` }, { tokenFn: () => 'T' });
    const init = await h({ jsonrpc: '2.0', id: 5, method: 'initialize', params: {} });
    assert.deepEqual([seen.authorization, seen['x-cad-id-token']], ['Bearer T', 'T']);
    assert.equal(init.id, 5); assert.match(init.result.instructions, /HTTP 401: no token/);
    const call = await h({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: {} });
    assert.deepEqual([call.id, call.result.isError, call.result.structuredContent.error.code], [6, true, 'E_UNAUTHENTICATED']);
    reply = { status: 403, body: '<html>Forbidden</html>' };
    assert.match((await h({ jsonrpc: '2.0', id: 7, method: 'initialize' })).result.instructions, /HTTP 403/);
  } finally { await new Promise((r) => srv.close(r)); }
  const env = { PATH: 'C:\\bin', LOCALAPPDATA: 'C:\\L A' };
  assert.equal(gcloudCommand(env, { platform: 'linux' }), 'gcloud');
  assert.equal(gcloudCommand(env, { platform: 'win32', exists: (f) => f === path.join('C:\\bin', 'gcloud.cmd') }), 'gcloud.cmd');
  assert.match(gcloudCommand(env, { platform: 'win32', exists: (f) => f.includes('Cloud SDK') }), /^".*gcloud\.cmd"$/);
});
