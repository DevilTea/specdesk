# Verdifold — R0 Specification and Implementation Baseline

**Date:** 2026-12-06 (Asia/Taipei)
**Status:** Accepted R0 baseline. M1–M6 are implemented and locally verified.
**Project name:** Verdifold (`@deviltea/verdifold`), package in `DevilTea/deviltea-labs`.

This document consolidates the decisions accepted during the design discussion. Normative statements below describe the agreed semantics and architecture. Illustrative wire syntax, unresolved details, and implementation suggestions are explicitly marked; they are not newly approved public contracts.

## 1. Purpose and scope

A Decision Graph is a serializable, composable representation of a pure, deterministic, terminating decision function over a declared input domain. It is stateless and amenable to analysis before execution.

The canonical control-flow representation is a directed acyclic graph (DAG). Decision trees, paths and decision tables are derived views, not competing canonical formats. Shared downstream nodes need not be duplicated.

R0 includes schema, exact values and predicates, definitions, composition, structural and semantic validation, evaluation and trace, graph and path inspection, reachability, branch shadowing, effective conditions, witnesses and assertion verification.

Out of scope: arbitrary computation, arithmetic, user-defined predicates/operators, embedded executable functions, external effects, mutable state, cycles/recursion, implicit data acquisition, automatic optimization, graph flattening, and behavioral equivalence/diff (the latter group belongs to the subsequent R0.5 feature phase). External calculations and external data must be supplied as inputs.

## 2. Semantic value model

| Domain | Meaning |
| --- | --- |
| boolean | true, false |
| integer | Arbitrary-precision mathematical integers |
| number | Arbitrary-precision finite decimals, including all integers |
| enum | Explicit finite set of permitted values |
| record | Closed record of scalar fields, supported as output |

Integer is a subset of number. Numeric comparisons are exact, including mixed integer/number comparisons. No IEEE 754 rounding or implicit JS coercion is part of the semantic model. Serialized numeric literals carry their domain and an exact decimal string, e.g. `{"type":"integer","value":"100"}` and `{"type":"number","value":"0.125"}`.

Input and output contracts are strict: no implicit default, missing/optional input, extra record fields, or coercion. A return value of a compatible broader domain may narrow to an integer or a subset enum only when proved to belong to the required domain. Incompatible value kinds are rejected structurally.

The decimal lexical grammar and normalization rules are defined in [R0 wire format](wire-format.md), accepted at M1.

## 3. Definition model

The accepted definition-level fields are:

| Field | Role |
| --- | --- |
| inputs | Declared input domains |
| constraints | Conjoined assumptions over inputs (the legal input domain) |
| output | Output domain/shape |
| defs | Lexically scoped nested decision definitions |
| bindings | Named immutable expressions |
| entry | Entry node reference |
| nodes | Directed control-flow graph |
| assertions | Optional quantified relational properties |

A contract defines allowed inputs and allowed outputs. Relationships between inputs, bindings and results that express business guarantees belong in assertions rather than arbitrary code.

Nodes select ordered branches and eventually produce a result. Branches use first-match semantics; fallback covers the case in which preceding branch conditions do not match. An edge exists independently of another edge with the same destination. Source-level nodes may be unreachable; reachability is not equivalent to structural validity.

The canonical serialized field spellings are documented in [R0 wire format](wire-format.md), accepted at M1.

### 3.1 Expressions and predicates

Known expression forms from prior design examples:

```text
{ input: 'x' }
{ binding: 'tier' }
{ op: 'call', decision: 'membership', args: { /* explicit mapping */ } }
```

These are serializable data, not JS functions. Calls may be used wherever the corresponding expression/domain is permitted, including predicates, arguments, results, bindings and assertions.

