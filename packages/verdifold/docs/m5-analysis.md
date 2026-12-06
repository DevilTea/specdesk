# M5 — Graphs, paths and analysis

These synchronous APIs accept an owned `ValidatedDefinition`. Use
`inspectDefinition` for structural inspection of an unvalidated draft.

## Graph and path queries

```ts
getGraph(definition, 'control-flow')
getGraph(definition, 'decision-dependency')
getGraph(definition, 'data-dependency')
getPaths(definition, { scope: [], maxPaths: 1000 })
```

Graph queries return the same declaration-level vertices and edges as structural
inspection, including unused structures. They return independent copies, not
references to mutable internal graph data.

Path reports enumerate entry-to-result paths in case order, then fallback.
They retain the entry edge and every selected edge source path, so two
branches leading to the same node remain distinct. The terminal and result
expression are returned without assuming the expression is constant.
Composition is not flattened: `scope` selects one declaration with an absolute
source path, defaulting to the root.

The `conditions` array is a source-referential DAG. Each path's `condition`
is an index into this array; `predicate` references the original predicate by
source path in the report scope. Evaluate `all` operands in order with
short-circuit semantics. Each case includes negations of predecessors, and
fallback includes all predecessor negations. Conditions are relative to
the declaration's legal inputs. A structural path need not be feasible.
The path's terminal, condition and expression are sufficient for a derived
decision-table view without another public API.

The default maximum is 1,000 paths; a separate internal work bound protects
large/deep enumerations. Truncation returns an incomplete report with the
paths already produced. An exact count equal to the requested limit is
complete if enumeration finishes.

## Typed analysis queries

```ts
const report = analyze(definition, {
	kind: 'reachability',
	targets: [
		{ path: ['nodes', 'discount'], invocationPath: [] },
		{ path: ['nodes', 'discount', 'cases', 0, 'condition'], invocationPath: [] },
		{ path: ['nodes', 'discount', 'cases', 0, 'then'], invocationPath: [] },
	],
})
```

`kind` is reachability, shadowing, or assertion. Every selector has an
absolute source path and invocation path, the ordered list of enclosing call
expression source paths. Each item retains its own verdict and any evidence.
Malformed selectors return query errors, distinct from proven unreachable
targets. Other items are retained.

Reachability supports declaration invocation, nodes (including result
terminals), selected case/fallback edges, tested predicates including nested
predicates, and demanded bindings. Assertion-only calls are excluded from
ordinary runtime reachability. A selected branch and its tested condition
are distinct targets.

Shadowing accepts a case's `then` path. A case is fully shadowed if selection
is UNSAT but its condition can be true at a reachable node when considered
without prior-case guards. An intrinsically impossible condition, unreachable
node, or partially shadowed but selectable case is not fully shadowed.
A counterfactual evaluation fault is not proof of a matching condition.
The witness is independently replayed with the original evaluation and an
isolated counterfactual predicate evaluation.

Assertion targets identify an assertion declaration and an invocation.
Root assertions quantify over root legal inputs. Nested assertions quantify
over root legal inputs that actually invoke the selected occurrence, not
arbitrary values of the child declaration's inputs. Check a child independently
by validating its standalone definition when its lexical dependencies permit.
The guard and property may reference the actual result value.
An uninvoked occurrence has no applicable inputs. A universal assertion is
satisfied vacuously; an existential assertion is violated vacuously. A
violated existential has no single counterexample. Demanded assertion faults
produce an invalid verdict and diagnostic without changing ordinary execution.
Applicability witness replay distinguishes a successful guard from a guard fault.
Vacuity remains unknown when undefined applicability or resource exhaustion
prevents a conclusion.

All witnesses contain root input, output and terminal values; target identity
specifies the occurrence. Reachability witnesses replay through actual trace
events; assertion witnesses and counterexamples replay in the target frame.

## Implementation and resource behavior

The existing symbolic lowering remains independent from the evaluator.
A demand DAG propagates activation guards through nested invocations and
lazy binding references. Shared binding activation is the OR of actual demands;
it is not the guard of the first statically visited reference. Control-flow
guards preserve priority and predicate short circuit. Analysis does not
flatten paths or expose the solver IR.

Reachability lowers once for a batch. Shadowing and assertion lowering are
per target to isolate speculative work and assertion-only demands. Each
solver query has the same default work budget as mandatory verification.
Resource exhaustion produces unknown; confirmed conclusions for other items
are retained. A malformed selector makes the report invalid; unknown
verdicts (or unresolved vacuity for an otherwise conclusive ordinary assertion)
make it incomplete. An invalid assertion is itself a conclusive finding.
Trace replay is bounded at 100,000 events, and inability to observe the
witness target within that bound produces unknown.

M5 tests include 200 generated Boolean graph/composed demand comparisons
against exhaustive runtime traces and evaluated assertions, plus exact
decimal assertions, nested invocation identity, shared binding activation,
path priority, shadowing, and assertion fault replay.
