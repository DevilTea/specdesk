# M7 — Bounded finite-domain verification

**Status:** Implemented; consumer and differential tests pass. Full workspace and mutation validation are tracked separately.

## Proof strategy

The public synchronous APIs retain their R0 meaning and wire format. Try the original symbolic proof first; only the explicit resource-limit outcome may trigger finite proof. A replay mismatch must remain unverified/unknown, not be hidden by another backend. This conservative dispatch is deliberate; a cost-based selection policy can be benchmarked later.

Finite proof is eligible only when all root inputs have Boolean or enum domains and the Cartesian product is at most 10,000 assignments. It visits the entire product lazily, including the empty product (one assignment). No numeric input is enumerated or sampled. Child numeric values, narrowing and predicates are still evaluated exactly using R0 semantics.

A shared internal budget (20,000,000 work units) bounds finite evaluation, including generator execution, predicate work, literal length and domain membership work. It is not a wall-clock guarantee. Finite analysis shares its fallback budget across targets in a report. Trace collection remains capped at 100,000 events per replay. Exhaustion never yields an absence or equivalence proof from a prefix.

Mandatory verification classifies every raw input as legally accepted, explicitly rejected at the root, undefined contract, or non-total body. A root constraint rejection is not a child constraint fault. Admit a branded immutable handle only after all obligations are satisfied. A concrete violation can still invalidate a definition if other work is incomplete; empty legal domain requires exhaustive absence. Ordinary assertions remain outside mandatory verification.

Finite analysis uses actual traces, assertion replay and counterfactual replay to preserve invocation identity, short-circuiting and lazy bindings. Reachability requires an observed event. Shadowing requires both absence of actual selection and existence of a true counterfactual at the visited node. Assertion faults take precedence over quantifier witnesses; applicability and vacuity retain the R0 contract. A truncated trace without the sought event is not proof of absence.

## Evidence

Pinned SpecDesk fixtures (main 66cb012d) are checked into fixtures/specdesk. Prior R0 failures are documented in specdesk-readiness.md. Tests exercise the public APIs, not the unchecked evaluator. Independent simple table matching enumerates every input combination, validates each match vector, and confirms each reported witness. These probes are reusable but not a SpecDesk-specific runtime API.

| Fixture | R0 createDefinition | M7 createDefinition | Raw inputs checked | M7 gap/pair-conflict/pair-overlap query |
| --- | --- | --- | ---: | --- |
| Git failure | unverified | valid | 22 | complete |
| Project state operations | unverified | valid | 204 | complete |

The pair-existence queries do not replace SpecDesk's exact grouped overlap or hit-policy reports. All 226 match vectors and all six assertion outcomes agree with the independent oracle. Single sequential built-package probe observations: 167/432 ms creation, 5/153 ms evaluation, 434/1406 ms analysis (git failure / project operations). These are not latency guarantees; run under comparable workload before tuning dispatch.

Additional property-based tests compare the finite backend to the original symbolic verdicts under generated valid branch orders, constraints, quantifiers and shadowing. Unit tests cover resource exhaustion, trust boundary, numeric ineligibility, counterexamples, unknown vs mismatch, assertion faults and empty products. No public APIs or runtime dependencies were added.

## Remaining

- Consumer-scale stress and packed verification; full mutation quality gate.
- Behavioral comparison followed by flattening and conservative optimization.
- Document consumer integration and handoff. Do not publish a functional version without authorization.
