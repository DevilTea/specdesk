# M4 — Mandatory verification and validated execution

The synchronous public entry points are:

- `createDefinition(input: unknown): CreateDefinitionResult`
- `evaluate(definition: ValidatedDefinition, inputs: unknown): EvaluationResult`
- `trace(definition: ValidatedDefinition, inputs: unknown, traceLimit?: number): TraceResult`

The existing structure checker remains the initial gate. The validated handle
owns the frozen definition snapshot and is recognized by private identity,
not by structural resemblance, a serialized flag, or TypeScript branding
alone. Unknown and invalid definitions have no handle. The evaluator remains
independent of the solver. The default trace limit is 10,000 events.

## Symbolic execution model

Predicates have two formulas, true and false. Neither holding represents
failure during evaluation, rather than a Boolean false value. Construction of
ordered conjunctions/disjunctions and membership tests propagates the demand
of prior operands. Each invocation shares its lazy bindings; calls with
different demands receive independent symbolic outputs.

Control-flow reach guards are propagated in topological order and merged at
joins. Earlier true branch conditions exclude subsequent cases. Body
definedness is the absence of a reachable failing predicate or terminal.
This avoids requiring SAT search to rediscover exhaustive control flow even
when every terminal is trivially valid.

Fresh outputs have broad scalar domains. Guarded equalities connect them to
actual successful terminal values. They do not constrain failures to the
declared output domain, which would hide narrowing errors. Root output
equalities are separate from auxiliary call equalities because mandatory
verification requires root totality, not its concrete returned value.

The solver checks three independent obligations:

| Obligation | Query | Required result |
| --- | --- | --- |
| Input contract defined over raw inputs | Neither true nor false | UNSAT |
| Legal domain nonempty | Contract true | SAT |
| Total execution on legal inputs | Contract true and body undefined | UNSAT |

A counterexample is replayed by the independent evaluator, with the root
phase distinguished from the phase of a nested invocation. A replay mismatch
returns unverified unless a different violation has been confirmed. Confirmed
violations take precedence over exhausted budgets. Ordinary assertions are
not part of mandatory verification.

## Limits

Lowering has a default 100,000-work-unit limit; each solver query has a
2,000,000-work-unit limit. The budgets are internal and do not represent
wall-clock guarantees. A large or difficult graph may remain unverified;
the core does not silently downgrade to unchecked evaluation. The public
API is synchronous and has no solver injection. Future work may improve the
search algorithm without changing this contract.

The M4 regression suite compares generated finite graphs against the
independent evaluator, exercises short circuit, nested call and output
narrowing, witnesses, budget exhaustion, and snapshot identity.
See [solver validation](m4-solver.md) for separate theory-level oracles.
