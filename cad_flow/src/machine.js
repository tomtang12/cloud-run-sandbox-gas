// Flow tier: XState v5 machines for ONE import job of ONE company, in three modes.
//
//   part                     every source = one part              (1..20 drawings)
//   assembly_single_dwg      one drawing = many parts (importSheet) (1 drawing)
//   huge_assembly_multi_dwg  many drawings, each a part or a sheet  (1..200 drawings, shared drawings read once)
//
// cadImport (root)
//   processing  ── dwg:<key> child machines, at most maxParallel at a time (queue) ──▶
//   (aggregating: transient) ─ any part / drawing error that counts ─▶ failed (its code, or E_PARTIAL_FAILURE)
//   assembling  ── A_* rules over every part that counts; verdict = worst(parts, assembly) ─┬ fail   ─▶ failed (E_VERIFY_FAILED)
//                                                                                           ├ review ─▶ awaitingReview ─ APPROVE ─▶ persisting
//                                                                                           │                         └ REJECT  ─▶ rejected
//                                                                                           └ pass   ─▶ persisting
//   persisting ─ retryable store error ─▶ retryWait ─(backoff)─▶ persisting ─▶ done
//
// dwg:<key> (child)
//   loading  ── read, cache lookup, DWG→DXF, split into parts ──▶
//   parts    ── part:<id> actors (model + V_* rules), at most partParallel at a time ──▶
//   saving   ── cache index, written last (skipped on a cache hit or a transient error) ──▶ done
//
// A part's or a drawing's failure is DATA in the child's output, never an exception: the job reports every part
// ("18 pass, 2 review, 1 fail") and the cache keeps what succeeded, so a retry only redoes what failed.
'use strict';
const { setup, assign, enqueueActions, fromPromise, and, stopChild } = require('xstate');

const notProvided = (name) => fromPromise(async () => { throw Object.assign(new Error(`actor ${name} not provided`), { code: 'E_ACTOR_MISSING' }); });
const VERDICTS = ['pass', 'review', 'fail'];
const worst = (vs) => VERDICTS[Math.max(0, ...vs.map((v) => VERDICTS.indexOf(v)))];

const toError = (e) => ({
  code: (e && e.code) || 'E_INTERNAL',
  message: (e && e.message) || String(e),
  retryable: !!(e && e.retryable),
  details: (e && e.details) || null,
});
const childId = (event) => event.type.slice('xstate.done.actor.'.length);

function declaredFor(declared, p) {
  const k = declared && declared.kgPerM;
  if (typeof k === 'number') return k;
  if (k && typeof k === 'object') return k[p.id] ?? (p.code ? k[p.code] : undefined);
  return undefined;
}

