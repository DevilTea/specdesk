# Operations: matrices, Lifecycle events, several effects

Read this after operations.md, when an operation needs one of these or a finding is not clear. Returned and picked values: operation-values.md. The `json batch` blocks are one `operations` list that a test writes and validates.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "callerRole", "title": "Caller role", "definition": "The role of whoever calls.", "type": { "type": "enum", "values": ["ADMIN", "EDITOR", "VIEWER"] } } },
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
- With several success outcomes, one table decides which (`operation.success_undecided`). Keep the choice in that table: a second one that gives another success leaves it undecided. Write other checks as Predicates with a failure outcome.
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
- `events` lists the Lifecycle events an outcome triggers. Anchor the Rules on the operation, not on those events (`anchor.event_triggered_by_operation`). A condition of the operation counts as that of a conditional event it triggers.
- If an event is not available in the current state, the whole outcome, with all its events, is replaced by its `whenUnavailable` failure. When several are not available, the failure first in `outcomes` is given. An event some reachable state does not allow needs one (`operation.event_unavailable_unhandled`).
- Events on one Lifecycle are taken in order, each in the state the earlier ones reach; those on different Lifecycles, each from the state before.
- A condition or permission Rule reads the state before the operation. In a composition it may read a member that no event of any outcome reaches. Other members, and a single state machine the operation triggers, are `anchor.operation_reads_triggered_state`: use `whenUnavailable`.
- `creates` starts a new subject in the initial state (if it may exist already: stored-data.md). Rules about creating it anchor on this operation. Its conditions cannot read any state of that Lifecycle (`anchor.operation_reads_created_state`), and its Scenarios give no state column or `eventPath` for it (`example.created_lifecycle_state`). Initial values come from an `effect`.

**A list item or `creates`?** For something an operation sets off, such as a mail:

- What the requirement says is that it is sent, to whom and with what: add an item to a list noun. Rows can show it in `after`, and an invariant can say that none is missing.
- What the requirement says is what happens to it later (sent again three times, then given up): write a Lifecycle and `creates` it. Rows cannot show it, and nothing says what it contains.
- It says both: write both, as below. Nothing connects them, so say in the Rule's `notes` that they are the same mail.

```json
{ "key": "booked", "code": "BOOKED", "title": "Booked", "kind": "success", "changes": ["bookings", "mails"], "creates": "tmp:delivery" }
```

```json batch
[
  { "op": "create", "kind": "scenario", "data": { "title": "Exporting a project", "demonstrates": ["tmp:who", "tmp:active"],
    "when": ["the caller calls {{ref:exportProject}}"], "then": ["the caller gets {{value:outcome}}"],
    "examples": { "inputs": ["callerRole", { "lifecycleId": "tmp:project" }], "expects": [{ "outcome": true }],
      "rows": [
        { "title": "editor, active project", "source": "requirement", "values": { "callerRole": "EDITOR", "project": "active" }, "expect": { "outcome": "exported" } },
        { "title": "archived", "source": "requirement", "values": { "callerRole": "ADMIN", "project": "archived" }, "expect": { "outcome": "notActive" } } ] } } },
  { "op": "create", "kind": "scenario", "data": { "title": "Archiving twice", "demonstrates": ["tmp:who"],
    "when": ["the caller calls {{ref:archiveProject}}"], "then": ["the caller gets {{value:outcome}}"],
    "examples": { "inputs": ["callerRole", { "lifecycleId": "tmp:project" }], "expects": [{ "outcome": true }],
      "rows": [
        { "title": "active project", "source": "requirement", "values": { "callerRole": "ADMIN", "project": "active" }, "expect": { "outcome": "archived" } },
        { "title": "already archived", "source": "requirement", "values": { "callerRole": "ADMIN", "project": "archived" }, "expect": { "outcome": "alreadyArchived" } } ] } } }
]
```

## 3. Several effects, references and lists

- Several Rules may have effects on one outcome. For a list, all removals and additions apply, and changes are compared field by field.
- A Rule with effects on several operations whose outcomes share a key: name the operation in each effect, `{ "operationId": "createToken", "outcome": "done", "set": … }`. It is only used to find the outcome: reading the Rule back shows the outcome's ID.
- Two effects that add to an `ordered` list (`effect.add_order_unknown`), or one that replaces a list another edits (`effect.replace_and_edit`), block the merge: write one effect.
- **Adding an item only in some cases** (a hold only when somebody waits): `add` has no condition, and an `if` around it is refused. Replace the list with a list formula instead: a `concat` of the list as it is, and a `collect` over the list that the new item comes from, with the condition in `where`. When `where` can leave more items than you add, use `limit`. When the two cases also look different to the caller, they are two outcomes.
- An effect may set only nouns in `changes` or `returns` (`effect.change_unlisted`), and never one with `definedBy` (`effect.set_computed`).
- After an outcome, every `ref` must point to an item, also in lists the operation does not name. Two kinds of `ref` are not checked after it:
  - in a param that no outcome of the operation lists in `changes`;
  - in a noun that only gives its type to other nouns or formulas. The nouns with that type are checked. If such a noun also holds data of its own, list it in the `changes` of the operation that writes it.

