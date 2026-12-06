# M3 — internal evaluation and trace

Status: accepted on 2026-12-06 (Asia/Taipei); implementation verified. Public execution was enabled in M4 after establishing semantic validity.

## Runtime values

Scalars use the accepted closed tagged literals. A runtime input is a closed named record of scalar literals. A record output is represented as `{type:'record',fields:{...}}`, whose fields are scalar literals. Runtime output is not itself a serialized expression; use the output value's fields for evidence and inspection.

Numeric membership is mathematical: integer literals belong to number; number literals whose exact decimal is integral belong to integer. Preserve the supplied literal tag and exact decimal spelling, including negative zero and trailing zeroes. This membership check is not an implicit cast or JS coercion. Input objects must have exactly the required declared keys. Enum membership and output record fields are checked against their target domains.

## Execution

The internal evaluator consumes only a structurally checked resolved snapshot. It uses an explicit task stack, declaration-site resolved call targets, and invocation-local lazy binding caches. Input checks and ordered constraints precede node execution; cached values demanded by constraints are reused in the same invocation. Call arguments are evaluated before entering the callee. Demanded calls check their input constraints and return domains. All branch cases and predicates are short-circuiting; a valid business denial remains a successful output.

Assertions are not executed during ordinary evaluation. Contract faults return diagnostics (including source path, invocation path and phase); invariant errors throw, rather than masquerading as legitimate business output. An input inspection resource limit is distinguishable from an input contract violation. The owned snapshot rejects non-JSON values and accessors; arbitrary hostile Proxy trap execution is outside the safety boundary.

Evaluation is deterministic and synchronous. Acyclic structure guarantees finite theoretical execution, not a practical bound on exponentially expanding calls. The explicit stack avoids recursive composition/binding overflow, but M3 does not impose an evaluation work cap.

## Trace

Both internal entry points use the same evaluator. The trace result contains `result`, an ordered `events` array and `status: 'complete' | 'incomplete'`. The event kinds are:

- `invocation-start`, `invocation-end` (success)
- `input-checked` (success, only when the check completes or an input violation is confirmed)
- `node-entered`
- `predicate-evaluated` (operator and Boolean value)
- `branch-selected` (selected edge path and target)
- `binding-evaluated`, `binding-reused` (reference path, binding declaration path, value)
- `result-produced` (contract-checked value)

Each event has a source `path` and an `invocationPath` (sequence of call-site source paths starting at the root). Invocation end events are emitted for active frames on contract failure. No timestamps, skipped predicates, or unevaluated binding events. Nested call failure during a parent predicate does not fabricate a Boolean result for the parent.

The default internal event limit is 10,000. Lower limits (including zero) retain the exact event prefix, mark truncation explicitly and never change the result. Ordinary evaluation collects no trace. This limit is a trace storage limit, not an execution budget.

M4 established mandatory verification and a trusted runtime handle before exporting evaluate/trace, and compared symbolic semantics independently with this evaluator. M5 added assertion witness replay and analysis.