// ------------------------------------------------------------------------------------------------ dwg:<key>
const dwgMachine = setup({
  actors: { loadDwg: notProvided('loadDwg'), runPart: notProvided('runPart'), saveDwgIndex: notProvided('saveDwgIndex') },
  guards: {
    partsDone: ({ context }) => context.queue.length === 0 && context.running.length === 0,
    // a cache hit has nothing new to save; a transient failure must not freeze a half result into the cache
    skipSave: ({ context }) => context.cached || Object.values(context.parts).some((p) => p.error && p.error.retryable),
  },
  actions: {
    pumpParts: enqueueActions(({ context, enqueue }) => {
      const queue = context.queue.slice(), running = context.running.slice();
      while (queue.length && running.length < context.partParallel) {
        const p = queue.shift();
        running.push(p.id);
        enqueue.spawnChild('runPart', {
          id: `part:${p.id}`,
          input: {
            id: p.id, dwg: context.key, label: p.label, code: p.code, dk: context.dk, imp: context.imports ? context.imports[p.id] : undefined,
            length: context.length, material: context.material, declaredKgPerM: declaredFor(context.declared, p),
          },
        });
      }
      enqueue.assign({ queue, running });
    }),
  },
}).createMachine({
  id: 'dwg',
  context: ({ input }) => ({
    key: input.key, source: input.source, kind: input.kind, length: input.length, material: input.material, declared: input.declared,
    partParallel: input.partParallel || 4, dk: null, cached: false, index: null, imports: null, queue: [], running: [], parts: {}, error: null,
  }),
  initial: 'loading',
  states: {
    loading: {
      invoke: {
        src: 'loadDwg',
        input: ({ context }) => ({ key: context.key, source: context.source, kind: context.kind, length: context.length }),
        onDone: { target: 'parts', actions: assign(({ event }) => ({ dk: event.output.dk, cached: event.output.cached, index: event.output.index, imports: event.output.imports || null })) },
        onError: { target: 'done', actions: assign({ error: ({ event }) => toError(event.error) }) },
      },
    },
    parts: {
      entry: [
        assign(({ context }) => ({
          queue: context.index.parts.filter((p) => p.ok),
          parts: Object.fromEntries(context.index.parts.filter((p) => !p.ok).map((p) => [p.id, { id: p.id, dwg: context.key, label: p.label, code: p.code, verdict: null, error: p.error }])),
        })),
        'pumpParts',
      ],
      on: {
        'xstate.done.actor.*': {
          actions: [
            assign(({ context, event }) => {
              const id = childId(event).slice('part:'.length);
              return { running: context.running.filter((r) => r !== id), parts: { ...context.parts, [id]: event.output } };
            }),
            // a finished child stays in snapshot.children with its input (the part's import) until stopped
            stopChild(({ event }) => childId(event)),
            'pumpParts',
          ],
        },
      },
      always: [
        { guard: and(['partsDone', 'skipSave']), target: 'done' },
        { guard: 'partsDone', target: 'saving' },
      ],
      exit: assign({ imports: null }),
    },
    saving: {
      invoke: {
        src: 'saveDwgIndex',
        // parts that failed for good (model could not be built) are cached as failed too: the next run does not retry them
        input: ({ context }) => ({
          index: { ...context.index, parts: context.index.parts.map((p) => (context.parts[p.id] && context.parts[p.id].error ? { ...p, ok: false, error: context.parts[p.id].error } : p)) },
        }),
        onDone: 'done',
        onError: { target: 'done', actions: assign({ error: ({ event }) => toError(event.error) }) },
      },
    },
    done: { type: 'final' },
  },
  output: ({ context }) => ({
    key: context.key, kind: context.kind, dk: context.dk, cached: context.cached,
    source: (context.index && context.index.source) || { name: context.source && (context.source.name || context.source.uri) },
    sheet: context.index && context.index.sheet, parts: context.parts, error: context.error,
  }),
});

// ------------------------------------------------------------------------------------------------ helpers (root)
const isExcluded = (job, p) => {
  const ex = job.exclude || [];
  return ex.includes(p.id) || (p.code && ex.includes(p.code)) || ex.includes(p.dwg);
};
// the parts that count for verdict, assembly rules, artifacts and library
const counted = (context) => Object.values(context.parts).filter((p) => !p.excluded && !p.error);
function failures(context) {
  const out = [];
  for (const d of Object.values(context.dwgs)) if (d.error && !(context.job.exclude || []).includes(d.key)) out.push({ dwg: d.key, part: null, ...d.error });
  for (const p of Object.values(context.parts)) if (p.error && !p.excluded) out.push({ dwg: p.dwg, part: p.id, ...p.error });
  return out;
}
function counts(context) {
  const ps = Object.values(context.parts);
  const c = { dwgs: Object.keys(context.dwgs).length, cachedDwgs: Object.values(context.dwgs).filter((d) => d.cached).length, parts: ps.length, pass: 0, review: 0, fail: 0, error: 0, excluded: 0 };
  for (const p of ps) { if (p.excluded) c.excluded++; else if (p.error) c.error++; else c[p.verdict]++; }
  return c;
}
const publicPart = (p) => ({
  label: p.label, code: p.code, dwg: p.dwg, verdict: p.verdict, excluded: !!p.excluded, error: p.error || null,
  findings: p.findings, facts: p.facts, kgPerM: p.kgPerM, area_mm2: p.area_mm2, size: p.size, cavities: p.cavities, volume_mm3: p.volume_mm3,
});
// summary shared by the final output and the paused (awaitingReview) response
function summaryOf(context) {
  return {
    companyId: context.companyId,
    jobId: context.job.jobId,
    mode: context.job.mode,
    verdict: context.verdict,
    counts: counts(context),
    parts: Object.fromEntries(Object.keys(context.parts).sort().map((k) => [k, publicPart(context.parts[k])])),
    dwgs: Object.fromEntries(Object.keys(context.dwgs).sort().map((k) => {
      const d = context.dwgs[k];
      return [k, { name: d.source.name, sha256: d.source.sha256 || null, from: d.source.from || null, kind: d.kind, cached: d.cached, sameAs: d.sameAs || null, parts: Object.keys(d.parts).sort(), sheet: d.sheet ? d.sheet.summary : null, error: d.error }];
    })),
    assembly: context.assembly,
  };
}
const overall = (context, asm) => worst([...counted(context).map((p) => p.verdict), asm.verdict]);

