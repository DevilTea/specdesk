# Operations: values an operation gives or picks

Read this after operations.md, when an outcome gives something to the caller (section 1), or when the system picks a value itself, such as a new ID (section 2). The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "projectSize", "title": "Project size", "definition": "Stored size of the project.", "type": { "type": "integer", "min": "0", "max": "1000", "unit": "MB" } } },
  { "op": "create", "kind": "noun", "data": { "key": "sizeReport", "title": "Size report", "definition": "Tells the caller by how much the project is too large.",
    "type": { "type": "record", "fields": [{ "key": "size", "type": { "noun": "projectSize" } }, { "key": "excess", "type": { "type": "integer", "min": "1", "max": "1000", "unit": "MB" } }] } } },
  { "op": "create", "kind": "operation", "data": { "key": "exportProject", "title": "Export the project",
    "outcomes": [
      { "key": "tooLarge", "code": "TOO_LARGE", "title": "The project is too large", "kind": "failure", "returns": ["sizeReport"] },
      { "key": "exported", "code": "EXPORTED", "title": "Export started", "kind": "success" } ] } },
  { "op": "create", "kind": "feature", "alias": "tmp:f", "data": { "title": "Export size", "summary": "How large an exported project may be." } }
]
```

## 1. Returned values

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
- One with `definedBy` is an ordinary computed noun and may be read by conditions and effects. One without has no value before the operation, so conditions and effects must not read it (`anchor.operation_reads_returned_noun`, `effect.reads_returned_noun`), not even through a formula, another noun or a table: read what it is computed from. In a table shared by several operations, a column that only the rows of the others read is fine.
- A returned noun cannot be a param of the same operation, or in the `changes` of any operation (`operation.changes_returned_noun`). To keep the value, store it in another noun.
- Another operation may take it as a param, unless it has `definedBy` (`operation.param_computed_returned_noun`): no operation takes a computed noun as a param.
- A returned list is set to a list formula: `{ "formula": "removedItems" }`. There is no way yet to compute a list inside a returned record or item. List the noun, say in the statement what it holds, and leave the finding so that people see the gap.
- Put what the caller needs to know in fields, not in one long text.

**An `invariant` that reads a returned noun** is a claim about what comes back ("the excess is the size minus the limit"). It is checked with the value after the operation, from the effect or `definedBy`, and assumes nothing about the Predicate before it, with or without `definedBy`, also when a formula or another definition reads the returned noun.

- It is not checked when the noun has no `definedBy` and that outcome does not return it (`anchor.invariant_not_checked`). Anchor it on an outcome that does.
- What a counterexample means depends on every value used to compute the Predicate: what it reads, and what the effects behind it read.

| Those values are | A counterexample is |
| --- | --- |
| All of this one call: params that no outcome of the operation lists in `changes`, returned nouns, nouns the system picks (section 2), and what is computed from them | A known contradiction (`anchor.effect_breaks_invariant`), whatever the conditions read, also when one is only text. Fix it as in operations.md section 2 |
| Also stored data, or the state of a Lifecycle. A returned noun whose `definedBy` reads stored data belongs here | A known contradiction when it is found with the Predicate assumed before the operation. Found only without that: `anchor.invariant_proof_incomplete`, with `sampling.settled` when the check that assumes it did finish |

Here the check did finish: it has a counterexample, which the message shows, but cannot tell whether the stored data can ever be like that. (`sampling.settled` is also set when too few inputs were found; then the message gives their number. See checks.md.) Splitting the claim does not help. Say in a type or a condition what the stored data must satisfy, when the requirement says so. If a later change turns it into a known contradiction, that change does not merge.

```json batch
[
  { "op": "create", "kind": "scenario", "data": { "title": "Exporting a project by size", "demonstrates": ["tmp:size"],
    "when": ["the caller calls {{ref:exportProject}}"], "then": ["the caller gets {{value:outcome}}"],
    "examples": { "inputs": ["projectSize"], "expects": [{ "outcome": true }, { "after": "sizeReport" }],
      "rows": [
        { "title": "largest that fits", "source": "requirement", "values": { "projectSize": "500" }, "expect": { "outcome": "exported" } },
        { "title": "one too large", "source": "requirement", "values": { "projectSize": "501" }, "expect": { "outcome": "tooLarge", "after.sizeReport": { "size": "501", "excess": "1" } } } ] } } }
]
```

A returned noun is never an input column. After an outcome that does not return it, one without `definedBy` has no value: leave `after.<noun>` out of that row.

## 2. Values the system picks

`choices` lists nouns whose value the system picks itself: a new number, or one of the hosts who are equally good. Use it when the requirement allows any of several values. Do not invent a rule that computes one, and do not fix a tie the requirement leaves open. A picked value belongs to this one call, like a returned one.

Say what the value must meet in one of two ways. A picked noun with neither blocks the merge (`operation.choice_unconstrained`).

- A Rule anchored on the outcome with kind `choice`, whose Predicate reads the picked noun. It holds for every value the system may pick.
- `"fresh": true` for a new identity: different from the identities now in each list to which an `effect` of this outcome adds an item (`edit.add`) with the noun itself as the identity.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "hosts", "title": "Hosts", "definition": "Who can hold a meeting.",
    "type": { "type": "list", "identity": "name", "maxItems": 3, "fields": [{ "key": "name", "type": { "type": "text", "maxLength": 40 } }, { "key": "free", "type": { "type": "boolean" } }, { "key": "meetings", "type": { "type": "integer", "min": "0", "max": "50" } }] } } },
  { "op": "create", "kind": "noun", "data": { "key": "bookings", "title": "Bookings", "definition": "The meetings booked.",
    "type": { "type": "list", "identity": "id", "maxItems": 100, "fields": [{ "key": "id", "type": { "type": "text" } }, { "key": "host", "type": { "type": "text", "maxLength": 40 } }] } } },
  { "op": "create", "kind": "noun", "data": { "key": "chosenHost", "title": "Chosen host", "definition": "The host the system picks for this booking.", "type": { "type": "text", "maxLength": 40 } } },
  { "op": "create", "kind": "noun", "data": { "key": "newBookingId", "title": "New booking ID", "definition": "The ID the system gives this booking.", "type": { "type": "text" } } },
  { "op": "create", "kind": "operation", "data": { "key": "book", "title": "Book a meeting",
    "outcomes": [
      { "key": "full", "code": "FULL", "title": "No more bookings", "kind": "failure" },
      { "key": "noHost", "code": "NO_HOST", "title": "Nobody is free", "kind": "failure" },
      { "key": "booked", "code": "BOOKED", "title": "Booked", "kind": "success", "changes": ["bookings"],
        "choices": [{ "noun": "chosenHost" }, { "noun": "newBookingId", "fresh": true }] } ] } },
  { "op": "create", "kind": "feature", "alias": "tmp:g", "data": { "title": "Booking", "summary": "Who gets a meeting." } },
  { "op": "create", "kind": "rule", "alias": "tmp:room", "data": { "parent": "tmp:g", "statement": "There are at most {{number:100}} bookings.",
    "anchors": [{ "operationId": "book", "kind": "condition", "outcome": "full", "predicate": "roomLeft" }],
    "expression": { "predicates": { "roomLeft": { "predicate": { "op": "lt", "args": [{ "op": "count", "list": "bookings" }, { "literal": { "type": "integer", "value": "100" } }] } } } } } },
  { "op": "create", "kind": "rule", "alias": "tmp:free", "data": { "parent": "tmp:g", "statement": "A meeting is booked only when somebody is free.",
    "anchors": [{ "operationId": "book", "kind": "condition", "outcome": "noHost", "predicate": "somebodyFree" }],
    "expression": { "predicates": { "somebodyFree": { "predicate": { "op": "exists", "list": "hosts", "as": "h", "holds": { "op": "eq", "args": [{ "field": "free", "of": "h" }, { "literal": { "type": "boolean", "value": true } }] } } } } } } },
  { "op": "create", "kind": "rule", "alias": "tmp:pick", "data": { "parent": "tmp:g", "statement": "The meeting goes to a free host who has the fewest meetings; when several have the fewest, any of them.",
    "anchors": [{ "operationId": "book", "kind": "choice", "outcome": "booked", "predicate": "leastBusy" }],
    "expression": { "predicates": { "leastBusy": { "predicate": { "op": "exists", "list": "hosts", "as": "h", "holds": { "op": "all", "args": [
      { "op": "eq", "args": [{ "field": "name", "of": "h" }, { "noun": "chosenHost" }] },
      { "op": "eq", "args": [{ "field": "free", "of": "h" }, { "literal": { "type": "boolean", "value": true } }] },
      { "op": "forall", "list": "hosts", "as": "other", "holds": { "op": "any", "args": [
        { "op": "eq", "args": [{ "field": "free", "of": "other" }, { "literal": { "type": "boolean", "value": false } }] },
        { "op": "lte", "args": [{ "field": "meetings", "of": "h" }, { "field": "meetings", "of": "other" }] } ] } } ] } } } } } } },
  { "op": "create", "kind": "rule", "alias": "tmp:store", "data": { "parent": "tmp:g", "statement": "A booking is kept with its new ID and the chosen host.",
    "anchors": [{ "operationId": "book", "kind": "effect", "outcome": "booked" }],
    "expression": { "effects": [{ "outcome": "booked", "set": { "bookings": { "edit": { "add": [{ "record": { "id": { "noun": "newBookingId" }, "host": { "noun": "chosenHost" } } }] } } } }] } } }
]
```

