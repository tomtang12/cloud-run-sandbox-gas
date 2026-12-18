// Who may do what, per company. Roles live in the company's own profile (companies/<id>/company.json):
//
//   member    run jobs, read jobs / artifacts / library / config
//   reviewer  + APPROVE / REJECT paused jobs
//   admin     + write the company's config (rules, flow, recipes, part settings)
//   platform  (PLATFORM_ADMINS env) every company + global config + company profiles
//
// AUTH_MODE
//   iam   the caller is the Google ID token in X-Cad-Id-Token (else Authorization), and the service verifies it ITSELF:
//         signature, issuer, audience, expiry. What Cloud Run forwards cannot be trusted or relied on:
//         - it removes the signature from Authorization, and drops the header for `gcloud` user tokens;
//         - when X-Serverless-Authorization is present it checks only that one and passes Authorization on UNCHECKED.
//         ID_TOKEN_AUDIENCES adds accepted audiences (default: this service's *.run.app URL and the gcloud CLI).
//   none  local dev / tests: no checks; the caller may name itself with the x-cad-user header.
'use strict';

const RANK = { member: 1, reviewer: 2, admin: 3 };
const forbidden = (m) => Object.assign(new Error(m), { code: 'E_FORBIDDEN', status: 403 });
const unauth = (m) => Object.assign(new Error(m), { code: 'E_UNAUTHENTICATED', status: 401 });

// audience of `gcloud auth print-identity-token` for a user account
const GCLOUD_CLIENT_ID = '32555940559.apps.googleusercontent.com';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

let google = null;
async function googleCerts() {
  google = google || new (require('google-auth-library').OAuth2Client)();
  return (await google.getFederatedSignonCertsAsync()).certs; // cached by the library until they expire
}
// tests only: public keys of throw-away test tokens; never on a hosted runtime
function testCerts(env = process.env) {
  if (!env.ID_TOKEN_TEST_CERTS) return null;
  if (env.K_SERVICE || env.FC_FUNCTION_NAME) throw new Error('ID_TOKEN_TEST_CERTS 只供測試，不可用在正式環境');
  return JSON.parse(env.ID_TOKEN_TEST_CERTS);
}

// Cloud Run routes by Host, so on *.run.app it names this service; a tagged URL is https://<tag>---<service host>
function audiencesFor(headers, env = process.env) {
  const out = [GCLOUD_CLIENT_ID, ...(env.ID_TOKEN_AUDIENCES || '').split(/[;,\s]+/).filter(Boolean)];
  const host = String(headers.host || '').toLowerCase();
  if (/^[a-z0-9.-]+\.run\.app$/.test(host)) out.push(`https://${host}`, `https://${host.replace(/^.*?---/, '')}`);
  return out;
}

async function identityOf(headers, mode) {
  if (mode === 'none') return { email: (headers['x-cad-user'] || 'dev@local').toLowerCase(), sub: null, dev: true };
  const token = headers['x-cad-id-token'] || (/^Bearer\s+(\S+)$/i.exec(headers.authorization || '') || [])[1];
  if (!token) throw unauth('缺少 ID token：請在 X-Cad-Id-Token 標頭放入 Google ID token');
  let certs;
  try { certs = testCerts() || await googleCerts(); } catch (e) {
    throw Object.assign(new Error(`無法取得 Google 公鑰：${e.message}`), { code: 'E_AUTH_UNAVAILABLE', status: 503, retryable: true });
  }
  let p;
  try {
    const { OAuth2Client } = require('google-auth-library');
    p = (await new OAuth2Client().verifySignedJwtWithCertsAsync(token, certs, audiencesFor(headers), ISSUERS)).getPayload();
  } catch {
    throw unauth(headers['x-cad-id-token'] ? 'ID token 驗證失敗（簽章、audience 或期限）' : 'ID token 驗證失敗：Cloud Run 會移除 Authorization 的簽章，請另外用 X-Cad-Id-Token 標頭送出同一個 ID token');
  }
  const email = p.email && p.email_verified === true ? String(p.email).toLowerCase() : null;
  if (!email && !p.sub) throw unauth('ID token 沒有 email / sub');
  return { email, sub: p.sub ? String(p.sub) : null };
}

function createAuthz({ mode = 'none', platformAdmins = [], runtime, ttlMs = 10000, now = Date.now }) {
  const admins = platformAdmins.map((s) => s.trim().toLowerCase()).filter(Boolean);
  const cache = new Map();
  async function profile(cid) {
    const c = cache.get(cid);
    if (c && now() - c.at < ttlMs) return c.p;
    const p = await runtime.company(cid).getProfile();
    cache.set(cid, { at: now(), p });
    return p;
  }
  const isPlatform = (who) => !!(who.email && admins.includes(who.email));

  // role: member | reviewer | admin | platform. companyId null = global (platform only, reads open to any caller)
  async function check(who, companyId, role) {
    if (mode === 'none' || isPlatform(who)) return;
    if (role === 'platform') throw forbidden('需要平台管理員（PLATFORM_ADMINS）');
    if (!companyId) { if (role === 'member') return; throw forbidden('全域設定只有平台管理員可修改'); }
    const p = await profile(companyId);
    const r = p && p.members && ((who.email && p.members[who.email]) || (who.sub && p.members[`sub:${who.sub}`]));
    if (!r || RANK[r] < RANK[role]) throw forbidden(`沒有 ${companyId} 的 ${role} 權限`);
  }
  return { mode, check, isPlatform, forget: (cid) => cache.delete(cid) };
}

module.exports = { identityOf, audiencesFor, testCerts, createAuthz, RANK, GCLOUD_CLIENT_ID };
