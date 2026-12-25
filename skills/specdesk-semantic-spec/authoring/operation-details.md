# Operations: matrices, returned values, Lifecycle events

Read this after operations.md, when an operation needs one of these, or when a finding on it is not clear. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "callerRole", "title": "Caller role", "definition": "The role of whoever calls.", "type": { "type": "enum", "values": ["ADMIN", "EDITOR", "VIEWER"] } } },
  { "op": "create", "kind": "noun", "data": { "key": "projectSize", "title": "Project size", "definition": "Stored size of the project.", "type": { "type": "integer", "min": "0", "max": "1000", "unit": "MB" } } },
  { "op": "create", "kind": "noun", "data": { "key": "sizeReport", "title": "Size report", "definition": "Tells the caller by how much the project is too large.",
    "type": { "type": "record", "fields": [{ "key": "size", "type": { "noun": "projectSize" } }, { "key": "excess", "type": { "type": "integer", "min": "1", "max": "1000", "unit": "MB" } }] } } },
  { "op": "create", "kind": "lifecycle", "alias": "tmp:project", "data": { "subject": { "title": "Project", "summary": "Open for work, or archived" }, "root": "project",
    "machines": { "project": { "kind": "fsm", "initial": "active",
      "states": {
        "active": { "title": "Active", "narrative": "The project is open for work", "on": { "archive": "archived" } },
        "archived": { "title": "Archived", "narrative": "The project is read-only", "final": true } },
      "events": { "archive": { "title": "Archive the project", "initiator": "user" } } } } } },
  { "op": "create", "kind": "operation", "data": { "key": "createProject", "title": "Create a project",
    "outcomes": [{ "key": "created", "code": "CREATED", "title": "Project created", "kind": "success", "creates": "tmp:project" }] } },
  { "op": "create", "kind": "operation", "data": { "key": "archiveProject", "title": "Archive the project", "params": ["callerRole"],
    "outcomes": [
      { "key": "forbidden", "code": "FORBIDDEN", "title": "Not allowed", "kind": "failure" },
      { "key": "alreadyArchived", "code": "ALREADY_ARCHIVED", "title": "Already archived", "kind": "failure" },
      { "key": "archived", "code": "ARCHIVED", "title": "Project archived", "kind": "success",
        "events": [{ "lifecycleId": "tmp:project", "event": "archive", "whenUnavailable": "alreadyArchived" }] } ] } },
  { "op": "create", "kind": "operation", "data": { "key": "exportProject", "title": "Export the project", "params": ["callerRole"],
    "outcomes": [
      { "key": "forbidden", "code": "FORBIDDEN", "title": "Not allowed", "kind": "failure" },
      { "key": "notActive", "code": "NOT_ACTIVE", "title": "The project is archived", "kind": "failure" },
      { "key": "tooLarge", "code": "TOO_LARGE", "title": "The project is too large", "kind": "failure", "returns": ["sizeReport"] },
      { "key": "exported", "code": "EXPORTED", "title": "Export started", "kind": "success" } ] } }
]
```

## 1. A decision table that gives the outcome

Use a table when the outcome depends on a combination, or when one Rule decides several operations (a permission matrix).

```json batch
[
  { "op": "create", "kind": "feature", "alias": "tmp:f", "data": { "title": "Archive and export", "summary": "What each role may do with a whole project." } },
  { "op": "create", "kind": "rule", "alias": "tmp:who", "data": { "parent": "tmp:f", "statement": "Administrators archive a project; administrators and editors export it.",
    "anchors": [{ "operationId": "archiveProject", "kind": "permission" }, { "operationId": "exportProject", "kind": "permission" }],
    "decisionTable": { "key": "projectPermissions", "inputs": [{ "operation": true }, "callerRole"],
      "outputs": [{ "key": "result", "type": { "outcome": true } }], "hitPolicy": "unique",
      "rules": [
        { "key": "adminArchives", "when": { "operation": "archiveProject", "callerRole": "ADMIN" }, "then": { "result": "archived" } },
        { "key": "othersArchive", "when": { "operation": "archiveProject", "callerRole": ["EDITOR", "VIEWER"] }, "then": { "result": "forbidden" } },
        { "key": "membersExport", "when": { "operation": "exportProject", "callerRole": ["ADMIN", "EDITOR"] }, "then": { "result": "exported" } },
        { "key": "viewerExports", "when": { "operation": "exportProject", "callerRole": "VIEWER" }, "then": { "result": "forbidden" } } ] } } }
]
```

- The input `{ "operation": true }` holds operation keys; the output `{ "key": "result", "type": { "outcome": true } }` holds outcome keys of the operation in that row. At most one of each.
- The anchors are then `{ operationId, kind }`, without `predicate` or `outcome`. Each row names exactly one operation when the Rule anchors several.
- A success outcome in the table means "this Rule lets it pass". Other Rules can still refuse.
- With several success outcomes, a table must decide between them (`operation.success_undecided`).
- When a failure applies only where another does not, decide both in one table: conditions in separate Predicates are treated as independent.
- A gap in such a table is an unanswered permission, not a permission. Fill it, or declare it `infeasible`.

## 2. Reading a Lifecycle, triggering its events, creating a subject

```json batch
[
  { "op": "create", "kind": "rule", "alias": "tmp:active", "data": { "parent": "tmp:f", "statement": "Only an active project is exported.",
    "anchors": [{ "operationId": "exportProject", "kind": "condition", "outcome": "notActive", "predicate": "projectIsActive" }],
    "expression": { "predicates": { "projectIsActive": { "predicate": { "state": { "lifecycleId": "tmp:project" }, "in": ["active"] } } } } } }
]
```

- `{ "state": { "lifecycleId": … }, "in": ["active"] }` reads a state; add `member` when the root is a composition. Rows give it in a state column, or by where the `eventPath` ends.
- `events` lists the Lifecycle events an outcome triggers. Anchor the Rules on the operation, not on those events (`anchor.event_triggered_by_operation`). A condition of the operation counts as the condition of a conditional event it triggers.
- If an event is not available in the current state, the whole outcome is replaced by its `whenUnavailable` failure. An event that some reachable state does not allow needs one (`operation.event_unavailable_unhandled`).
- Events on one Lifecycle are taken in order, each in the state the earlier ones reach. Events on different Lifecycles are each judged from the state before.
- A condition or permission Rule must not read the state of a Lifecycle that the operation triggers (`anchor.operation_reads_triggered_state`): `whenUnavailable` already answers that.
- `creates` starts a new subject in the initial state. Rules about who may create it, or what forbids it, anchor on this operation. The operation's conditions cannot read that Lifecycle's state (`anchor.operation_reads_created_state`), and its Scenarios give no state column or `eventPath` for it (`example.created_lifecycle_state`). Initial values come from an `effect`.

## 3. Returned values

`returns` lists nouns that an outcome gives to the caller: a receipt, or the details of an error. The value belongs to this one call and is not stored.

```json batch
[
  { "op": "create", "kind": "rule", "alias": "tmp:size", "data": { "parent": "tmp:f", "statement": "A project over {{number:500 MB}} is not exported, and the caller is told by how much it is too large.",
    "anchors": [
      { "operationId": "exportProject", "kind": "condition", "outcome": "tooLarge", "predicate": "projectFits" },
      { "operationId": "exportProject", "kind": "effect", "outcome": "tooLarge" } ],
    "expression": {
      "predicates": { "projectFits": { "predicate": { "op": "lte", "args": [{ "noun": "projectSize" }, { "literal": { "type": "integer", "value": "500", "unit": "MB" } }] } } },
      "effects": [{ "outcome": "tooLarge", "set": { "sizeReport": { "record": {
        "size": { "noun": "projectSize" },
        "excess": { "op": "sub", "args": [{ "noun": "projectSize" }, { "literal": { "type": "integer", "value": "500", "unit": "MB" } }] } } } } }] } } }
]
```

- Each returned noun needs an `effect` of that outcome, or a `definedBy` (`operation.return_not_computed`).
- One with `definedBy` is an ordinary computed noun and may be read by conditions and effects. One without has no value before the operation, so conditions and effects must not read it (`anchor.operation_reads_returned_noun`, `effect.reads_returned_noun`): read what it is computed from.
- A returned noun cannot be a param of the same operation, or in the `changes` of any operation (`operation.changes_returned_noun`). To keep the value, store it in another noun.
- Another operation may take it as a param, unless it has `definedBy` (`operation.param_computed_returned_noun`).
- A returned list is set to a list formula: `{ "formula": "removedItems" }`. There is no way yet to compute a list inside a returned record or item. List the noun, say in the statement what it holds, and leave the finding so that people see the gap.
- Put what the caller needs to know in fields, not in one long text.
- An `invariant` that reads a returned noun assumes nothing before the operation, so it works as a claim about what comes back ("the excess is the size minus the limit").

```json batch
[
  { "op": "create", "kind": "scenario", "data": { "title": "Exporting a project", "demonstrates": ["tmp:who", "tmp:active", "tmp:size"],
    "when": ["the caller calls {{ref:exportProject}}"], "then": ["the caller gets {{value:outcome}}"],
    "examples": { "inputs": ["callerRole", "projectSize", { "lifecycleId": "tmp:project" }], "expects": [{ "outcome": true }, { "after": "sizeReport" }],
      "rows": [
        { "title": "largest that fits", "source": "requirement", "values": { "callerRole": "EDITOR", "projectSize": "500", "project": "active" }, "expect": { "outcome": "exported" } },
        { "title": "one too large", "source": "requirement", "values": { "callerRole": "EDITOR", "projectSize": "501", "project": "active" }, "expect": { "outcome": "tooLarge", "after.sizeReport": { "size": "501", "excess": "1" } } },
        { "title": "archived", "source": "requirement", "values": { "callerRole": "ADMIN", "projectSize": "1", "project": "archived" }, "expect": { "outcome": "notActive" } } ] } } },
  { "op": "create", "kind": "scenario", "data": { "title": "Archiving twice", "demonstrates": ["tmp:who"],
    "when": ["the caller calls {{ref:archiveProject}}"], "then": ["the caller gets {{value:outcome}}"],
    "examples": { "inputs": ["callerRole", { "lifecycleId": "tmp:project" }], "expects": [{ "outcome": true }],
      "rows": [
        { "title": "active project", "source": "requirement", "values": { "callerRole": "ADMIN", "project": "active" }, "expect": { "outcome": "archived" } },
        { "title": "already archived", "source": "requirement", "values": { "callerRole": "ADMIN", "project": "archived" }, "expect": { "outcome": "alreadyArchived" } } ] } } }
]
```

After an outcome that does not return the noun, it has no value: leave `after.<noun>` out of that row.

## 4. Several effects, references and lists

- Several Rules may have effects on one outcome. For a list, all removals and additions apply, and changes are compared field by field.
- Two effects that add to an `ordered` list (`effect.add_order_unknown`), or one that replaces a list another edits (`effect.replace_and_edit`), block the merge: write one effect.
- An effect may set only nouns in `changes` or `returns` (`effect.change_unlisted`), and never one with `definedBy` (`effect.set_computed`).
- After an outcome, every `ref` must point to an item, also in lists the operation does not name. A `ref` in a param that is not in `changes` is not checked after it.

## 5. When a check on an operation did not finish

`effect.conflict_check_incomplete`, `effect.result_check_incomplete`, `effect.value_check_incomplete`, `anchor.invariant_proof_incomplete`, `operation.composition_check_incomplete` and `operation.event_check_incomplete` mean "not checked". Usual causes, and what to change:

| Cause | Change |
| --- | --- |
| A noun in `changes` has no effect, or the condition is only text | Write the effect or the Predicate |
| A table that gives the outcome, or whose output is read, has a gap or a contradiction | Fill or fix the table |
| The invariant reads a table output whose table reads a noun the outcome changes | Read the nouns directly in the Predicate |
| `whenUnavailable` outcomes replace each other in a circle | Break the circle |
| The invariant reads a Lifecycle that the outcome moves | Anchor it on the state in the Lifecycle instead |
| A counterexample needs stored data that already breaks the invariant | Say what the stored data must satisfy, in a type or a condition, when the requirement says so |
| Too many lists or conditions in one claim | Split the Predicate into smaller invariants |

An outcome with `source: "environment"` is checked for every input, except combinations that the operation's tables declare `infeasible`.

In `sampling.inputs`, ignore a value before the operation of a returned noun without `definedBy`: the check picked it, and no such value exists.

## 6. Which outcome a row gets

The model computes it: a failure from any `condition` or `permission` Rule, the first in `outcomes`; else the success; then `whenUnavailable` when an event is not available. After values: a noun not in `changes` keeps its value; one with an effect takes it; one with `definedBy` is computed again.

- `example.not_evaluable`: the state of a Lifecycle is not known for the row. Add a state column.
- `example.effect_out_of_range`, `example.effect_conflict`: the row reaches a problem of the effects. Fix the Rules, not the row.
- A noun that is itself named `outcome` makes the column ambiguous: write that noun's column by ID.
