# Tiny State Machine: R1 declarative assertions

Accepted scope: [roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99), superseding the standalone-property syntax of the [initial pilot](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7302035526). Baseline is R0.5, merged as e58c8abd99f7eeb9995b99f21f843dd7bd8dcfe9. The public contract is documented in the Core README.

## Semantics and analysis

Each declaration owns an optional `assertions` Record. Structural and lexical reference checking is part of define(); proving an obligation is a separate operation on the genuine Definition. No assertion is a guard, and a failed or incomplete obligation does not change model validity. Only the committed snapshot or complete root macrostep of the declaration is observed. Local declarations are checked once, even if reused or unused; retain the already verified index only for declarations with nonempty assertions. Do not recompile a raw nested configuration at its use site.

The invariant and transition forms quantify universally over matching snapshots and edges. The reachability form quantifies existentially over snapshots. The independent Boolean predicates express state equality, completion, enabled local/public events, non-final dead ends, public signal multiplicity and net snapshot equality. Empty Boolean groups, unknown references, wrong observation kinds and arbitrary deeper paths are rejected; no general expressions, state history, time, fairness or liveness. Member enabled/deadEnd observations refer to the member's own event interface; they are not assertions about a parent exposing those events. Only root public signals are visible to an assertion.

Use a fresh shared analysis ledger; the existing verification index supplies exact reachable membership and enabled events. Traverse with the existing evaluator, keeping predecessor links for shortest witnesses. No alternate scheduler or full retained transition table. The proof of projection follows R0.5: each root event belongs to a disjoint dependency group and its complete route closure remains inside that group. All predicates referencing a member or root event retain the corresponding group. Other independent coordinates stay at initial values. For a named transition, retain the entire event-owning group. Root-wide unchanged and signal multiplicity depend only on the active event group. On a larger independent model with an all-event assertion, split into one case per event group, retaining the predicate dependencies in each case. Every edge belongs to exactly one case, and the least (length, UTF-16 lexical) failing witness across complete cases is the global shortest witness. Root-wide dead-end, final gates, inseparable graphs or all relevant groups fall back to full exploration. A limit exhausted before comparing all cases cannot certify a globally shortest counterexample. Analysis is exact when conclusive; no sampling or unbounded lazy global enumeration.

## Verification

- Core: 267 tests (31 new). Independent bit-vector oracle for 200 generated models with three assertions per model (600 checks): verdicts, shortest paths and replay against the actual public graph. 500 generated schema-parity inputs plus targeted valid and invalid shapes. Targeted cases include initial/unreachable goals, vacuity, member availability under a parent final gate, original route closure, repeated forwarded signals, net-zero macrosteps, wildcard projection, lexical reuse and shadowing, unused declarations, reserved and empty keys, exact shared resource limits, frozen results and forged definitions.
- Workspace: 398 tests / 29 files; V8 statements 96.77%, branches 94.1%, functions 99%, lines 96.66%. `pnpm check` and `pnpm docs:build` exited 0. Packed Core/Vue schema, ESM identity, runtime and TypeScript positive/negative consumer contracts passed. No new dependencies or release/version changes.
- Mutation testing includes both new runtime modules and keeps the existing global 90% gate. Final mutation/CI evidence belongs to the PR.

## Production benchmark

AMD Ryzen 5 3600 VM, Node 24.20.0, same compiled package. All fixtures share sixteen independent five-state cycles (152,587,890,625 exact logical root snapshots), with one different assertion per model. Measure verification only, excluding define; one warmup then median of five samples of twenty calls. Timing is descriptive, not a bound.

| Assertion | Result | Discovered representatives | Evaluated edges | Work | Median ms |
| --- | --- | ---: | ---: | ---: | ---: |
| Local invariant | pass | 5 | 5 | 1,217 | 0.237 |
| Named-event isolation | pass | 25 | 50 | 6,894 | 1.094 |
| All-event isolation | pass | 380 | 755 | 102,983 | 14.129 |
| Two-member reachability | pass | 23 | 40 | 5,558 | 0.798 |
| Root-wide no-dead-end, 100 snapshot cap | incomplete | 100 | 121 | 13,880 | 1.821 |

The last case deliberately exercises a real remaining limitation: general root-wide predicates may require exploring the full product. No pass is inferred from a bounded prefix. Per-assertion traversal and independent event cases may revisit a representative; statistics count the actual work. Do not interpret counts as unique global coverage. Cross-assertion caching, reuse of explicit shortest-path trees, specialized global dead-end checks, Recoverability, named observables, temporal logic, R2 coverage and SpecDesk product changes are deferred.

Reproduce:
```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --filter @deviltea/tiny-state-machine build
node research/fsm-specdesk/assertion-benchmark.mjs
pnpm check
pnpm docs:build
pnpm test:mutation
```

This evidence tests implementation behavior; it is not a mathematical proof of all possible configurations or external product conformance.
