# Tiny State Machine: R0.5 scalable verification

The accepted design uses a single compiler, pure macrostep evaluator and genuine Definition registry. See [roadmap #99](https://github.com/DevilTea/deviltea-labs/issues/99), [R0 pilot](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7300104849), and [integrated candidate evidence](https://github.com/DevilTea/deviltea-labs/issues/99#issuecomment-7301191626).

## Contract and representation

The verified reachable index is explicit for small or coupled graphs. The product of independently verified child root cardinalities is a conservative upper bound, not a proof of independence. A bound above 256 triggers dependency analysis for models with multiple public events; after partitioning, require at least two groups with public events and an active-member bound above 256. Groups without public events cannot move. This private threshold is a heuristic based on the earlier measured 625-state crossover. No strategy option is exposed. Each public event couples every destination, and each route couples its source and every destination. Nested members are opaque to the parent. Compositions with a completion gate and single connected components use explicit BFS.

For an ungated partition, a root event and its complete internal routing closure touch exactly one group. Other coordinates cannot affect availability or evaluation. Projecting a reachable root path onto each disjoint public alphabet yields reachable local paths; conversely, any combination of local reachable states is reached by concatenating their witnesses. This proves the restricted Cartesian-product representation, not arbitrary compositional verification.

The verifier evaluates local representatives using the original full model, with inactive coordinates at their initial values. The single shared work ledger covers declarations, partitioning, evaluated edges, discovery, diagnostic output and index construction. Original macrostep semantics, signal multiplicity, required/optional delivery, failure frames, and route indices are unchanged. A shortest root error cannot require independent events from other groups. Choose the shortest local witness, then UTF-16 lexical order; incomplete search cannot create a valid Definition.

The root BFS order is the length and lexical order of each shortest witness. The least shuffle of independent local shortest witnesses takes the least available event at each step. Its last event belongs to the group containing the largest event in that witness, so predecessor trees enumerate each product tuple once in BFS order. Lazy iteration can still have a large frontier. An eager dead-end warning is emitted for every actual global dead end, in original order; the extra physical snapshots consume the same budget. There is no silent warning compression.

`materializedSnapshots` replaces the unreleased `reachableSnapshots` field. It counts retained index entries plus additional eager diagnostic snapshots across declarations, including partial verification. `exploredTransitions` counts evaluated enabled macrosteps. The unchanged numeric limits govern physical verification, not logical cardinality. `getReachableStateCount(definition): bigint` returns the exact root count without enumeration; serialize its decimal string at JSON boundaries.

## Prior evidence

The integrated research candidate validated a 16-member five-state independent product (152,587,890,625 root states) using 85 index entries in 4.80 ms, and preserved original semantics in 450 generated differential/oracle cases. See the issue report for raw samples and full candidate patch. These measurements precede the automatic representation selection and public API cutover; they are not a claim about the final build.

Full enumeration and repeated membership queries remain more expensive for the factorized representation. Explicit BFS remains useful for small models and coupled behavior. Cross-edit caching, more general reductions, actual SpecDesk product integration and R1+ are outside this change. No new runtime dependency is introduced.

## Reproduction

Build the isolated comparison entry point (not part of the published package). It exercises the public auto strategy and the private explicit baseline on the same compiler/engine. Use the repository's pinned dependencies and avoid concurrent verification jobs during timing.

```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
out=$(mktemp -d)
pnpm --filter @deviltea/tiny-state-machine exec tsdown ../../../research/fsm-specdesk/integrated-entry.ts --no-config --no-dts --out-dir "$out" --logLevel error
for f in independent-2 independent-3 independent-4 independent-5 independent-6 independent-7 mixed fsm synchronized-16 nested-20 fanout-64 multiplicity-64 invalid-early; do
  for mode in baseline candidate; do
    node --expose-gc research/fsm-specdesk/integrated-benchmark.mjs "$out/integrated-entry.mjs" "$mode" "$f"
  done
done
for f in independent-10 independent-16; do
  node --expose-gc research/fsm-specdesk/integrated-benchmark.mjs "$out/integrated-entry.mjs" candidate "$f"
done
rm -r "$out"
```

The benchmark reports verification work and physical entries, exact logical root count, retained heap and peak RSS, bounded prefix enumeration, lookup, pure transition, dispatch and bounded full enumeration. It does not attempt to enumerate billions of snapshots. Measurements use separate processes, warmup and five samples; timings are descriptive, not performance guarantees.
