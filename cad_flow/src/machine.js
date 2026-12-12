// Flow tier: XState v5 machine for ONE import job (one or more DWG/DXF sections -> JSCAD -> verified 2D).
//
//   importing  ── 1 child actor per job.sources key (DWG→DXF + section import), all done ──▶
//   modeling   ── 1 child actor per section (JSCAD extrude + project back to 2D), all done ──▶
//   verifying  ── json-rules-engine over every section ─┬ fail   ─▶ failed (E_VERIFY_FAILED)
//                                                       ├ review ─▶ awaitingReview ─ APPROVE ─▶ persisting
//                                                       │                         └ REJECT  ─▶ rejected
//                                                       └ pass   ─▶ persisting
//   persisting ─ retryable store error ─▶ retryWait ─(backoff)─▶ persisting       ─▶ done
//
// The machine decides WHAT happens next; the actors (src/actors.js or test doubles) do the work. Only `persisting`
// writes artifacts. `awaitingReview` is tagged 'paused': the runner persists the snapshot to the store (GCS on Cloud
// Run) and stops, so any instance can resume it later with APPROVE / REJECT.
'use strict';
const { setup, assign, enqueueActions, fromPromise } = require('xstate');

const notProvided = (name) => fromPromise(async () => { throw Object.assign(new Error(`actor ${name} not provided`), { code: 'E_ACTOR_MISSING' }); });

const toError = (e) => ({
  code: (e && e.code) || 'E_INTERNAL',
  message: (e && e.message) || String(e),
  retryable: !!(e && e.retryable),
  details: (e && e.details) || null,
});

// per-section summary shared by the final output and the paused (awaitingReview) response
function sectionSummary(context) {
  if (!context.verification) return null;
  return Object.fromEntries(Object.entries(context.verification.sections).map(([k, s]) => {
    const imp = context.imports[k], mod = context.models[k];
    return [k, {
      label: imp.label, from: imp.source.from, verdict: s.verdict, findings: s.findings, facts: s.facts, kgPerM: s.kgPerM,
      area_mm2: { drawing: imp.area.exact_mm2, model: mod.projection.area_mm2 },
      size: { drawing: imp.size, model: { width: mod.projection.width, height: mod.projection.height } },
      volume_mm3: mod.model.volume_mm3,
    }];
  }));
}

const childId = (event, prefix) => event.type.slice(prefix.length);

