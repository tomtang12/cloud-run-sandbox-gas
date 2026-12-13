// Operations: the ONE place that maps a caller + arguments to a permission check and a runtime call. The REST routes
// (server.mjs) and the MCP tools (mcp.js) are both thin adapters over these, so they cannot disagree on who may do what.
'use strict';
const { httpStatusFor } = require('./runner');
const { recipeFromDsd } = require('./dsd');

function createApi({ runtime, authz }) {
  const cfg = runtime.config;
  const scopeOf = (companyId) => companyId || 'global';
  const co = (id) => runtime.company(id); // validates the id

  return {
    async health() { return { ok: true, versions: runtime.versions, store: runtime.store.describe(), auth: authz.mode }; },

    // ---------------------------------------------------------------- company profile (members / roles)
    async getCompany(who, { companyId }) { co(companyId); await authz.check(who, companyId, 'member'); return (await co(companyId).getProfile()) || { companyId, name: null, members: {} }; },
    async putCompany(who, { companyId, profile }) { co(companyId); await authz.check(who, companyId, 'platform'); const r = await co(companyId).putProfile(profile); authz.forget(companyId); return r; },

    // ---------------------------------------------------------------- jobs
    async runJob(who, { companyId, job }) { co(companyId); await authz.check(who, companyId, 'member'); const r = await co(companyId).runJob(job); return { status: httpStatusFor(r), body: r }; },
    async getJob(who, { companyId, jobId }) { co(companyId); await authz.check(who, companyId, 'member'); return co(companyId).getJob(jobId); },
    async reviewJob(who, { companyId, jobId, type, note, allowDrift }) {
      co(companyId);
      await authz.check(who, companyId, 'reviewer');
      const r = await co(companyId).resumeJob(jobId, { type, by: who.email || (who.sub && `sub:${who.sub}`), note, allowDrift });
      return { status: httpStatusFor(r), body: r };
    },
    async getArtifact(who, { companyId, jobId, name }) { co(companyId); await authz.check(who, companyId, 'member'); return co(companyId).getArtifact(jobId, name); },

    // ---------------------------------------------------------------- library (what passed, per company)
    async listParts(who, { companyId }) { co(companyId); await authz.check(who, companyId, 'member'); return co(companyId).listParts(); },
    async getPart(who, { companyId, code }) { co(companyId); await authz.check(who, companyId, 'member'); return co(companyId).getPart(code); },
    async listAssemblies(who, { companyId }) { co(companyId); await authz.check(who, companyId, 'member'); return co(companyId).listAssemblies(); },
    async getAssembly(who, { companyId, code }) { co(companyId); await authz.check(who, companyId, 'member'); return co(companyId).getAssembly(code); },

    // ---------------------------------------------------------------- config (versioned; companyId omitted = global)
    async configList(who, { companyId, kind }) { if (companyId) co(companyId); await authz.check(who, companyId || null, 'member'); return { scope: scopeOf(companyId), kind, names: await cfg.list(scopeOf(companyId), kind) }; },
    async configGet(who, { companyId, kind, name }) { if (companyId) co(companyId); await authz.check(who, companyId || null, 'member'); return cfg.get(scopeOf(companyId), kind, name); },
    async configSet(who, { companyId, kind, name, doc, version, preview }) {
      if (companyId) co(companyId);
      await authz.check(who, companyId || null, preview ? 'member' : companyId ? 'admin' : 'platform');
      return cfg.set(scopeOf(companyId), kind, name, doc, version, { preview: !!preview });
    },
    async configDelete(who, { companyId, kind, name, version }) {
      if (companyId) co(companyId);
      await authz.check(who, companyId || null, companyId ? 'admin' : 'platform');
      return cfg.del(scopeOf(companyId), kind, name, version);
    },
    async configResolve(who, { companyId, recipeId, codes }) { co(companyId); await authz.check(who, companyId, 'member'); return cfg.resolve(companyId, { recipeId, codes: codes || [] }); },

    // dsd assembly (dsd_assembly_get resolved:true) -> recipe; preview shows the recipe, otherwise it is written with the lock
    async recipeFromDsd(who, { companyId, recipeId, dsd, profileMap, version, preview }) {
      co(companyId);
      await authz.check(who, companyId, preview ? 'member' : 'admin');
      const { recipe, skipped } = recipeFromDsd(dsd, { profileMap });
      const r = await cfg.set(companyId, 'recipe', recipeId, recipe, version, { preview: !!preview });
      return { ...r, recipe, skipped };
    },
  };
}

module.exports = { createApi };
