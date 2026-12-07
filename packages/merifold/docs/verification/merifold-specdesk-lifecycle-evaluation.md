# Merifold 0.2.0 and the SpecDesk Lifecycle: boundary and evaluations

Context: [#112](https://github.com/DevilTea/deviltea-labs/issues/112) lists what the 2026-12-02 SpecDesk Lifecycle spike found missing in merifold 0.1.0. Evidence is in `research/specdesk-lifecycle-spike/`. SpecDesk decision D234 originally put every missing analysis into merifold. On 2026-12-02 the owner approved a narrower boundary instead, and SpecDesk revised D234 to match (specdesk `c0e4a90d`).

## Boundary rule

The rule follows the #99 tool-responsibility isolation. An analysis belongs in merifold only if at least one of these holds:

1. It needs merifold internals: shared budgets, factorization, plan provenance, or the genuine definition registry.
2. It depends on merifold-owned Config reference grammar.
3. It fixes a general defect in an existing merifold contract.

Anything that can be built on the public graph API (`getReachableTransitions`, `transition`, `getEnabledEvents`, `getObservables`, plan JSON) stays with the consumer.

## Outcome per #112 item

| #112 item | Owner | Delivered or reason |
| --- | --- | --- |
| Atomic rename | merifold | `renameConfig`, by rule 2 ([verification](merifold-rename.md)) |
| Rename-aware compare and impact | — | No new API: rename the old Config, then compare, or regenerate the old plan |
| Diff and impact with added members | merifold | `alignment: 'project'`, by rule 3 ([verification](merifold-projected-alignment.md)) |
| Selectable coverage criteria | merifold | `coverage: { kind: 'effects' }`. Rule 1 applies because plan provenance gates impact analysis ([verification](merifold-effects-coverage.md)) |
| Folding (projection plus state merge), refinement consistency, hiding events | SpecDesk | Computable from public reachable transitions. The folded graphs are small, and trace inclusion and edge deltas are ordinary automata operations. `compareBehavior(abstract, refined)` returning `root-kind` is correct, because it is not a refinement relation. Spike prototype: `lib/fold.mjs` |
| Event initiator and escape using only user-unconditional events | SpecDesk | The owner decided that Config stays unchanged, and the initiator taxonomy and "condition event" belong to SpecDesk. This is a reverse BFS over public reachable transitions restricted to a SpecDesk-chosen event set. Spike prototype: `lib/escape.mjs` |

## Evaluated items

- **Transition metadata.** Not added to Config, by the owner's decision. `on` values stay target strings. External anchors are keyed by public event, `member=state`, or declared transition (source, event). The `renameConfig` `changes` list reports every rewritten location, so external anchors can be updated in the same step.
- **Guards, counters, time, history.** No authoring helper is added. A helper that compiled guards into Config would be a second authoring language. It would also tempt runtime evaluation of data predicates, which conflicts with the pure-data Config and the single-scheduler invariant. The supported pattern is the one the spike used: named condition events (for example `approvalsSatisfied`, `pushRetryExhausted`) whose truth is owned by a SpecDesk condition Rule or decision table (SpecDesk D232, D235), together with self-loops where a guard only blocks.
- **Unbounded-cardinality subjects** (each conflicting resource, each approver). These stay in the integration layer as named aggregate events, such as "last conflict resolved". Merifold remains finite and has no dynamic members.

## When to revisit

Revisit moving folding or controllability into merifold if either of these happens:

- a second consumer needs the same analysis;
- Lifecycle models grow beyond what root enumeration can handle, so that the analysis needs merifold's factorization or shared budgets.

Either would satisfy rule 1 or show that the analysis is a general contract.
