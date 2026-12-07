# Merifold: event-effect test-plan coverage

Contract: [#112](https://github.com/DevilTea/deviltea-labs/issues/112), item 4, as narrowed on 2026-12-02 (see `research/specdesk-lifecycle-spike/README.md`). Merifold owns this because it extends the existing generator. A plan computed outside merifold cannot be passed to `analyzeTestPlanImpact`, which accepts only genuine plans.

## Contract

`generateTestPlan(definition, { coverage: { kind: 'effects' } })` explores the verified root graph with the same BFS and UTF-16 event order as global coverage. It emits one case per distinct event effect.

- **Effect.** An effect is the public event plus, for each direct member that receives the event or whose state differs between the macrostep's source and target snapshots, the member state before and after. Route-driven net changes are included and self-loops count. A member that changes and reverts within one macrostep is not observable at step level, so it does not count. A member state is an FSM state or a nested composition snapshot. For an FSM root, the effect is the event with the root state's source and target.
- **Paths.** The first occurrence of an effect in BFS order gives the shortest path, with a lexical tie-break.
- **Initial case.** There is no initial empty case.
- **Negative probes.** With `includeDisabled`, one terminal probe is emitted per disabled event and current state of its receiving members.
- **Compaction.** `compact` drops a legal case whose path is a strict prefix of another case. A probe's legal prefix counts, as in global compaction. Probes are always retained. Every case path is the BFS-tree path of its source entry plus one event, so this needs only two things: marking each case's source path, and dropping legal cases whose edge is the tree edge of a marked entry. The work is linear and charged.
- **Reporting.**
  - The plan reports a single `global` scope with the global denominators.
  - `planned` counts unique states, edges and probes over every step of the retained cases, which is the same meaning as for the other kinds. Partial plans keep this property.
  - Step keys are collected before a candidate is published, so a budget stop never leaves a partial case.
  - `statistics.generatedCases` is the number of effects (plus probes) before compaction.
- **Unchanged.** Config, schema, the runtime, the other coverage kinds and the plan format version (2) do not change.

The effect definition was chosen by measurement. On the SpecDesk change-set fixture, spike's receiver-only definition and this receiver-or-changed definition both give 52; the fixture has no routes. With routes, the receiver-or-changed definition also distinguishes route-dependent outcomes of the same event.

## Verification

- 11 new tests in `model-test-plan-effects.unit.test.ts`. They cover:
  - exact case paths for an FSM with self-loops and for routed compositions;
  - nested composition members keyed by their whole member snapshot;
  - net-change keying when a route changes a member and reverts it within one macrostep;
  - probes, checked against the oracle for both FSM and composition roots;
  - compaction, including a legal case covered only by a probe prefix, and linear charged compaction work (exactly one unit per marked entry on a 200-step chain);
  - `planned` checked against an independent replay with the public API, for full plans and for partial plans stopped at several `maxCases`, `maxSnapshots` and `maxTransitions` values;
  - every smaller work cap returning `incomplete` and replaying identically at the exact cap;
  - an empty model and unknown kinds rejected;
  - the impact analysis accepting the plan.
- Independent oracle: BFS with the public graph API, followed by a per-signature choice of the shortest path with lexical tie-break. It agrees on the routed fixtures and the SpecDesk fixture. Two fast-check properties use seed 20261203 with 200 runs each: one over random FSMs, and one over random compositions with optional routes and nested members, with and without probes, which also checks `planned` for compacted plans.
- Independent review fuzzing (PR #116) compared the implementation with a brute-force oracle that uses only the public API. It ran 4,608 random valid models with nested members and routes, in every flag combination, plus 42,656 partial-limit settings. Case paths, `generatedCases`, `planned` and denominators all agreed, and global/groups output was byte-identical to main. The review also found that compaction was cubic and uncharged. Compaction now marks tree paths: on a 1,500-step chain it went from 31 s to 0.4 s, and the added work equals the chain length.
- SpecDesk acceptance (`fixtures/specdesk-lifecycle/rename-before.json`):

  | Plan | Cases |
  | --- | --- |
  | Global compact | 160 |
  | Effects | 52 (longest path 10) |
  | Effects, compact | 40 |

  The 52 effects plan is about 159 KB of JSON, against 468 KB for global. Its retained cases exercise 54 of 187 root edges.
- Merifold suite: 373/373 after rebasing on #114 and #115. Packed consumer contracts include an effects plan, and type contracts reject `pairs` on effects coverage.
- Stryker on `model-test-plan.ts`: 86.92% on this branch against 85.13% on main.
