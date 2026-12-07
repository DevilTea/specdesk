# Maintainer handoff — R0.5

This document describes the implemented foundation for the first functional
0.1.0 release. It does not assert that the release gate has passed. The 0.0.0
npm version is a registration placeholder. Only publish a functional version
following the owner's explicit authorization and the release checks.

## Architecture and ownership

| Module | Responsibility |
| --- | --- |
| types, schema, shape, structure | Serializable wire contract, bounded JSON snapshot, structural validation, lexical resolution and dependency/cycle analysis |
| definition | Mandatory semantic obligations, independent witness replay, trusted immutable handles |
| evaluation, runtime-values, predicate, values | Concrete execution, lazy bindings, exact decimal / scalar semantics, trace and counterfactual replay |
| lowering, solver, solver-types, finite-theory, numeric-theory | Symbolic lowering, bounded satisfiability and witness construction |
| finite-inputs | Lazy finite product and shared evaluation work budget |
| graph, analysis | Structural graph/path projection, occurrence-aware reachability, shadowing and quantified assertions |
| comparison | Three independent acceptance/output obligations and concrete witness replay |
| flatten, flatten-finite, flatten-symbolic | Bounded call elimination, exact output representation and source provenance |
| optimization, transformation-common | Conservative DAG rewrites and shared candidate admission gate |
| index | Sole public package entry point |

The direction is wire -> structural inspection -> verification -> trusted
handle -> evaluation, analysis, comparison and transformation. Keep internal
proof and runtime entry points out of the public exports. A candidate
transformation goes through the same admission boundary as an authored graph.

## Non-negotiable invariants

- A validated handle is created only by successful mandatory verification;
  structure alone must not grant one. It refers to a deeply immutable
  snapshot, not the caller's mutable object. Do not serialize or forge handles.
- Ordered cases, short-circuit predicates, lexical child scope, lazy bindings
  and exact decimal semantics must agree across concrete evaluation and
  symbolic lowering. A root contract rejection is not a nested-call fault.
- Truth, absence, equivalence and totality cannot be inferred from resource
  exhaustion. Independently replay claimed counterexamples. Finite proof is
  exhaustive or inconclusive, never sampling. Do not mask replay mismatches.
- Comparison proves semantic output equality, not serialized representation,
  assertions, traces or performance. Transformations additionally preserve
  required output representation and assertion behavior by construction; the
  finite flattening backend replays every assignment.
- Authored graph identity remains in the source snapshot. Generated identities
  and pooled provenance do not reconstruct the original trace.
- Prefer synchronous interfaces; initialize any future external solver before
  supplying it to an explicitly designed extension API. No runtime dependency
  or public solver-injection contract exists in this version.

## Consumer and proof boundaries

Read the [SpecDesk integration guide](specdesk-integration.md), [wire format](wire-format.md),
[M7](m7-finite-verification.md), [M8](m8-comparison.md), [M9](m9-flattening.md)
and [M10](m10-optimization.md). The real pinned SpecDesk fixtures are in
`fixtures/specdesk`; their public integration tests independently enumerate
all 226 raw inputs. They cover match vectors, existential gap/conflict/overlap
queries, flattening, optimization and comparison of revisions. This is a
library-level compatibility test, not a change to or integration run inside
the SpecDesk application.

Unsupported/incomplete operations must stay visible to consumers. In
particular: no flattening of composition-dependent assertions; no composition
optimization without flattening; no equivalence across changed declared
domains; no guarantee of conclusive analysis for every large input space.

Symbolic flattening may return `incomplete` even for small numeric graphs
when equivalence is beyond the bounded solver. Reproduced cases include four
prioritized numeric branches (distinct integer/decimal representations, root
constraint and assertion) and nested record-field calls used in a numeric
membership predicate. The corresponding three-branch numeric case and finite
enum membership case complete. Do not treat this limitation as evidence of
inequivalence, or bypass candidate proof admission to return a graph.

## Reproduce verification

From the repository root:

```sh
pnpm packages:check
pnpm --filter @deviltea/verdifold test
pnpm --filter specdesk-packages run typecheck:verdifold
pnpm --filter @deviltea/verdifold build
pnpm --filter specdesk-packages run test:packages
pnpm --filter @deviltea/verdifold benchmark
pnpm packages:mutation:verdifold
```

Set `VERDIFOLD_NODE22` and `VERDIFOLD_CHROMIUM` to actual executable paths for
the extra packed-consumer checks. A skipped browser/Node 22 check is not a
passing test on that platform. Full mutation must score at least 90%; scoped
mutation runs are useful for diagnosis but do not satisfy the release gate.
Retain the exact commit, command, status and report; do not lower the gate or
exclude surviving production modules to pass. Property tests are independent
oracles where feasible; when a bounded backend returns unknown, test the
documented incomplete-result contract rather than guessing a proof.

For performance, compare the same workload and environment; node count is not
latency, and synthetic benchmarks are not representative of all graphs.

## Latest observed non-mutation validation

At 215831a, workspace check passed 768 tests across 59 files and 94.81%
workspace branch coverage. Packed Node 24.20.0, Node 22.22.1, TypeScript 6 and
Chrome for Testing 158.0.8127.36 all passed. Full ESM browser bundle: 70,249
bytes (22,054 gzip); schema-only: 2,630 bytes (1,242 gzip).

Five timed samples, median, on agent-01 (not guarantees):

| Synthetic workload | Median | Result |
| --- | ---: | --- |
| Verify 1,000-node chain | 94.603 ms | valid |
| Evaluate 1,000-node chain | 3.796 ms | success |
| Verify 100-level composition | 12.272 ms | valid |
| Flatten 100-level composition | 10.381 ms | complete, 3 nodes |
| Compare original 100-level composition to flat | 2.008 ms | equivalent |
| Create + optimize 100-decision chain | 10.235 ms | 101 -> 1 nodes |
| Verify decimal scale 10,000 | 247.812 ms | valid |
| Decimal scale 500,000 (3 samples) | 3.975 ms | unverified |

The last full mutation result before transformations (28cd24b) was 88.13%,
below the unchanged 90% threshold. Targeted proof/comparison tests at c3fb27e
raised the same 717-mutant subset from 82.57% to 92.33%. Neither a historical
R0 passing score nor the scoped result establishes current release readiness.

## R0.5 merge evidence (2026-12-07)

At 206a606, the full workspace check passed 803 tests across 60 files
(95.95% branch coverage). The exact packed package passed Node 24.20.0,
Node 22.22.1, TypeScript consumer contracts, and Chrome for Testing
153.0.8010.12. The full browser bundle was 70,249 bytes (22,054 gzip).

The unchanged 90% mutation threshold was reached by an incremental
full-source run at b9f78c6: 4,820 killed, 49 timed out, 500 survived,
41 uncovered and 14 errors (5,424 mutants total). Its predecessor's
fresh full run at 2ad4cf1 scored 86.32%. Scoped theory and analysis
at 469e183 scored 90.14%; scoped transformations at 1b04999 scored
84.15%. These results do not establish a fresh full pass on 206a606.
The latest fresh run has not completed: concurrent dry runs timed out
on the largest SpecDesk fixture, and the isolated invocation failed
before mutation execution due to an invalid CLI argument.

The owner authorized merging R0.5 before the fresh mutation gate was
complete. This does not change the release threshold or authorize an
npm publication. Run the documented full mutation command without
incremental mode on the merged source before treating 0.1.0 as
release-ready; retain the results and investigate meaningful survivors.