The fixed predicate vocabulary is `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `all`, `any`, `not`. There are no user-extensible operators. Logical evaluation respects order and short-circuiting. Type compatibility is checked before evaluation, with proof-dependent narrowing deferred to semantic verification.

### 3.2 Composition and lexical scope

- Decision-name resolution starts in the current definition's `defs`, then searches lexical ancestors. Nearest declarations shadow outer ones.
- Resolve names at declaration sites, not dynamically at call sites.
- Forward references are allowed; cyclic definition dependencies are not.
- A caller cannot access a sibling definition's internal `defs`.
- Value scope is separate: inputs and bindings are local to the current decision; there is no implicit capture of parent values.
- Pass every required argument through explicit mappings.
- Bindings are pure immutable lazy memoized expressions, evaluated at most once per invocation when demanded; forward references are allowed, cyclic binding references are not.
- Distinguish definition identity, invocation occurrence, and binding identity. Separate calls to the same definition do not share invocation-local memoization.

The combination of acyclic control-flow, call and binding dependencies with finite pure primitives guarantees termination of expression/control-flow evaluation; it does not imply a practical upper bound independent of graph size.

## 4. Definition creation and validity

All R0 core APIs are synchronous. External WASM initialization, asynchronous dependencies and Worker orchestration are outside the R0 core. Do not add public solver injection or an async overload preemptively.

`createDefinition` runs:

1. Schema validation
2. Structural validation
3. Reference and scope resolution
4. Domain/type compatibility checks
5. Symbolic lowering
6. Mandatory semantic verification

Structural errors are checked even in unused nodes, bindings and definitions. Semantic demands are path-sensitive: an undemanded binding or unselected branch must not be treated as an executed program. Verify the input contract is defined across its declared raw domain, the legal input domain is nonempty, and execution on legal inputs is total and produces a value in the output contract. Demanded calls must satisfy their input contracts; proof-dependent argument and return narrowing must be discharged.

An assertion's failed business property is not by itself an invalid definition. An assertion's structural errors are definition errors; assertion evaluation contract violations are reported as invalid assertion outcomes.

Conceptual public result union:

```text
type CreateDefinitionResult =
  | { valid: true; status: 'valid'; data: ValidatedDefinition; diagnostics: Diagnostics }
  | { valid: false; status: 'invalid' | 'unverified'; diagnostics: Diagnostics }
```

A confirmed violation takes precedence over an unknown verification outcome; if all mandatory obligations are proved, the result is valid. If a mandatory obligation cannot be decided and no violation has been confirmed, the result is unverified. Neither invalid nor unverified is eligible for public execution.

Validated definitions are immutable snapshots and trusted runtime handles. Mutable aliases and serializing/deserializing an object cannot bypass validation. Serialized definitions must be validated again. Enforcement mechanism (such as private ownership/branding) is an implementation detail, not a new public API.

Diagnostics use stable codes, severity, source paths, messages, optional related paths and typed details. Where relevant attach invocation identity and witness evidence. Preserve distinguishable failures: malformed syntax, missing reference, cycle, incompatible type, quantified counterexample, incomplete verification, invalid runtime input, and internal invariant violation.

`inspectDefinition` supports draft structural/graph inspection without granting validated status or execution guarantees.

## 5. Evaluation and trace

`evaluate` accepts a validated definition and strict input values. No implicit conversions or modification of the definition/input. Results are Result-oriented:

```text
type EvaluationResult<T> =
  | { success: true; output: T; terminal: AnalysisTarget }
  | { success: false; diagnostics: Diagnostics }
