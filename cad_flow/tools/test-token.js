// Signed ID tokens for tests and the local verify tools: a throw-away RSA key made in this process. The public half goes
// into ID_TOKEN_TEST_CERTS, which servers started from this process inherit (authz.js refuses it on Cloud Run / FC).
'use strict';
const crypto = require('crypto');
const { GCLOUD_CLIENT_ID } = require('../src/authz.js');

const KID = 'cad-flow-test';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

process.env.ID_TOKEN_TEST_CERTS = JSON.stringify({ [KID]: publicKey.export({ type: 'spki', format: 'pem' }) });

function signToken(email, claims = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: 'https://accounts.google.com', aud: GCLOUD_CLIENT_ID, sub: '1234567890', email, email_verified: true, iat: now, exp: now + 3600, ...claims };
  const signed = `${b64u({ alg: 'RS256', kid: KID, typ: 'JWT' })}.${b64u(body)}`;
  return `${signed}.${crypto.sign('RSA-SHA256', Buffer.from(signed), key).toString('base64url')}`;
}
module.exports = { signToken };
