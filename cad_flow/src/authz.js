// Who may do what, per company. Roles live in the company's own profile (companies/<id>/company.json):
//
//   member    run jobs, read jobs / artifacts / library / config
//   reviewer  + APPROVE / REJECT paused jobs
//   admin     + write the company's config (rules, flow, recipes, part settings)
//   platform  (PLATFORM_ADMINS env) every company + global config + company profiles
//
// AUTH_MODE
//   iam   Cloud Run with --no-allow-unauthenticated: Google has ALREADY verified the ID token before the request
//         reaches the container, so the identity is read from the token payload (email, else sub). Only safe behind
//         Cloud Run IAM — never expose an AUTH_MODE=iam container directly.
//   none  local dev / tests: no checks; the caller may name itself with the x-cad-user header.
'use strict';

const RANK = { member: 1, reviewer: 2, admin: 3 };
const forbidden = (m) => Object.assign(new Error(m), { code: 'E_FORBIDDEN', status: 403 });
const unauth = (m) => Object.assign(new Error(m), { code: 'E_UNAUTHENTICATED', status: 401 });

function identityOf(headers, mode) {
  if (mode === 'none') return { email: (headers['x-cad-user'] || 'dev@local').toLowerCase(), sub: null, dev: true };
  const m = /^Bearer\s+[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)/.exec(headers.authorization || '');
  if (!m) throw unauth('缺少 Bearer ID token');
  let p;
  try { p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { throw unauth('ID token 無法解析'); }
  if (!p.email && !p.sub) throw unauth('ID token 沒有 email / sub');
  return { email: p.email ? String(p.email).toLowerCase() : null, sub: p.sub ? String(p.sub) : null };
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

module.exports = { identityOf, createAuthz, RANK };