- A `choice` limits the value and nothing else. A condition on the inputs alone ("and the amount is over 5") belongs in a `condition` Rule: inside a `choice`, the system finds nothing to pick for the other inputs.
- For every input that gives the outcome there must be a value to pick. When there is none, `operation.choice_impossible` shows such an input: a condition that sends it to a failure is missing (here `somebodyFree`), the limits are too tight, a type with a `max` has no unused identity left, or the pick must equal a value its type cannot hold (half of an odd number for an integer, a text longer than its `maxLength`): round the value, or widen the type. `operation.choice_check_incomplete` means it was not settled; a small `maxItems` on the lists often settles it. A limit that reads the output of a decision table directly mostly ends there too: give the output a noun (`"definedBy": { "output": "<table>.<output>" }`) and read that noun in the limit.
- What effects and invariants say must hold for every value the system may pick, not only the best one.
- Conditions and permissions run before anything is picked, so they must not read the noun (`anchor.operation_reads_chosen_noun`). Effects, invariants and other `choice` Rules read it only for an outcome that picks it.
- Another operation cannot read the noun just because this one picked it (`anchor.operation_reads_unsourced_noun`, `effect.reads_unsourced_noun`): the value belongs to the one call. Read the noun an effect stored it in, or list it in the `params` of that operation when its caller gives the value.
- The noun cannot be a param, a change or a returned noun of the same operation, be in the `changes` of another one, or have `definedBy`. To keep or return the value, set another noun to it.
- `fresh` knows only the identities the lists hold now, not those of items removed earlier. The noun is a text, an integer, an enum, a boolean or a `ref` that always has a value. An enum, a boolean and an integer with `min` and `max` can run out: when the lists hold every value, there is nothing to pick (`operation.choice_impossible`). When no list takes it as its identity, or takes something computed from it, nothing is compared (`operation.fresh_not_compared`): write the limit as a `choice`.

