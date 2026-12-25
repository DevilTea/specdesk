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

A row catches a mistake only when it shows the case where the mistake matters. Do not wait for cases to come to mind: go through the Rule, or every Rule anchored on the operation, and list them.

| Go through | Rows |
| --- | --- |
| The normal case | One where everything passes. The other rows change one thing in it |
| Each condition | One where only this condition fails, and the rest hold |
| Each comparison | The value on the threshold, and the next one on each side. "Before" and "after" are two comparisons: a booking that ends when another starts, and one that starts when another ends |
| Each role, exemption and "unless" | One row for each role. For an exemption: a case that is refused without it |
| Each noun the requirement says will change | An `after` column, filled in every row, refusals too. Take the nouns from the requirement, not from `changes`: the forgotten one is not there |
| Each noun or item that must stay as it is | A second item in the list, that the operation must not touch |
| Each rounding | A value that is not even, and one that is |
| Each optional value, each kind of an `onlyIf` record | One without it; one for each kind |
| Each branch of an `if`, rule of a table, outcome of an operation | One each |
| Each list | Empty, a tie, one more than the limit, and a case where the wrong pairing would pass |
| Each text condition | One that matches, one that misses by one character, two that differ only in case |

Then test the rows: for each condition, number and effect, ask "if this were missing or the other way round, which row would fail?" When the answer is none, a row is missing.

`get_semantic_node` on the Scenario lists what is missing in `boundaries` (`example.boundary_uncovered`). The Workbench Rule view also lists changes to the Rule that no row would notice (`example.weak`); no tool returns those.

## 3. Claims that catch what no row shows

Rows cover the cases you thought of. Add a claim that holds for all inputs where one of these fits:

- **Two nouns that change together**: an `invariant` that reads both, such as "every booking has a mail". When an effect on one of them is forgotten, it breaks. An invariant about one noun does not notice.
- **What a refusal protects**: an `invariant` with the same meaning as the condition, written about the data afterwards ("no two bookings overlap"). It breaks when the condition is missing or lets too much through, but only within the sizes that the check reaches. With a limit of 60 on a list without `maxItems`, a missing condition is not found: give a row on each side of the limit.
- **An exemption**: a property with the exemption as `assume` and the condition as `holds` ("for a manager, the caller can pay").
- **A rounding or a limit**: a property with both sides ("the hours cover the meeting, and one hour less would not"). One side alone also holds for a result that is much too large.

None of these notices a condition that refuses too much, a wrong number, or a change that no claim reads. Only rows do.

## 4. Writing the table

- `inputs`: nouns, or a Lifecycle state `{ "lifecycleId": … }`, shown in rows by the key of its root machine or member. Every row gives every input.
- `expects`: formulas, Predicates, `"<table>.<output>"`, nouns with `definedBy`, and for operations `outcome` and `after` (operations.md). A row may leave some out.
- An `after` value also tests the formulas, Predicates and thresholds that its `effect` really read for that row, and `get_coverage` counts them. A decision table output that a value reads counts the same way: the rule that decided it, and what its inputs read. The side an `if` does not take is not counted, nor is what the effect computes for a noun whose value the row does not check or read. To cover a threshold, give rows that reach it. A row that expects only the outcome tests none of them (`not_hit`): give it `after`. The other way round, an `after` value counts the Rules and table rules that chose the outcome, but not the formulas and thresholds that their conditions read, and none of these when the noun has a `definedBy`: give the row `outcome` too. When the `after` value does not match, they show `inconclusive`; to find out which part is wrong, name the formula in `expects` too, with its value from the requirement.
- Values are written as in data.md: numbers as strings, `null` for no value in a column, a set as an array, records and items as objects.
- `{{value:<column>}}` in a step shows the value of the row; an expected column used this way needs a value in every row.
- Rows share the Scenario's `eventPath`. A row that needs another path goes in another Scenario. Use an `eventPath` or a state column for a Lifecycle, not both.
- Give rows a `title`: it keeps the row's identity when you rewrite the table without its `id`.
- A row gives every list that its expressions reach, and a `ref` points to an item in the list of that same row. A value that does not fit its type is an error: `example.value_invalid`, or `example.input_out_of_range` for an input beyond the limits of its noun.
- Larger inputs can be example data: `{ "fixture": "<id>" }` (`create_fixture`). Its value has to fit the noun (`fixture.value_mismatch`).

## 5. Steps

`given`, `when` and `then` are lists of one-line steps. Use concrete values, not "a valid order". Refer to nouns with `{{ref:<noun>}}`. The steps should show the Rule deciding: without the Rule, the `then` would be different. Write Scenarios for refusals and failures, not only for success.

List a Feature's key Scenarios in `keyScenarios`, in reading order: the normal path first, then the cases that matter most.

## 6. When a row disagrees

`example.mismatch` is a contradiction between the row and the model. Go back to the requirement and find out which is wrong. Never change the expected value to the computed one just because it is computed. `example.infeasible`: the row uses a combination that a table declares impossible. `example.not_evaluable`: something the row needs is missing or has no answer.

Rows are evidence for these inputs only. They do not prove the Rule.