const cadImportMachine = setup({
  actors: {
    importSource: notProvided('importSource'),
    buildModel: notProvided('buildModel'),
    verifyAll: notProvided('verifyAll'),
    persistArtifacts: notProvided('persistArtifacts'),
  },
  guards: {
    allChildrenDone: ({ context }) => context.pending.length === 0,
    verdictFail: ({ event }) => event.output.verdict === 'fail',
    verdictReview: ({ event }) => event.output.verdict === 'review',
    canRetry: ({ context, event }) => !!(event.error && event.error.retryable) && context.retries < context.retry.max,
  },
  delays: {
    backoff: ({ context }) => Math.min(context.retry.capMs, context.retry.baseMs * 2 ** (context.retries - 1)),
  },
  actions: {
    fail: assign({ error: ({ event }) => toError(event.error) }),
  },
}).createMachine({
  id: 'cadImport',
  context: ({ input }) => ({
    job: input.job,
    retry: { max: 3, baseMs: 200, capMs: 5000, ...(input.retry || {}) },
    pending: [],
    imports: {},
    models: {},
    verification: null,
    review: null,
    artifacts: null,
    retries: 0,
    error: null,
    status: null,
  }),
  initial: 'importing',
  states: {
    // dynamic actors: one child per source key, all running at once
    importing: {
      entry: enqueueActions(({ context, enqueue }) => {
        const ks = Object.keys(context.job.sources).sort();
        enqueue.assign({ pending: ks.map((k) => `import:${k}`), imports: {} });
        for (const k of ks) enqueue.spawnChild('importSource', { id: `import:${k}`, input: { key: k, source: context.job.sources[k] } });
      }),
      on: {
        'xstate.done.actor.*': {
          actions: assign(({ context, event }) => {
            const id = childId(event, 'xstate.done.actor.');
            return { pending: context.pending.filter((p) => p !== id), imports: { ...context.imports, [id.slice('import:'.length)]: event.output } };
          }),
        },
        'xstate.error.actor.*': { target: 'failed', actions: 'fail' },
      },
      always: {
        guard: 'allChildrenDone',
        target: 'modeling',
        // drop the drawing bytes from the context: the persisted snapshot keeps only names + hashes
        actions: assign({ job: ({ context }) => ({ ...context.job, sources: Object.fromEntries(Object.entries(context.imports).map(([k, v]) => [k, { name: v.source.name, sha256: v.source.sha256, from: v.source.from }])) }) }),
      },
    },

    // dynamic actors: one JSCAD model per imported section
    modeling: {
      entry: enqueueActions(({ context, enqueue }) => {
        const ks = Object.keys(context.imports).sort();
        enqueue.assign({ pending: ks.map((k) => `model:${k}`), models: {} });
        for (const k of ks) enqueue.spawnChild('buildModel', { id: `model:${k}`, input: { key: k, section: context.imports[k].section, length: context.job.length } });
      }),
      on: {
        'xstate.done.actor.*': {
          actions: assign(({ context, event }) => {
            const id = childId(event, 'xstate.done.actor.');
            return { pending: context.pending.filter((p) => p !== id), models: { ...context.models, [id.slice('model:'.length)]: event.output } };
          }),
        },
        'xstate.error.actor.*': { target: 'failed', actions: 'fail' },
      },
      always: { guard: 'allChildrenDone', target: 'verifying' },
    },

    verifying: {
      invoke: {
        src: 'verifyAll',
        input: ({ context }) => ({ job: context.job, imports: context.imports, models: context.models }),
        onDone: [
          {
            guard: 'verdictFail',
            target: 'failed',
            actions: assign({
              verification: ({ event }) => event.output,
              error: ({ event }) => ({
                code: 'E_VERIFY_FAILED',
                message: `2D 驗證失敗：${Object.entries(event.output.sections).filter(([, s]) => s.verdict === 'fail').map(([k, s]) => `${k}(${s.findings.filter((f) => f.severity === 'fail').map((f) => f.code).join(',')})`).join(' ')}`,
                retryable: false,
                details: null,
              }),
            }),
          },
          { guard: 'verdictReview', target: 'awaitingReview', actions: assign({ verification: ({ event }) => event.output }) },
          { target: 'persisting', actions: assign({ verification: ({ event }) => event.output }) },
        ],
        onError: { target: 'failed', actions: 'fail' },
      },
    },

    // human gate: nothing written yet; the runner stores the snapshot and stops the actor
    awaitingReview: {
      tags: ['paused'],
      on: {
        APPROVE: { target: 'persisting', actions: assign({ review: ({ event }) => ({ decision: 'approved', by: event.by || null, note: event.note || null }) }) },
        REJECT: { target: 'rejected', actions: assign({ review: ({ event }) => ({ decision: 'rejected', by: event.by || null, note: event.note || null }) }) },
      },
    },

    persisting: {
      invoke: {
        src: 'persistArtifacts',
        input: ({ context }) => ({ job: context.job, imports: context.imports, models: context.models, verification: context.verification, review: context.review }),
        onDone: { target: 'done', actions: assign({ artifacts: ({ event }) => event.output }) },
        onError: [
          { guard: 'canRetry', target: 'retryWait', actions: assign({ retries: ({ context }) => context.retries + 1, error: ({ event }) => toError(event.error) }) },
          { target: 'failed', actions: 'fail' },
        ],
      },
    },

    retryWait: { after: { backoff: { target: 'persisting' } } },

    done: { type: 'final', entry: assign({ status: 'done', error: null }) },
    rejected: { type: 'final', entry: assign({ status: 'rejected' }) },
    failed: { type: 'final', entry: assign({ status: 'failed' }) },
  },
  output: ({ context }) => ({
    status: context.status,
    jobId: context.job.jobId,
    verdict: context.verification && context.verification.verdict,
    sections: sectionSummary(context),
    review: context.review,
    artifacts: context.artifacts,
    retries: context.retries,
    error: context.status === 'failed' ? context.error : null,
  }),
});

module.exports = { cadImportMachine, toError, sectionSummary };