## 4. When an operation was not checked

Two different answers. Neither blocks the merge, and neither is a pass.

**Not checked at all** (`unfinished`). Something is not written, or the claim reads what cannot be computed after the operation, so nothing was tried. Making the claim simpler does not help.

- `operation.change_not_computed`: a noun in `changes` has no `effect` and no `definedBy`. Nothing says what it is afterwards, so no check looks at its new value. Write the effect, or take the noun out of `changes` when the outcome leaves it as it was.
- `anchor.invariant_not_checked`: the invariant has no result for this outcome. Until it is fixed, only the rows check it. The message says which outcome, why, and what to change:

| Cause | Change |
| --- | --- |
| It reads a noun in `changes` that has no effect | Write the effect. When another operation picks or returns the noun, an effect is refused too: take the noun out of `changes`, set another noun in that operation, and read that one. For a picked noun its effect can read the pick; for a returned noun repeat the expression that computes it, because an effect cannot read a returned noun |
| It reads a returned noun that this outcome does not return | Anchor it on an outcome that returns the noun |
| It reads a returned noun that no effect computes | Write the effect. If there is no way yet (operation-values.md), say so in the statement |
| It reads a table output whose table reads a noun the outcome changes or returns | Read a formula or a Predicate that says the same as the output (a Predicate when the output is a boolean), or the nouns themselves. Those are computed again after the effects; an output is not |
| It reads the state of a Lifecycle that the outcome moves or creates, also through a table | Anchor it on the state in the Lifecycle instead, **with `assume`**, and add a row that enters the state from values that do not satisfy it yet. Even then only that row checks what this operation does (lifecycles.md, section 3) |

**Started, but not finished** (`checkIncomplete`): `effect.conflict_check_incomplete`, `effect.result_check_incomplete`, `effect.value_check_incomplete`, `anchor.invariant_proof_incomplete`, `operation.composition_check_incomplete`, `operation.event_check_incomplete`, `operation.selection_check_incomplete`, `operation.choice_check_incomplete` (operation-values.md, section 2).

| Cause | Change |
| --- | --- |
| A table that gives the outcome, or whose output is read, has a gap or a contradiction | Fill or fix the table |
| `whenUnavailable` outcomes replace each other in a circle | Break the circle |
| A counterexample needs stored data that may never exist (`sampling.settled`, operation-values.md) | Say what the stored data must satisfy, in a type or a condition, when the requirement says so |
| Fewer than 10 inputs select the outcome and satisfy the premise (also `sampling.settled`; the message gives the number) | State bounds from the requirement, or split the premise (checks.md section 3). Otherwise add rows |
| The invariant has no value after the outcome for some inputs (a division by zero) | Refuse them, or give the formula a value there |
| Comparing two effects on a noun did not finish, and the invariant reads that noun | Close the comparison first, or write one effect |
| Whether any input gives the outcome was not settled (`operation.selection_check_incomplete`) | Add an example row whose inputs give the outcome, with the outcome as an expected column. When the row computes to that outcome the finding goes away; a row that only expects it does not count, nor one in a state the Lifecycle never reaches or a combination a table declares infeasible. If a condition in the way has only text, write it as a Predicate first |
| Too many lists or conditions in one claim | Split the Predicate into smaller invariants |

A condition that is only text does not stop these checks. It refuses nothing, so the inputs it is meant to exclude are checked too and can give a counterexample. It does stop the rows: the model cannot tell their outcome (`example.model_unverifiable`), so they do not count for the invariant. Write the Predicate.

Two effects that give a noun different values are reported once, as `effect.conflict`. An invariant that reads that noun has no result either: fix the conflict, then look again.

An outcome with `source: "environment"` is checked for every input, except combinations that the operation's tables declare `infeasible`.

In `sampling.inputs`, ignore a value before the operation of a returned noun without `definedBy`: the check picked it, and no such value exists.

## 5. Which outcome a row gets

The model computes it: a failure from any `condition` or `permission` Rule, the first in `outcomes`; else the success; then `whenUnavailable` when an event is not available. After values: a noun not in `changes` keeps its value; one with an effect takes it; one with `definedBy` is computed again; a Lifecycle has moved on by the outcome's events.

- `example.not_evaluable`: the state of a Lifecycle is not known for the row. Add a state column.
- An `eventPath` step on an event that an operation triggers must be possible with the row's values. Otherwise the row is an `example.mismatch`.
- `example.effect_out_of_range`, `example.effect_conflict`: the row reaches a problem of the effects. Fix the Rules, not the row.
- A noun that is itself named `outcome` makes the column ambiguous: write that noun's column by ID.
