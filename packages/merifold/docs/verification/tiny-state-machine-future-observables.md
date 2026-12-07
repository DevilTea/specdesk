# Tiny State Machine: joint R5–R7 future-state verification and composable observables

Accepted contract: [roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99), based on [combined research and independent oracles](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7311230924). Base 938a1aa45323f71a014e55c03acf665ed8f9457a (merged R3). No changes to macrostep scheduling, state representation, runtime observers/lifecycle, Vue binding, external integration, version or dependencies.

## Semantics and design

- Recoverability: from every reachable committed matching source, a finite legal path to goal exists, optionally within a non-negative safe integer number of macrosteps. Response: every maximal continuation from each matching source must reach goal within a required bound; early non-goal termination fails and self/independent events consume the bound. Goal true initially costs zero. No fairness, wall-clock time or assumptions that an external caller dispatches an available event. No nested temporal DSL.
- Both use the original verified graph and evaluator to build transient reverse adjacency. Existential multi-source BFS computes minimum ranks; universal rank propagation assigns a non-goal source only after all outgoing edges reach already-ranked states (one plus maximum rank). Unranked sinks/cycles cannot guarantee goal. Shared limits include exploration and counterexample reconstruction. Failure reports shortest UTF-16 trigger prefix, exact minimumSteps (null for no path) or deterministic legal violating continuation/end/reason; no promise of shortest concatenated trace. Pass maximumSteps denotes maximum minimum/worst distance, null for vacuity.
- For an ungated exact product, complete relevant dependency closure suffices for existential analysis. Response additionally accounts for the longest possible independent omitted-group delay (infinite internally if a reachable cycle exists). Every reachable omitted coordinate has delay no greater than the initial coordinate's longest path. Independent groups can attain their delays before progressing the relevant graph. Thus for a non-goal trigger, relevant universal rank plus omitted longest delays gives the worst-case response bound; goal-already-true is zero. The shortest violating trigger can keep omitted groups initial. Reconstruct and replay full representative continuation using the original evaluator, charging extra macrosteps. Final-gated/coupled models fall back to complete graph analysis. Root-wide dead-end dependencies do not project away other groups.
- Optional `observables` Boolean predicate map and `observable` atom. A declaration can reference direct-child exports only; assertions can also reference own exports. All lexical declarations (including unused) validate structure/references; no callbacks/edge predicates/local reference cycles. Initial values are evaluated within define's validation budget and retained for zero-analysis-work plan initial observation. This adds bounded validation work but no mandatory transition-time evaluation. Per-query memo uses declaration identity and selected snapshot/name. No global cache. Public getObservables uses genuine reachable-snapshot normalization, definition limits and ObservableBudgetError; typed ObservablesOf preserves optional/widened keys, ObservableOf exposes literal names. Analyses evaluate exports with their respective shared ledgers and report incomplete if unavailable.
- Plan formatVersion 2 requires root observable maps in initial and every emitted step, including empty maps; old material needs regeneration from pinned inputs. Coverage still refers to full snapshot/edge identities and planned observations, not external evidence. Impact compares v2 expected observations and still requires genuine prior plan identity.
- Full diff compares snapshot and observable maps plus existing observations. Exact partition union additionally joins each observable's relevant groups across both revisions; root-wide dependencies use full search. Otherwise a difference requiring two independently moving coordinates could be missed. Observable projection requires same root ID/kind and nonempty matching export keys, omits raw snapshot equality while retaining snapshots in diagnostic evidence, and compares availability, final/dead-end and ordered signals. Full pair-state BFS keys include both underlying snapshots; no unsafe hidden-state projection shortcut. Declared observable-name deltas remain separate from observed equality. No automatic test skipping or evidence reuse.
- The previously metadata-only observables key is now semantic; migrate unrelated metadata. No version bump/release. See Core README.

## Verification

Core 318/318 (14 new R5–R7 tests), workspace 449/449 / 32 files. Existing graph/schema/runtime tests remain passing. New independent forward search and exhaustive bounded-path oracle: 240 generated tables × 3 properties (720 checks); independent full-product bounded-path oracle: 200 generated compositions, verifying shortest trigger, applicability/rank and replay of actual counterexamples. Targeted coverage: required routing closure and final gates, finite/cyclic omitted delays, zero and huge bounds, vacuity, shared budgets and frozen JSON results, nested reused observables, reserved/empty names, invalid unused references, schema parity, memoization, genuine snapshot validation, observation depth failure, plan v2, hidden state pairs, cross-version multi-group dependencies and assertion outcome changes.

`pnpm check && pnpm docs:build` exited zero. Workspace V8 statements 96.98%, branches 94.52%, functions 99.13%, lines 96.88%; Core statements 98.70%, branches 97.35%, functions 100%, lines 98.66%. Predicate module statements 98.79%, branches 98.30%. After the full check, refined only the TypeScript observable map helper for optional and broad keys, added packed positive/negative consumer types; scoped Typecheck, both package builds and packed FSM family tests passed again. Publint has pre-existing sideEffects suggestions, no errors. Full mutation and exact-head CI remain mandatory PR gates; unchanged global threshold 90% and 40-minute CI timeout. No mutation exclusions.

## Production benchmark

Actual compiled Core, AMD Ryzen 5 3600 VM, Node 24.20.0; sixteen independent five-state cycles (152,587,890,625 logical root snapshots). Goal m0=s4; all-source recovery within four succeeds, universal response within four fails due to other events. Warmup then median five calls, excludes define. Local incremental mutation running concurrently, timings descriptive (not controlled isolated speedups).

| Query | Status | Explored snapshots | Evaluated edges | Work | Median ms |
| --- | --- | ---: | ---: | ---: | ---: |
| Recoverability within 4 | pass, max 4 | 5 | 5 | 1187 | 0.465 |
| Response within 4 | fail, m1 repeated 4 | 80 | 84 | 17176 | 3.296 |
| Full behavior with observable | same | 80 | 80 | 38640 | 6.751 |
| Grouped compact plan v2 | complete | 80 | 80 | 27617 | — |

Response's extra four edges are full-snapshot witness replay. Plan v2 retained 16 cases, 65 unique representative snapshots and 80 edges (96 candidates); no actual execution evidence. Nested 16-layer repeated-child observation returned ok=true, median 0.0318 ms per query (5 batches of 100). The research pilot had shown 262142 vs 50 charged predicate-work units for memoization; production tests independently confirm memoized query fits a 100-work budget. Core ESM 112.93 kB / gzip 26.18 kB vs R3 101.81 / 23.93. No guarantee for arbitrary coupled graphs or large witness bounds; incomplete stays explicit.

Reproduce:
```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --filter @deviltea/tiny-state-machine build
node research/fsm-specdesk/future-observable-benchmark.mjs
pnpm check
pnpm docs:build
pnpm test:mutation
```

Remaining limitations: general temporal logic/unbounded liveness, fairness, timed models, external app conformance, cross-revision caching and SpecDesk integration are outside this iteration. Observable projection may require exploring the full reachable pair graph. Actual external runners must compare real observed values and not reuse generated values as actual evidence. No npm release.
