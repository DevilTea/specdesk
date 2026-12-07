# Tiny State Machine composition verification

This is the historical S6 explicit-BFS baseline. The R0.5 factorized verifier changes the physical snapshot accounting and can verify large independent products without materializing them; see [R0.5 verification](tiny-state-machine-factorization.md). The measurements below are retained as historical evidence.

Scope: Issue [#89](https://github.com/DevilTea/deviltea-labs/issues/89), S6. Baseline: merged S5 `e88cebe13e84519909dc87303a52255d8b0b2674`. This report is evidence of bounded testing, not a formal correctness proof or a production performance guarantee.

## Correctness and acceptance matrix

The existing compiler, engine, definition, graph, runtime and Vue suites remain enabled. S6 fixes an unsound TypeScript inference when the FSM ID is a union: one runtime uses one ID, so the root snapshot and transition must distribute over possible IDs instead of requiring every key simultaneously. The new regression failed TypeScript compilation on S5 and passes after the fix. The actual packed declaration is also tested. No runtime scheduling semantics or validation limits were relaxed.

| Acceptance | Direct evidence |
| --- | --- |
| A01–A03 | Definition identity, config snapshots, lexical declaration resolution, reused model instances, reserved/empty keys, cycle and unknown-reference rejection |
| A04–A07 | Independent flat two-member scheduler oracle, complete nested macrosteps, optional skips, required failures, conflicts, repeated child signals, deterministic ordering |
| A08–A10 | Final contracts, completion emissions, self transitions, pending routes after completion, repeated configuration detection, shortest public-event counterexamples, model-local warnings |
| A11 | Independent fixed-point FSM oracle, generated synchronized composition reachability, malformed/unknown/unreachable snapshot rejection and new nested DAG differential oracle |
| A12–A13 | Committed root notification, immutable results, deep partial filters, FIFO, exception aggregation, deferred destruction, shared model lifetime |
| A14 | Real Vue effect scopes, synchronous watcher coherence, ownership/disposal, external destruction and direct Core re-exports |
| A15 | Ajv recursive schema parity, TypeScript positive/negative source and packed-consumer contracts, ESM export identity, exact peer version, real tarball install, shared budget accounting and the benchmarks below |

S6 adds eleven Core test cases (202 → 213). In addition to the original flat reference model, the nested DAG test generates 100 one-to-three-layer models (seed 20261130), reuses one lexical bit-machine declaration, independently enumerates the bit-vector graph and tests every reachable public edge in valid generated models. Required-delivery failures are checked for invalid generated models. The independent oracle does not call the production compiler, scheduler, or graph API to construct expectations. This remains bounded testing; arbitrary nesting, routing graphs, or workload sizes are not exhaustively proved.

## Reproducible performance measurements

Run after building the Core, on an otherwise idle machine:

```sh
pnpm --filter @deviltea/tiny-state-machine build
node scripts/benchmark-fsm.mjs
node scripts/benchmark-fsm-types.mjs
```

Both scripts also accept a path to a built Core module. For the legacy comparison, build the pre-composition tree at `ba7f7cb2fda1e798291b6ccfff937ceaa5eddf91` and pass its `dist/index.mjs` to the runtime script with fixture `fsm`, and to the type script with `--legacy`. The measured old worktree at `9f97d5c` has an identical tracked tree to that baseline and was rebuilt before measurement.

Environment: AMD Ryzen 5 3600 VM, 10 logical CPUs, 15,473 MiB RAM, Node 24.20.0, pnpm 10.34.4, TypeScript 6.0.3. Five measured samples after warmup; separate process per runtime fixture. Times are medians, not deadlines. Runtime fixture counts and expected statuses are asserted. RSS is process-wide high-water memory through definition, including V8 baseline and warmup; retained heap is an approximate post-GC delta for the last definition, not total allocated memory. Small deltas can be dominated by GC/JIT noise.

### Standalone five-state cycle

| API generation | Define (µs/op) | Pure transition (µs/op) | Send (µs/op) |
| --- | ---: | ---: | ---: |
| Published-interface baseline, 0.0.5 source tree | 11.27 | 0.0270 | 0.224 |
| Composition API, S6 | 61.43 | 1.455 | 1.754 |

Define uses 1,000 operations per sample; pure/send use 100,000. The newer API is approximately 5.45x, 53.9x and 7.84x slower respectively on this microbenchmark. It performs different work (complete reachability verification, reachable snapshot normalization, immutable macrostep data and dispatch). The regression is real even though the APIs are not work-equivalent. Do not interpret it as a pure scheduler efficiency comparison or extrapolate to application latency.

### Composition definition / resource calibration

Root snapshot counts exclude separately verified child declarations; the discovered/edge/work counters include all declarations. The one-shot fan-out and multiplicity dispatch measurement includes create/send/destroy; other dispatch timings reuse an instance. The pure timing always evaluates the initial snapshot.

| Fixture | Root reachable (theoretical) | Discovered total | Explored edges | Work | Define ms | Retained heap MiB | Define peak RSS MiB | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 4 independent five-state members | 625 | 630 | 2,505 | 82,112 | 31.25 | 0.33 | 71.6 | Complete |
| 5 independent members | 3,125 | 3,130 | 15,630 | 556,506 | 134.21 | 1.62 | 105.1 | Complete |
| 6 independent members | 15,625 | 15,630 | 93,755 | 3,609,650 | 671.49 | 7.72 | 208.4 | Complete |
| 7 independent members | 78,125 | 42,311 | 237,769 | 10,000,000 | 1,815.13 | 0.11 | 225.4 | Incomplete |
| 16 synchronized five-state members | 5 | 10 | 10 | 1,525 | 1.04 | 0.02 | 52.3 | Complete |
| 20 nested declarations + root, shared leaf | 5 | 110 | 110 | 45,040 | 12.52 | 0.07 | 64.8 | Complete |
| Fan-out to 64 members + 64 optional skips | 2 | 4 | 2 | 4,104 | 2.62 | 0.07 | 53.3 | Complete |
| 64 repeated forwarded signals | 2 | 69 | 66 | 4,305 | 2.86 | 0.06 | 54.5 | Complete |
| Unknown initial state | N/A | 0 | 0 | 90 | 0.21 | 0.01 | 51.2 | Error |

| Fixture | Pure µs/op | Dispatch µs/op |
| --- | ---: | ---: |
| Independent 4 | 7.92 | 7.22 |
| Independent 5 | 7.33 | 7.40 |
| Independent 6 | 7.66 | 7.90 |
| Synchronized 16 | 36.49 | 37.13 |
| Nested 20 | 144.20 | 144.06 |
| Fan-out 64 | 255.74 | 296.67 (create/send/destroy) |
| Multiplicity 64 | 190.65 | 219.10 (create/send/destroy) |

The failed seven-member fixture does not retain a valid reachable index. Its low post-GC retained heap is not a low peak-memory cost. Keep the existing defaults, rather than increase the limits to fit an exponentially growing model: maxWork 10,000,000, maxDataNodes 100,000, maxDepth 128, maxSnapshots 50,000, maxTransitions 250,000, maxMacrostepWork 250,000. Six independent members are supported on this fixture; seven stop predictably at maxWork. Wide synchronized and deep shared-declaration models fit comfortably. These are representative calibration measurements, not a guarantee of support for every topology of those sizes. Work units are not a wall-time/heap bound; long strings, object allocation, GC, sorting and JS proxies remain relevant. Explicitly tune limits or move verification out of a latency-sensitive UI path when needed. No unchecked execution escape hatch is introduced.

### TypeScript compile cost

Strict NodeNext consumer probes against the built declarations, five fresh compiler processes after one warmup per fixture, `--extendedDiagnostics`, no skipLibCheck. The newer probe also exercises pure initial-state inference, so the standalone comparison is not exactly identical work. The 16-member cases reuse a nested declaration and check a representative member path; the deepest case exercises conservative type fallback without asserting full deep precision.

| Model | Types | Instantiations | Compiler memory KiB | Check s | Total s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Legacy FSM | 29,665 | 35,535 | 136,604 | 0.74 | 0.99 |
| New FSM | 31,823 | 42,701 | 150,225 | 0.78 | 1.03 |
| 16 members, depth 4 | 32,058 | 43,059 | 152,194 | 0.79 | 1.06 |
| 16 members, depth 10 | 32,385 | 45,336 | 155,284 | 0.80 | 1.06 |
| 16 members, depth 16 | 32,584 | 46,386 | 157,384 | 0.80 | 1.06 |

## Mutation review

S5 and the first S6 run each mutate the same 1,844 production mutants. First S6 run included 212 Core tests + 11 Vue tests; the final nested oracle and trailing-hole case were added afterward and are covered by the final CI gate. S5: 1,697 killed, 9 timed out, 135 survived, 3 uncovered, score 92.52%. First S6 run: 1,733 killed, 9 timed out, 99 survived, 3 uncovered, score 94.47%. All thresholds remain unchanged. A timeout is counted by Stryker as detected, but is not a direct correctness assertion.

| Module | S5 | First S6 |
| --- | ---: | ---: |
| Budget | 97.56% | 97.56% |
| Compiler | 94.76% | 96.30% |
| Definition | 85.47% | 91.55% |
| Diagnostics | 100% | 100% |
| Engine | 92.38% | 94.04% |
| Graph | 94.74% | 94.74% |
| Runtime | 90.50% | 90.91% |
| Vue | 100% | 100% |

The 138 original surviving/uncovered mutants were inspected by source location and actual replacement. The first S6 run killed 36 of those (compiler 12, definition 18, engine 5, runtime 1). The remaining 102 in that run are grouped below by mutation IDs from that report (IDs are run-local; not a stable package contract). This is a review of remaining risks, not a claim that every survivor is provably equivalent.

- Definition (25): 1037, 914, 918, 1185, 1004, 1033, 1039, 1057, 1142, 1172 are defensive, unreachable under verified engine invariants, or redundant work/initial data. 940, 942, 944, 954, 960, 968, 1109, 1121, 1150 remove work charges (fine-grained resource-accounting test gaps, not relaxed limits). 958 and 952 affect skip bookkeeping; identical destinations in one batch have identical availability, and duplicated skip occurrences are tested. 1068, 1118, 1159, 1069 change warning text/order; warnings still have verified codes and paths, and exact text/order is not a semantic priority.
- Graph (7): 1614, 1610 defend verified-edge success; 1522, 1523, 1524, 1527 remove checks which the subsequent prototype/descriptor checks and catch also enforce; 1595 changes the generic fallback error path. Public invalid, unknown and unreachable snapshots are covered; the exact proxy fallback path remains a test gap.
- Runtime (22): 1751, 1750, 1762, 1764 concern impossible shape mismatches between captured filters and verified snapshots; 1665, 1666, 1667, 1670, 1685, 1689, 1702, 1709, 1736, 1737, 1738, 1741 are redundant rejection checks or rejections reached through another guard. 1801 is covered by the preceding single-error branch; 1806 and 1862 enqueue/inspect an unavailable sentinel. 1892, 1893, 1896 remove cleanup calls: no observable future event can be dispatched on a destroyed runtime, but these remain memory-retention risks and are deliberately preserved (no GC-sensitive finalization assertion).
- Budget (1): 23 changes an internal RangeError message; negative limit behavior is tested.
- Compiler (29): 71, 823, 832, 881 change internal/error fallback text, path or exception propagation. 171 removes dense-array length validation (added a trailing-hole regression after this run); 192, 219, 726, 725, 740, 741, 77, 78, 104, 580, 671, 849 concern guards redundant with preceding structural checks or impossible selectors. 591, 636, 704, 711, 770, 788 are fine-grained work charges. 63, 66, 67, 68, 69 concern comparator behavior on equal/order-comparison keys; deterministic ordering is tested, not all permutations. 81 changes an exact snapshot depth boundary; max-depth behavior is covered but not every boundary in the structural compiler.
- Engine (18): 1270, 1394, 1427, 1257, 1317 concern defense-in-depth depth checks (public models are separately depth-validated; not all internal checks have independent boundary assertions). 1297, 1303, 1310, 1375, 1212, 1214, 1287, 1288, 1294 concern canonical encoding, ordering or absent cycle metadata. Repeated semantic configurations, multiplicity and reordered snapshots are covered; removing internal tags can remain injective over well-typed shapes. 1490 is the final-signal work charge. 1496, 1353, 1505 alter private result discrimination/extra internal fields; public success/error behavior remains covered.

Fine-grained accounting, diagnostic presentation and internal invariant checks remain areas for future test improvements. Preserve defensive checks and cleanup; do not remove them to raise the mutation score. The remaining mutants are not a proof of bugs or absence of bugs. The independently checked contracts, package smoke tests, coverage thresholds and full CI are the release gates. No version bump or publication is included.
