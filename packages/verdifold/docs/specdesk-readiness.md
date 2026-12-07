# Verdifold 0.1.0 — SpecDesk integration readiness

**Status:** Release goal accepted by owner; research findings and proposed gates below are not new public API decisions. No change to SpecDesk is authorized or made by this work.

## Consumer baseline

Read-only inspection of DevilTea/specdesk main at `66cb012d2706fbad9a21c63efd2dff49fed74b11`:

- `docs/rfc/domains/11-semantic-spec.md`, §8 (D235, D241, D250, D263, D282): finite decision tables are authoritative Rule/Clause content, including unfinished drafts, with first, unique and deny-overrides hit policies. The checker distinguishes gaps, overlaps, contradictions, unreachable and always-ineffective rules, guard occurrence/absence, infeasible combinations, resolved Lifecycle domains, and incomplete analyses.
- `src/platform/semantic/decision-table.ts`: max 10,000 combinations, 64 conditions, 64 outputs, 1,000 rules and infeasible entries, 64 guards.
- `src/platform/semantic/decision-table-check.ts`: current checker uses bit-mask Cartesian enumeration; its detailed report contains combinations and row identities, not just a boolean verdict or one witness.
- Fixtures `tests/fixtures/decision-tables/{git-failure,project-state-ops}.json`. The latter resolves Lifecycle references using the fixture's state dictionary; actual cross-model reachable combinations remain a SpecDesk responsibility.

The consumer must decide how or whether to replace decision tables with decision graphs. Do not change its RFC, storage format, policies or diagnostics here. Verdifold should supply reusable reasoning primitives, not encode SpecDesk-specific lifecycle, persistence, review or permission rules.

## Empirical integration gap (R0)

Ran temporary probes against the built R0 public API, then against the independent concrete evaluator after successful structural inspection. All timings are single-run observations on agent-01, not benchmark guarantees.

| Fixture | Rules | Raw combinations | Feasible combinations (fixture assumptions) |
| --- | ---: | ---: | ---: |
| git-failure | 12 | 22 | 17 |
| project-state-ops | 64 | 204 | 170 |

1. Constant-result graph with existential assertions over rule match predicates (gap, differing-output pair, same-output pair). Structural + mandatory verification succeeds, but *all three* R0 queries in each fixture return unknown / ANALYSIS_INCOMPLETE. The same-output pair query is pair existence, not the exact grouped overlap classification in the consumer checker.
2. Composed graph returning a record of each independent rule's Boolean match and an infeasibility marker: both public createDefinition calls return unverified / VERIFICATION_LIMIT.
3. The same composed graph resolved structurally and evaluated directly over all raw combinations: zero mismatches against independently evaluated table matches. Git failure: 10 ms resolve, 9 ms evaluation; project-state-ops: 24 ms resolve, 171 ms evaluation. Internal-only feasibility experiment; never expose unchecked evaluation publicly.
4. Workaround with one separately validated Boolean graph per row plus infeasibility marker: public createDefinition and evaluate succeeded for all 226 raw combinations and all match fields, zero mismatches. Git failure: 17 ms creation, 14 ms evaluation; project-state-ops: 30 ms creation, 335 ms evaluation. Workaround is not the desired compositional interface; it proves the underlying wire representation is expressive.

The current solver does not reliably handle even these small finite-domain composed graphs. Increase-budget-only is not a satisfactory solution. Finite inputs offer an exact alternate verification route: exhaustively evaluate the product of finite root domains, while retaining explicit budgets on combinations and total evaluator work, plus a symbolic backend for numeric or larger domains. Investigate cross-checking both backends and maintaining witness replay; ensure no partial search is reported as a proof. Do not silently change the public meaning of valid/unverified or the rule that evaluation requires a validated handle.

## Proposed release acceptance

- **Consumer representability:** real SpecDesk-sized decisions, enum inputs, multi-field outputs, composition, reachability and guard-like properties. Explicit modeling of draft gap/conflict outcomes (e.g. tagged outputs or a separate analysis view) without admitting unchecked runtime execution. Handle all-infeasible inputs as a deliberate distinct outcome.
- **Scale:** those pinned fixtures must verify and analyze conclusively under default budgets, including representative edits introducing and removing defects. Test larger finite cases against documented limits; compare a baseline and document latency, memory and incomplete results. Do not promise all combinations of the consumer's maximum size limits.
- **Semantic comparison:** meaningful directional domain/behavior diff, with witnesses replayable by the public API. Cover composition, enum reorder, exact numeric semantics, record fields, constraints, and separately report unsupported domain changes. No false equivalence on incomplete analysis.
- **Transformations:** bounded flattening and conservative optimization with trustworthy semantic verification, explicit limitations, and source provenance. Do not sacrifice the authored graph for optimization.
- **Consumer contract:** exercise the final packed tarball from a separate consumer (Node 22/24, TypeScript 6, browser as appropriate). Use actual realistic fixtures, independent finite oracle comparisons, property-based tests and full mutation gate >=90%; review regressions and surviving critical mutants. Never lower gates to pass.
- **Handoff:** document public APIs, wire format, invariants, backend dispatch and proof boundaries, diagnostics and limits, recipes for authoring draft/validated graphs, equivalent transformation examples, test/benchmark reproduction, and known limitations. Provide a pinned release candidate, first functional release only after explicit authorization.
