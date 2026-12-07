# Tiny State Machine: R3 behavioral diff and impact analysis

Accepted contract: [roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99), informed by the [R3 research pilot](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7307332461). Base is merged R2 main 38b0119a482b29096e765f7e44831f9bd9fbbe0f.

## Contract and correctness

Three independent bounded queries on genuine verified definitions: compareBehavior, compareAssertions, analyzeTestPlanImpact. No Config, schema, scheduler, runtime behavior, dependency or version change. See Core README for public semantics.

For aligned root ID/kind and recursively identical snapshot paths/leaf shape, compare literal committed snapshots, enabled public events, final/dead-end and ordered public signals. An initial difference has an empty witness. Otherwise, until a first observed difference, both sides have the same snapshot value, hence a BFS key of the common snapshot suffices under deterministic model semantics. Compare edge observations before deduplication. The first difference per scope is shortest in that scope, with UTF-16 lexical event tie-break.

For two ungated independent compositions, union the dependency partitions by direct member and public event identity across both revisions. The union preserves the entire event/routing closure in both versions, including a moved event owner or a new route. A representative path fixing other coordinates at initial values can be replayed in the full model. Any first global difference projects to its affected union group without lengthening the path; other groups have identical observations until that difference. Thus selecting the shortest lexical witness across complete union scopes is exact for the documented observation projection. Root final gates or inseparable revisions use full BFS. Incomplete scope exploration cannot certify equality or global shortestness. This is not arbitrary state renaming, weak bisimulation, refinement, or compatibility of every public API.

Structural Config equality ignores object key order, preserves array order; declared interface deltas remain separate from reachable behavior. Assertion diff matches lexical declaration path + key, compares expressions, proof status and successful applicability separately, and preserves incomplete/unknown outcomes. Its two R1 verifier calls consume a common remaining ledger plus comparison work. Witness-only changes do not alter proof outcome.

Test plan impact compares original generated expected observations, not actual execution evidence. A private weak registry of definition -> weak set of plans verifies in-process provenance without retaining the old definition through the plan. Serialized artifacts must be regenerated from pinned original Config/version/options; there is no untrusted plan importer. Stop at the first changed expectation per retained case; preserve unchanged/changed/notAnalyzed counts and prior generation status. A removed declared event invalidates even a negative probe. A completed comparison of an incomplete prior plan does not establish complete coverage. No automatic external test skipping.

## Verification

- Core 304/304 tests, including 19 new R3 tests. Independent shortest-witness oracles across 180 state-dependent table model pairs and 200 synchronized bit-vector model pairs, deterministic seeds 20261201 and 20261202. Targeted cases cover routing, moved event ownership, final gates, signal multiplicity, literal root/snapshot shape alignment, object order and array order, unreachable declared interface changes, shortest and lexical ties, initial observation, lexical assertion identity/applicability, actual expectation changes including negative probes, forged definitions/plans, immutability/JSON transport, partial prior plans and exhausted shared budgets. Every smaller work cap on representative complete comparisons is tested for incomplete, with exact full-cap replay.
- Workspace 435 tests / 31 files, V8 97.06% statements, 94.63% branches, 99.11% functions, 96.96% lines. R3 module 98.88% statements, 97.40% branches, 100% functions, 98.84% lines.
- Full final-head mutation and CI remain the PR gates (global mutation minimum 90%; 40-minute CI timeout). No new exclusions.

## Production benchmark

Compiled Core package; AMD Ryzen 5 3600 VM, Node 24.20.0. Sixteen independent five-state cycles, 152,587,890,625 old reachable root snapshots; changed m9 returns from s3 to s0 rather than s4. Same assertion expression asks reachability of m9=s4. Prior compact group plan has 16 cases. Warmup then median five individual calls; excludes define and prior plan generation.

| Query | Result | Snapshots | Edges | Work | Median ms |
| --- | --- | ---: | ---: | ---: | ---: |
| Same behavior | same | 80 | 80 | 38306 | 6.074 |
| Changed behavior | different | 79 | 79 | 37512 | 5.586 |
| Same with 10-snapshot cap | incomplete | 10 | 10 | 5745 | 0.798 |
| Assertions | complete (pass -> fail) | 9 | 8 | 1951 | 0.414 |
| Prior test plan impact | complete (15 unchanged, 1 changed) | 95 | 79 | 29614 | 2.653 |

Changed shortest witness is m9 repeated four times. Prior plan case in scope 15 differs at step index 3. Counters have query-specific semantics (paired representatives; sum of assertion proof counters; reset/step observations and attempted event comparisons). No claim of exhaustive changed-edge inventory or actual application test coverage. Core ESM size 101.81 kB / gzip 23.93 kB versus R2 86.51 / 20.52 kB. Existing root exports retained. Benchmark timings are descriptive, not guarantees.

Reproduce:

```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --filter @deviltea/tiny-state-machine build
node research/fsm-specdesk/diff-benchmark.mjs
pnpm check
pnpm docs:build
pnpm test:mutation
```

Remaining scope: no arbitrary renaming maps, user-defined observations, exhaustive diff inventory, external execution evidence reuse, cross-revision cache, or SpecDesk product integration. Revalidate parent models and assertions when dependencies change. R4 must pin artifact revisions, map feature obligations, bind actual application observations and retain evidence provenance.