// ------------------------------------------------------------------------------------------------ cadImport (root)
const cadImportMachine = setup({
  actors: {
    dwgFlow: dwgMachine,
    verifyAssembly: notProvided('verifyAssembly'),
    persistArtifacts: notProvided('persistArtifacts'),
  },
  guards: {
    dwgsDone: ({ context }) => context.queue.length === 0 && context.running.length === 0,
    hasFailures: ({ context }) => failures(context).length > 0,
    verdictFail: ({ context, event }) => overall(context, event.output) === 'fail',
    // review, or a recipe / company that wants a human on every job (flow.requireApproval)
    verdictReview: ({ context, event }) => overall(context, event.output) === 'review' || (context.requireApproval && overall(context, event.output) === 'pass'),
    canRetry: ({ context, event }) => !!(event.error && event.error.retryable) && context.retries < context.retry.max,
  },
  delays: {
    backoff: ({ context }) => Math.min(context.retry.capMs, context.retry.baseMs * 2 ** (context.retries - 1)),
  },
  actions: {
    fail: assign({ error: ({ event }) => toError(event.error) }),
    pumpDwgs: enqueueActions(({ context, enqueue }) => {
      const queue = context.queue.slice(), running = context.running.slice();
      while (queue.length && running.length < context.maxParallel) {
        const k = queue.shift();
        running.push(k);
        const src = context.job.sources[k];
        enqueue.spawnChild('dwgFlow', {
          id: `dwg:${k}`,
          input: { key: k, source: src, kind: src.kind || (context.job.mode === 'assembly_single_dwg' ? 'sheet' : 'part'), length: context.job.length, material: context.job.material, declared: context.job.declared, partParallel: context.partParallel },
        });
      }
      enqueue.assign({ queue, running });
    }),
  },
}).createMachine({
  id: 'cadImport',
  context: ({ input }) => {
    const job = input.job;
    const ks = Object.keys(job.sources || {}).sort();
    // huge assemblies share drawings (one frame drawing for left and right): identical bytes / uri are read once
    const sameAs = {};
    if (job.mode === 'huge_assembly_multi_dwg') {
      const seen = new Map();
      for (const k of ks) {
        const s = job.sources[k];
        const id = `${s.kind || 'part'}|${s.uri || s.base64 || s.text}`;
        if (seen.has(id)) sameAs[k] = seen.get(id); else seen.set(id, k);
      }
    }
    return {
      job, companyId: input.companyId || null,
      // flow = resolved config (global -> company -> recipe); the job's own maxParallel wins
      maxParallel: Math.max(1, job.maxParallel || (input.flow && input.flow.maxParallel) || input.maxParallel || (job.mode === 'huge_assembly_multi_dwg' ? 4 : 20)),
      partParallel: Math.max(1, (input.flow && input.flow.partParallel) || input.partParallel || 4),
      requireApproval: !!(input.flow && input.flow.requireApproval),
      retry: { max: 3, baseMs: 200, capMs: 5000, ...(input.retry || {}) },
      queue: ks.filter((k) => !sameAs[k]), running: [], sameAs,
      dwgs: {}, parts: {}, assembly: null, verdict: null, review: null, artifacts: null, retries: 0, error: null, status: null,
    };
  },
  initial: 'processing',
  states: {
    processing: {
      entry: 'pumpDwgs',
      on: {
        'xstate.done.actor.*': {
          actions: [
            assign(({ context, event }) => {
              const out = event.output;
              const parts = { ...context.parts };
              for (const p of Object.values(out.parts)) parts[p.id] = { ...p, dk: out.dk, excluded: isExcluded(context.job, p) };
              // the drawing keeps only its part ids: the parts themselves live once, in context.parts (small snapshots)
              const dwg = { ...out, parts: Object.fromEntries(Object.keys(out.parts).map((id) => [id, true])) };
              return { running: context.running.filter((r) => r !== out.key), dwgs: { ...context.dwgs, [out.key]: dwg }, parts };
            }),
            // …and the drawing child with its input (the drawing bytes): never into a persisted snapshot
            stopChild(({ event }) => childId(event)),
            'pumpDwgs',
          ],
        },
        'xstate.error.actor.*': { target: 'failed', actions: 'fail' },
      },
      always: {
        guard: 'dwgsDone',
        target: 'aggregating',
        // drop the drawing bytes: the persisted snapshot keeps only names + hashes
        actions: assign(({ context }) => {
          const dwgs = { ...context.dwgs };
          for (const [k, p] of Object.entries(context.sameAs)) dwgs[k] = { ...dwgs[p], key: k, sameAs: p, parts: {} };
          const sources = Object.fromEntries(Object.keys(context.job.sources).sort().map((k) => {
            const d = dwgs[k];
            return [k, { name: d.source.name, sha256: d.source.sha256 || null, from: d.source.from || null, kind: d.kind, sameAs: d.sameAs || null }];
          }));
          return { dwgs, job: { ...context.job, sources } };
        }),
      },
    },

    aggregating: {
      always: [
        {
          guard: 'hasFailures',
          target: 'failed',
          actions: assign({
            error: ({ context }) => {
              const f = failures(context);
              const codes = [...new Set(f.map((x) => x.code))];
              return {
                code: codes.length === 1 ? codes[0] : 'E_PARTIAL_FAILURE',
                message: `${f.length} 項失敗：${f.slice(0, 10).map((x) => `${x.part || x.dwg}(${x.code})`).join(' ')}${f.length > 10 ? ' …' : ''}${f.length === 1 ? `：${f[0].message}` : ''}`,
                retryable: f.some((x) => x.retryable),
                details: { failures: f },
              };
            },
          }),
        },
        { target: 'assembling' },
      ],
    },

    assembling: {
      invoke: {
        src: 'verifyAssembly',
        input: ({ context }) => ({ job: context.job, parts: counted(context) }),
        onDone: [
          {
            guard: 'verdictFail',
            target: 'failed',
            actions: assign(({ context, event }) => {
              const bad = counted(context).filter((p) => p.verdict === 'fail').sort((a, b) => a.id.localeCompare(b.id))
                .map((p) => `${p.id}(${p.findings.filter((f) => f.severity === 'fail').map((f) => f.code).join(',')})`);
              const asmBad = event.output.findings.filter((f) => f.severity === 'fail').map((f) => f.code);
              if (asmBad.length) bad.push(`assembly(${asmBad.join(',')})`);
              return { assembly: event.output, verdict: 'fail', error: { code: 'E_VERIFY_FAILED', message: `2D 驗證失敗：${bad.join(' ')}`, retryable: false, details: null } };
            }),
          },
          { guard: 'verdictReview', target: 'awaitingReview', actions: assign({ assembly: ({ event }) => event.output, verdict: ({ context, event }) => overall(context, event.output) }) },
          { target: 'persisting', actions: assign({ assembly: ({ event }) => event.output, verdict: 'pass' }) },
        ],
        onError: { target: 'failed', actions: 'fail' },
      },
    },

    // human gate: nothing written to the job yet; the runner stores the snapshot and stops the actor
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
        input: ({ context }) => ({
          companyId: context.companyId, job: context.job, parts: counted(context).sort((a, b) => a.id.localeCompare(b.id)), assembly: context.assembly,
          verdict: context.verdict, review: context.review, counts: counts(context),
        }),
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
    ...summaryOf(context),
    review: context.review,
    artifacts: context.artifacts,
    retries: context.retries,
    error: context.status === 'failed' ? context.error : null,
  }),
});

// all three machines get the same implementations (the dwg child resolves its own actors from its own setup)
function provideAll(actors, extra = {}) {
  const { loadDwg, runPart, saveDwgIndex, ...rootActors } = actors;
  const child = dwgMachine.provide({ actors: Object.fromEntries(Object.entries({ loadDwg, runPart, saveDwgIndex }).filter(([, v]) => v)) });
  return cadImportMachine.provide({ actors: { ...rootActors, dwgFlow: child }, ...extra });
}

module.exports = { cadImportMachine, dwgMachine, provideAll, toError, summaryOf, worst };
