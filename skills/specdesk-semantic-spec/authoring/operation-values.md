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
- One with `definedBy` is an ordinary computed noun and may be read by conditions and effects. One without has no value before the operation, so conditions and effects must not read it (`anchor.operation_reads_returned_noun`, `effect.reads_returned_noun`): read what it is computed from.
- A returned noun cannot be a param of the same operation, or in the `changes` of any operation (`operation.changes_returned_noun`). To keep the value, store it in another noun.
- Another operation may take it as a param, unless it has `definedBy` (`operation.param_computed_returned_noun`).
- A returned list is set to a list formula: `{ "formula": "removedItems" }`. There is no way yet to compute a list inside a returned record or item. List the noun, say in the statement what it holds, and leave the finding so that people see the gap.
- Put what the caller needs to know in fields, not in one long text.
- An `invariant` that reads a returned noun assumes nothing before the operation, so it works as a claim about what comes back ("the excess is the size minus the limit").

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

After an outcome that does not return the noun, it has no value: leave `after.<noun>` out of that row.
