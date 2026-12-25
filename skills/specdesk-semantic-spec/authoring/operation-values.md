# Operations: values an operation gives

Read this after operations.md, when an outcome gives something to the caller. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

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
- Another operation may take it as a param, unless it has `definedBy` (`operation.param_computed_returned_noun`).
- A returned list is set to a list formula: `{ "formula": "removedItems" }`. There is no way yet to compute a list inside a returned record or item. List the noun, say in the statement what it holds, and leave the finding so that people see the gap.
- Put what the caller needs to know in fields, not in one long text.

**An `invariant` that reads a returned noun** is a claim about what comes back ("the excess is the size minus the limit"). It is checked with the value after the operation, from the effect or `definedBy`, and assumes nothing about the Predicate before it, with or without `definedBy`, also when a formula or another definition reads the returned noun.

- It is not checked when the noun has no `definedBy` and that outcome does not return it (`anchor.invariant_not_checked`). Anchor it on an outcome that does.
- What a counterexample means depends on every value used to compute the Predicate: what it reads, and what the effects behind it read.

| Those values are | A counterexample is |
| --- | --- |
| All of this one call: params that no outcome of the operation lists in `changes`, returned nouns, and what is computed from them | A known contradiction (`anchor.effect_breaks_invariant`), whatever the conditions read, also when one is only text. Fix it as in operations.md section 2 |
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