```

A business outcome (e.g. denied) is a successful evaluation if it is a legitimate output. An input contract violation is not a business outcome. An invariant failure indicates an implementation defect, not a legal terminal value.

`trace` and `evaluate` use the same engine. For identical definition and input, tracing must not change the evaluation result. Trace is an ordered event sequence recording actual execution, including invocation start/end, input checks, node entry, predicate evaluation, branch selection, binding evaluation/reuse and result production. Source path and invocation path provide context; nesting is reconstructible from those identities.

Do not log skipped conditions or bindings as evaluated, mark skipped conditions false, or attach nondeterministic timestamps. Trace truncation is explicit and cannot affect execution results.

## 6. Symbolic semantics

Use an internal symbolic DAG, not eager full path enumeration. Each symbolic value has a value expression and a definedWhen guard; predicates preserve first-match, short-circuit and lazy demand semantics.

Resolve lexical references before lowering. Lower invocations using distinct occurrence identities. Preserve conditional value semantics using guarded equality and fresh variables when normalizing ITE expressions. Record output is scalarized by fields internally.

Contract definedness, nonempty legal domain, totality and output membership are separate obligations. Domain membership/integrality may appear in the internal solver IR without extending the public predicate vocabulary.

Verify via satisfiability of the negated obligation under the appropriate domain and guards. A satisfying assignment provides evidence of violation; UNSAT discharges the obligation; UNKNOWN does not.

## 7. Dedicated synchronous solver

Solver is independent of the Decision Graph schema and evaluator. R0 includes a dedicated solver, with no SMT runtime dependency.

- Separate logical search from theory reasoning; avoid eagerly expanding to DNF.
- Encode order constraints as non-strict/strict directed edges, equality as reciprocal inequalities; branch on disequality where necessary.
- Detect contradictory strict cycles.
- Handle finite boolean/enum domains and exact mixed integer/decimal order constraints, including integrality and nonintegrality requirements.
- Project dense-number constraints to integer anchors. The original Bellman–Ford proposal was refined for the order-only theory in M4: SCC condensation detects contradictory strict cycles and a topological pass propagates exact lower bounds with integer-anchor rounding. See [solver](m4-solver.md).
- Begin with recomputed theory closure rather than speculative incremental optimizations. M6 memoizes repeated signed formula goals within each search branch, without sharing mutable theory state across alternatives.
- Construct actual exact witnesses; choose finite decimals within open dense intervals when needed.
- Return SAT with witness, UNSAT, or UNKNOWN with reason. Enforce explicit resource budgets; exhausted or unsupported work never masquerades as a proof.

Finite representative models and Z3 are independent development/test oracles, not production solver dependencies. A finite reference model must preserve relevant equality/order relationships, integer membership and sufficiently many representatives per gap (not just one per interval when multiple variables can be compared). Independently replay returned witnesses.

This is an accepted solver direction, not a proof that all integration cases have already been implemented correctly.

## 8. Graphs, paths and analysis

### 8.1 Target identities

Conceptual identity:

```text
type AnalysisTarget = {
  path: SourcePath
  invocationPath: readonly SourcePath[]
}
```

Source paths identify the source structure and invocation paths distinguish occurrences in the immutable snapshot. Targets may identify nodes, selected branches or tested conditions, bindings, invocation occurrences or results. A tested condition and a selected branch have different reachability meaning.

### 8.2 Graph and path inspection

`getGraph` supports control-flow, decision-dependency and data-dependency projections. Declared unused/unreachable structures remain visible.

`getPaths` enumerates structural paths, distinct by edge sequence rather than only node sequence. Return node and edge identities, condition and terminal. Structural existence is not feasibility. Composition is not flattened by default; path limits must produce explicit incompleteness.

Effective conditions represent a source-referential DAG, with invocation/scope context, preserving equivalence within the valid input domain. Do not expose the internal symbolic solver IR as the public condition format.

A decision table is a derived view and retains effective conditions and result expressions. A result expression need not be a constant.

### 8.3 Analysis reports

`analyze` is a typed query API, e.g. a reachability query. Reports contain complete/incomplete status, individual results and diagnostics. Preserve conclusive items even if other items exceed a budget. A malformed selector is a query error, not an unreachable result.

Reachability verdicts: reachable (with witness), unreachable (proved), unknown (with reason). R0 includes unreachable and shadowed-branch detection; do not infer automatic behavior-preserving deletion or simplification.

Witness/counterexample evidence ordinarily contains exact input and output values, revalidated through evaluation where applicable. Failures such as input-contract and assertion-expression violations need diagnostic context: they cannot all be replayed as successful ordinary evaluations.

### 8.4 Assertions

Assertions are quantified over the legal input domain using `forall` and `exists`, an optional `when` guard and an `assert` predicate, reusing the predicate vocabulary and permitting inputs, bindings and result fields as agreed.

| Quantifier | Satisfied | Violated |
| --- | --- | --- |
| forall | No applicable input falsifies the assertion; report vacuity separately | Counterexample |
| exists | Applicable satisfying witness | No applicable satisfying input exists |

Additional verdicts: unknown (proof incomplete), invalid (assertion evaluation/contract violation). Vacuity can itself be true, false or unknown when applicability cannot be determined. An unsatisfied existential assertion is an UNSAT finding, not a single counterexample input.

An ordinary failed assertion is an analysis result rather than a mandatory createDefinition failure; structural validity remains mandatory.

## 9. R0 public surface

| API | Responsibility |
| --- | --- |
| definitionSchema | Serialized definition schema |
| createDefinition | Synchronous creation and mandatory semantic verification |
| inspectDefinition | Draft structural/graph inspection |
| evaluate | Execute validated definition |
| trace | Execute with deterministic observational events |
| getGraph | Graph projections |
| getPaths | Structural paths and derived conditions |
| analyze | Reachability, shadowing, assertions and evidence |

The wire field spellings are accepted; function overloads and event discriminants are finalized against canonical fixtures as their milestones are implemented. This table does not add undocumented overloads, APIs or public dependency-injection hooks. Behavior comparison/equivalence is deferred.

## 10. Implementation roadmap (RM1–RM8)

Use M1–M6 as local milestone aliases for the six previously accepted R0 implementation milestones (formerly labeled R0.1–R0.6), to avoid confusing the fifth milestone with the later R0.5 feature phase. This is a documentation clarification, not a scope or version change.

| Milestone | Deliverables | Completion gate |
| --- | --- | --- |
| M1 | Specification, schema, exact value model, predicate semantics, diagnostic primitives, fixtures | Exact serialization and comparison; domain/predicate test suite |
| M2 | Scope, references, topology, dependencies, cycles, structural type validation, inspectDefinition | Invalid structures rejected even when unused; proof-dependent checks distinguished |
| M3 | Internal evaluator, contracts, composition, lazy binding, trace | Determinism, short circuit, invocation isolation, trace equivalence; only internal execution before M4 |
| M4 | Dedicated solver, symbolic lowering, mandatory verification, createDefinition | Independent oracles agree on conclusive tests; witnesses replay; unknown fails closed; validated snapshot cannot be mutated |
| M5 | Graph, paths, reachability, shadowing, assertions, effective conditions | Correct occurrence identity, feasibility, vacuity, partial reports and evidence |
| M6 | Integration, package/toolchain, performance, documentation | End-to-end differential tests, typecheck, package/runtime tests, deterministic behavior and documented limits |

Dependency direction: Schema/Values/Predicates → Structural Validation → independently Evaluation Engine and Symbolic Lowering. Solver depends on the value/theory layer rather than the graph. Semantic Verification depends on Lowering and Solver; createDefinition depends on validation. Public Runtime depends on a validated definition and evaluator. Analysis may use verification and evaluator evidence. Graph Inspection depends on structural information.

The evaluator and symbolic lowering must follow the same specification but remain independent implementations so differential tests can detect discrepancies. Do not give the evaluator a solver dependency. Do not expose unchecked internal evaluation publicly.

## 11. Verification strategy and release gates

- Example tests: semantic truth tables, diagnostics, invalid domains, priority, fallback, lexical shadowing, forwarding, cycles, and contract edge cases.
- Property-based tests (fast-check): exact values; predicate and scope invariants; valid generated graphs; determinism; serialize/validate round trips; witness replay; evaluate vs trace equivalence.
- Differential tests: independent evaluation against lowering; dedicated solver vs finite model and Z3 on conclusive queries; end-to-end generated definitions against both evaluator and solver.
- Exhaustive finite tests for appropriately bounded finite domains.
- Mutation tests (StrykerJS): detect corrupted predicate semantics, guard handling, scope resolution, contract checks, solver contradictions and witness generation.
- Type tests, lint, typecheck, build, Node/browser package integration, and tree-shaking checks.
- Benchmarks: small & large DAGs, shared subgraphs, nested calls, solver branching, exact decimal sizes, worst-case budgets. Report workload, runtime, baseline, results and unknown rate; do not invent a performance guarantee.
- Adversarial tests: stable snapshot ownership, malformed data, unsafe object keys, resource limits, partial results, and failure isolation. No test-only validation bypass in public exports.

Critical regression fixtures:
1. Adjacent integer bounds and dense decimal intervals.
2. Equality of mathematically equal mixed numeric values with different serialized representations.
3. Mixed integrality/nonintegrality contradictions.
4. Short-circuit prevents a failing call or binding from being demanded.
5. Earlier matching branch shadows later branches.
6. The same child decision invoked with different arguments creates distinct occurrence evidence.
7. A structurally invalid but unused node, binding or nested definition is still rejected.
8. A demanded call outside its legal domain causes semantic validation failure.
9. A universal assertion with an unsatisfiable guard is vacuously true.
10. Exhausted budgets cannot produce validated definitions or UNSAT by default.
11. Trace truncation does not change evaluation.
12. Parallel edges to the same node remain different structural paths.

Tests provide regression evidence, not a mathematical proof of the implementation. The prior PoCs separately evaluated solver, domain constraints and lowering; their reported comparisons were encouraging but not integrated with the complete canonical schema and production exact numeric model. Their historical results do not certify R0.

## 12. Implementation readiness and unresolved details

Accepted: core behavioral model, synchronous API direction, dedicated solver design, validation/evaluation separation, analysis/trace design, and roadmap. M1–M3 are complete and accepted; M4 solver, mandatory verification, and validated execution are implemented, tested and accepted. M5 graph, path and analysis APIs are implemented, tested and accepted. M6 local integration, performance and quality validation is complete: the configured full-source mutation gate passed at 90.16%. Runtime value/trace spelling is accepted. M4 implementation details are documented in [solver](m4-solver.md) and [verification](m4-verification.md).

M1 resolved the serialized schema, fixtures, and decimal grammar. Concrete APIs are finalized as their respective milestones are implemented. Where a genuinely new important public contract is needed, record it as a proposed delta rather than silently approving it. Internal representation, file organization, exact data structures, and testing machinery are implementation details constrained by the above requirements.

Repository/package identity is now established: Verdifold in the DevilTea Labs monorepo. The R0 implementation and its npm release preparation are reviewed in the feature pull request. The registry bootstrap is described in the [release procedure](../../../docs/migration/release-cutover.md).

M5 concrete report and selector contracts are documented in [analysis](m5-analysis.md). M6 validation is documented in [validation](m6-validation.md). Local validation has passed. Avoid expanding R0 unless an actual inconsistency or infeasibility is discovered.