In an example table a picked noun is an input column that holds the value the system picked. A value that breaks a limit is a mismatch. Write `null` in rows whose outcome does not pick it. Where the requirement allows a tie, give one row for each of two picks that are both right.

```json batch
[
  { "op": "create", "kind": "scenario", "data": { "title": "Booking the least busy host", "demonstrates": ["tmp:room", "tmp:free", "tmp:pick", "tmp:store"],
    "when": ["the caller calls {{ref:book}}"], "then": ["the caller gets {{value:outcome}}"],
    "examples": { "inputs": ["hosts", "bookings", "chosenHost", "newBookingId"], "expects": [{ "outcome": true }, { "after": "bookings" }],
      "rows": [
        { "title": "two are equally busy: the first", "source": "requirement", "values": { "hosts": [{ "name": "Ann", "free": true, "meetings": "1" }, { "name": "Bo", "free": true, "meetings": "1" }], "bookings": [], "chosenHost": "Ann", "newBookingId": "b1" },
          "expect": { "outcome": "booked", "after.bookings": [{ "id": "b1", "host": "Ann" }] } },
        { "title": "two are equally busy: the second is right too", "source": "requirement", "values": { "hosts": [{ "name": "Ann", "free": true, "meetings": "1" }, { "name": "Bo", "free": true, "meetings": "1" }], "bookings": [], "chosenHost": "Bo", "newBookingId": "b1" },
          "expect": { "outcome": "booked", "after.bookings": [{ "id": "b1", "host": "Bo" }] } },
        { "title": "nobody is free", "source": "requirement", "values": { "hosts": [{ "name": "Ann", "free": false, "meetings": "0" }], "bookings": [], "chosenHost": null, "newBookingId": null },
          "expect": { "outcome": "noHost", "after.bookings": [] } } ] } } }
]
```
