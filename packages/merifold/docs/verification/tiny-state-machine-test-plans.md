# Tiny State Machine: R2 model-based test plans

Accepted scope: [roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99), informed by the [initial R2 pilot](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7305328114) and [interleaving follow-up](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7305928807). Base is merged R1 main 39b2d776db469b838d695a90d491e035dccc6128.

## Contract and correctness

Generate immutable JSON-compatible test material from a genuine verified root definition using the existing evaluator, exact dependency partition, and verified reachability/availability. No Config/schema/runtime change, new dependency, test execution or actual coverage assertion. See Core README for the public contract.

The BFS predecessor tree records the first shortest path to each discovered snapshot under UTF-16 public event order. Appending each enabled edge covers every reachable edge in a completed representative scope. All disabled probes are terminal, distinct from legal paths. Compaction marks an incoming witness case as subsumed only after successfully emitting a longer case that checks the entire witness prefix. A finite retained extension therefore observes every removed case, provided each reset is equivalent and every prefix is checked. All negative probes survive. The generation ledger charges candidate paths before compaction; compaction reduces resets and serialized output, not exploration or repeated-run evidence.

For an ungated independent partition, exact global state cardinality is the product of the group cardinalities; global edge cardinality is the sum of each group edge count multiplied by the cardinalities of all other groups. Disabled pairs equal root state count times declared event count minus enabled edge count. Use exact integer arithmetic and decimal strings for transport. A selected pair retains both complete routing groups and never redefines independence. The global denominator remains known after all groups complete even if a later pair exhausts the budget. Per-scope counts describe the representative subgraph; root planned counts deduplicate emitted global state/event observations. An incomplete plan may contain an already emitted target beyond its discovered-snapshot cap; the cap limits retained exploration, not the number of observations in already valid cases. No incomplete result is promoted to complete.

## Verification

- Core 285/285 tests, including 13 new test-plan tests. Independent bit-vector oracle across 120 generated models checks shortest ordered paths and exact cardinalities; replay checks all expected observations and unique planned counts. Boundary cases include routing/final signals, dormant groups, aliases/duplicate pairs, reserved and empty keys, genuine-definition identity, JSON roundtrip, immutable data, disabled probes, all shared limits and partial scopes.
- Independent imperative bit-vector app detects an injected cross-group fault with the selected pair plan; the isolated plan misses it. Research pilot evidence for other injected faults remains separately linked above. No real browser, actual concurrency, SpecDesk integration or external runner published in Core.
- Workspace 416 tests / 30 files; V8 statements 96.89%, branches 94.41%, functions 99.04%, lines 96.79%. New plan module 97.84% statements, 95.08% branches, 100% functions, 97.74% lines. `pnpm check` and `pnpm docs:build` exited zero. Packed Core/Vue ESM identity, TypeScript positive/negative contracts, schema/peers/runtime passed.
- Mutation gate includes all existing modules and the new plan module, unchanged global 90% threshold and 40-minute CI job limit. Final mutation evidence belongs to the PR.

## Production benchmark

AMD Ryzen 5 3600 VM, Node 24.20.0; actual compiled package, sixteen independent five-state cycles. Exact root states 152,587,890,625, exact root enabled edges 2,441,406,250,000. One warmup and median of five single generation calls, excluding define and JSON serialization. Sizes are UTF-8 bytes of serialized report. Single observations, not time guarantees.

| Plan | Discovered | Evaluated | Candidates | Retained | Work | Unique planned states/edges | Median ms | JSON bytes |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| Global capped (incomplete) | 100 | 121 | 122 | 122 | 24510 | 101/121 | 5.896 | 118895 |
| Groups | 80 | 80 | 96 | 96 | 27457 | 65/80 | 4.338 | 128282 |
| One selected pair, compact | 105 | 130 | 147 | 42 | 41009 | 81/120 | 7.184 | 122102 |
| All 120 pairs explicitly selected | 3080 | 6080 | 6216 | 6216 | 1653697 | 1985/4880 | 270.437 | 15409796 |
| All pairs, compact | 3080 | 6080 | 6216 | 3136 | 1653697 | 1985/4880 | 292.951 | 9213083 |

Compaction removes 49.5% of cases and about 40.2% of serialized bytes with the same planned coverage. It does not reduce generation work or measured generation time. Full output repeats expected snapshots and can be large. Work bounds generation, not serialized bytes or external wall time. No claim of test execution or global coverage from these benchmark plans. Core ESM output 86.51 kB / gzip 20.52 kB versus R1 76.28 / 18.29 kB; existing root export retained without new runtime dependency. No version bump or release.

Reproduce:

```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --filter @deviltea/tiny-state-machine build
node research/fsm-specdesk/test-plan-benchmark.mjs
pnpm check
pnpm docs:build
pnpm test:mutation
```

Remaining limits: root-only public macrosteps, no nested declaration coverage, no untrusted plan import parser or external execution evidence tracker, no automatic pair/risk selection or all-history enumeration. External artifacts must pin exact spec revision and adapter/runner versions. Actual app observations must come from the implementation; passing plan generation is not passing conformance.
