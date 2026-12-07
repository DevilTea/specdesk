# @deviltea/merifold contributor guide

## Scope and layout

The ESM-only, dependency-free Core implements finite-state machines and recursive compositions. Keep source and colocated tests in `src/core/`:

- `src/index.ts` re-exports `src/core/index.ts`, the public typed facade; `config.ts` defines raw JSON-compatible Config shapes.
- `model-compiler.ts` snapshots and compiles lexical declarations; `model-definition.ts` performs complete behavioral verification, owns genuine Definition identity and reachable indices, and exposes diagnostics/statistics.
- `model-factorization.ts` contains private exact dependency partitions and explicit/factorized reachable indices. Preserve complete verification, shared budgets, ordered lazy queries, and conservative BFS fallback; do not introduce a second scheduler.
- `model-assertion-config.ts` validates declarative assertion shapes and lexical references; `model-assertions.ts` checks named obligations over genuine verified declarations with an independent analysis ledger. Future-state obligations use reverse ranks and exact independent-group delays; preserve strong finite termination semantics and bounded witness replay. Never enforce an assertion as a runtime guard or bypass genuine-definition validation.
- `model-predicates.ts` shares snapshot/edge evaluation, named Boolean observables, query-local memoization and dependency analysis. Observable declarations only reference direct-child exports, and queries stay outside runtime scheduling.
- `model-test-plan.ts` generates bounded root/global or independent-group/selected-pair plans using the verified graph and evaluator. Never confuse planned representative coverage with actual execution evidence; keep external runners and bindings outside Core.
- `model-diff.ts` compares aligned root observations, lexical assertion outcomes and genuine prior plan expectations with bounded work. Preserve union of both dependency partitions, shortest witnesses and explicit incomplete/unaligned states. Never claim implementation equivalence or reuse external execution evidence.
- `model-budget.ts` provides shared work/depth limits; `model-diagnostics.ts` defines stable diagnostic codes.
- `model-engine.ts` is the single pure macrostep evaluator. `model-graph.ts` provides verified graph queries, `model-runtime.ts` manages execution/observers/lifecycle, and `model-types.ts` derives consumer types. Compiled models and registries are private.
- `schema.json` is the sole published recursive structural schema; maintain Ajv/fast-check parity with the compiler. References and behavior are checked by `define`, not by JSON Schema.
- `tsdown.config.ts` builds `src/index.ts` and `src/vue/index.ts` together to ESM and declarations in `dist/`; never edit generated files.

`define(input, options?)` snapshots JSON-compatible data, compiles lexical references and verifies every declared model and all reachable enabled root macrosteps. Only successful complete verification yields a genuine `ValidDefinition`. A budget limit is incomplete, not proof of a model violation; never allow execution of incomplete or forged definitions. Preserve reserved own keys, immutable data, per-model diagnostics, and the distinction between declared and reachable analysis. No runtime dependencies.

`createRuntime(validDefinition)` is the sole runtime factory. FSM snapshots wrap the root ID; composition snapshots use member keys. A successful complete macrostep commits before notification. No child runtimes or independent scheduler. Required/optional routing, conflict, final and signal semantics belong in the pure evaluator. The immutable payload is exactly `{ transition, signals, trace, runtime, send }`; final targets yield send null, otherwise send is the same receiver-free runtime function. Deep-partial filters match own keys conjunctively and are copied at registration. Nested sends drain FIFO after all current observers, collecting synchronous exceptions.

`destroy()` runs `onBeforeDestroy` handlers while state/final/can are readable but operations are forbidden, clears resources, marks the runtime destroyed, and runs `onAfterDestroy`. During notification destruction is deferred until it finishes and queued events are discarded. Cleanup completes despite synchronous handler errors. Destroyed state access/operations reject except isDestroyed and unsubscribe; shared model indices survive. Keep business data in application closures/stores.

Merifold has one manifest and release identifier (`merifold`). Root and Vue subpath must share the same genuine Definition registry and plan provenance; Vue is an optional external peer and the root must not load it. No second legacy implementation.

## Vue adapter

`useRuntime` returns readonly computed currentState, isFinal, and isDisposed, typed send, reactive can, and idempotent dispose. Observe only committed root macrosteps and publish snapshot/final coherently. Default ownership is borrowed; active scope disposal unsubscribes, explicit autoDestroy owns the runtime, and outside a scope the caller disposes manually. External destruction marks disposed. Retain the last observed state/final; can returns false and send rejects after disposal. Do not reimplement transition or final semantics. Preserve the direct re-exports and shared Core identity. Use real Vue effect scopes and reactive effects to test ownership, export identity, disposal and errors.

## Commands

Run from this directory or with `pnpm --filter @deviltea/merifold` from the repository root. Lint, mutation testing and packed-consumer checks use the shared tooling in `packages/` (see `packages/README.md`); from the repository root:

```bash
pnpm test
pnpm typecheck
pnpm build
pnpm packages:lint
```

`test` runs `vitest run`. `typecheck` checks both package declarations and tests. Build before package/publishing validation when changing exports.

## Unit-test standard

Use Vitest and name colocated tests `*.unit.test.ts`. Test behavior, not implementation details or coverage percentage. Each change must include assertions that distinguish the intended implementation from plausible near-misses:

- assert exact transition records, payload values/identity, ordering, and observable errors;
- cover boundary states/events, inverse or non-matching filters, invalid events, unsubscribe and cleanup behavior;
- cover error paths and lifecycle semantics, including repeated/invalid operations where they are part of the public contract;
- use coverage only as a diagnostic: high coverage is never sufficient evidence of correct behavior.

Avoid production changes solely to make tests easier. Preserve the synchronous notification and lifecycle semantics unless the public API is intentionally changed.

Use fast-check for graph and event-sequence properties. Mutation testing is optional and manual: use the dedicated Mutation testing workflow or run `pnpm packages:mutation:merifold` from the repository root for substantial behavioral changes or test-quality investigation. Treat surviving mutants as evidence to investigate, not a reason to test private implementation details.
