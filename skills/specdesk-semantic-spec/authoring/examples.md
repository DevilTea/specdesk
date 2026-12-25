# Scenarios and examples tables

A Scenario shows one concrete case; an examples table shows cases that differ only by values. Every Rule needs one: rows are what catches a formula that misreads the requirement. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "subtotal", "title": "Subtotal", "definition": "Sum of the order lines.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0", "max": "1000000" } } },
  { "op": "create", "kind": "noun", "data": { "key": "couponAmount", "title": "Coupon amount", "definition": "Face value of the coupon. Left out when no coupon is used.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0", "max": "500", "optional": true } } },
  { "op": "create", "kind": "feature", "alias": "tmp:shipping", "data": { "title": "Shipping fee", "summary": "When an order ships free." } },
  { "op": "create", "kind": "rule", "alias": "tmp:fee", "data": { "parent": "tmp:shipping", "statement": "An order ships free when it is worth {{number:1,000}} or more after the coupon; otherwise shipping costs {{number:80}}.",
    "expression": {
      "predicates": { "shipsFree": { "predicate": { "op": "gte", "args": [
        { "op": "sub", "args": [{ "noun": "subtotal" }, { "op": "coalesce", "args": [{ "noun": "couponAmount" }, { "literal": { "type": "money", "currency": "TWD", "value": "0" } }] }] },
        { "literal": { "type": "money", "currency": "TWD", "value": "1000" } } ] } } },
      "formulas": { "shippingFee": { "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0", "max": "80" }, "expression": { "op": "if", "condition": { "predicate": "shipsFree" },
        "then": { "literal": { "type": "money", "currency": "TWD", "value": "0" } }, "else": { "literal": { "type": "money", "currency": "TWD", "value": "80" } } } } } } } },
  { "op": "create", "kind": "scenario", "data": { "title": "Free shipping", "demonstrates": ["tmp:fee"],
    "given": ["an order of {{value:subtotal}}"], "when": ["the customer checks out"], "then": ["shipping costs {{value:shippingFee}}"],
    "examples": { "inputs": ["subtotal", "couponAmount"], "expects": ["shippingFee"],
      "rows": [
        { "title": "exactly at the limit", "source": "requirement", "values": { "subtotal": "1000", "couponAmount": null }, "expect": { "shippingFee": "0" } },
        { "title": "one below", "source": "requirement", "values": { "subtotal": "999", "couponAmount": null }, "expect": { "shippingFee": "80" } },
        { "title": "coupon takes it below", "source": "derived", "values": { "subtotal": "1050", "couponAmount": "100" }, "expect": { "shippingFee": "80" } } ] } } }
]
```

## 1. Expected values come from the requirement

- Write every expected value from the requirement, a stakeholder's example or another spec, before or without looking at what the tool computes. A row copied from the formula agrees with it by construction and proves nothing.
- `evaluate_expressions` is for checking a formula against a number the requirement states. `comparisons: true` lists every comparison and both sides; `scenario` computes all rows of a Scenario.
- Suggested rows (from `boundaries`, or from a counterexample) come with the expectation empty. Fill it from the requirement; if the requirement does not answer, ask.
- `source` is required on each row: `requirement` when the value was read from the requirement, `derived` when you worked it out by hand or took it from another spec. Mark it honestly: it tells whoever fixes a mismatch which side to doubt first.

## 2. Which rows

- Each threshold: the value on it, and the next one on each side. Each end of a declared range that the requirement mentions.
- Each optional value: one row without it.
- Each branch of an `if`, each rule of a table, each outcome of an operation.
- Each kind of an `onlyIf` record; a text that matches and one that misses by one character; two texts that differ only in case.
- Lists: an empty one, a tie, one more than the limit, and a case where the wrong pairing would pass.

`get_semantic_node` on the Scenario lists what is missing in `boundaries` (`example.boundary_uncovered`). The Workbench Rule view also lists changes to the Rule that no row would notice (`example.weak`); no tool returns those.

## 3. Writing the table

- `inputs`: nouns, or a Lifecycle state `{ "lifecycleId": … }`, shown in rows by the key of its root machine or member. Every row gives every input.
- `expects`: formulas, Predicates, `"<table>.<output>"`, nouns with `definedBy`, and for operations `outcome` and `after` (operations.md). A row may leave some out.
- Values are written as in data.md: numbers as strings, `null` for no value in a column, a set as an array, records and items as objects.
- `{{value:<column>}}` in a step shows the value of the row; an expected column used this way needs a value in every row.
- Rows share the Scenario's `eventPath`. A row that needs another path goes in another Scenario. Use an `eventPath` or a state column for a Lifecycle, not both.
- Give rows a `title`: it keeps the row's identity when you rewrite the table without its `id`.
- Larger inputs can be example data: `{ "fixture": "<id>" }` (`create_fixture`).

## 4. Steps

`given`, `when` and `then` are lists of one-line steps. Use concrete values, not "a valid order". Refer to nouns with `{{ref:<noun>}}`. The steps should show the Rule deciding: without the Rule, the `then` would be different. Write Scenarios for refusals and failures, not only for success.

List a Feature's key Scenarios in `keyScenarios`, in reading order: the normal path first, then the cases that matter most.

## 5. When a row disagrees

`example.mismatch` is a contradiction between the row and the model. Go back to the requirement and find out which is wrong. Never change the expected value to the computed one just because it is computed. `example.infeasible`: the row uses a combination that a table declares impossible. `example.not_evaluable`: something the row needs is missing or has no answer.

Rows are evidence for these inputs only. They do not prove the Rule.
