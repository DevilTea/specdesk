# Calculations, conditions and properties

Use this for a computed value (formula), a yes/no condition (Predicate), something that must hold for all inputs (property), and measured targets. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

## 1. Formula, Predicate or decision table

- **Formula**: the requirement computes a value. Give its type `min` and `max` when the requirement does: then "the result stays in range" is checked for every input.
- **Predicate**: a yes/no condition, used by an anchor, a table column, a formula's `if` or other Predicates.
- **Decision table**: an answer chosen from combinations of conditions. Compute in formulas and Predicates, and let the table read them by name.
- Refer to a definition with `{ "formula": "x" }`, `{ "predicate": "x" }`, or `{ "output": "<table>.<output>" }`. Never copy its expression.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "subtotal", "title": "Subtotal", "definition": "Sum of the order lines before discounts.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0", "max": "1000000" } } },
  { "op": "create", "kind": "noun", "data": { "key": "couponAmount", "title": "Coupon amount", "definition": "Face value of the coupon. Left out when no coupon is used.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0", "max": "1000000", "optional": true } } },
  { "op": "create", "kind": "noun", "data": { "key": "parcelWeight", "title": "Parcel weight", "definition": "Weight of the goods.", "type": { "type": "decimal", "scale": 3, "min": "0", "max": "30", "unit": "kg" } } },
  { "op": "create", "kind": "noun", "data": { "key": "packagingWeight", "title": "Packaging weight", "definition": "Weight of the packaging material.", "type": { "type": "decimal", "scale": 0, "min": "0", "max": "2000", "unit": "g" } } }
]
```

## 2. A named computed value

When the requirement names the value ("the amount payable"), make it a noun with `definedBy`: a formula, a Predicate or a table output. The noun and its definition must have exactly the same type, so write the formula's type as `{ "noun": "payable" }`. The noun is then no longer an input: everything that reads it gets the computed value, and in an examples table it is an expected column.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "payable", "title": "Amount payable", "definition": "What the customer pays for the goods.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0", "max": "1000000" }, "definedBy": { "formula": "payableAmount" } } },
  { "op": "create", "kind": "feature", "alias": "tmp:f", "data": { "title": "Order total", "summary": "What an order costs." } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "The coupon is taken off the subtotal, and the amount payable is never below zero.",
    "expression": {
      "formulas": { "payableAmount": { "type": { "noun": "payable" }, "expression": { "op": "max", "args": [
        { "op": "sub", "args": [{ "noun": "subtotal" }, { "op": "coalesce", "args": [{ "noun": "couponAmount" }, { "literal": { "type": "money", "currency": "TWD", "value": "0" } }] }] },
        { "literal": { "type": "money", "currency": "TWD", "value": "0" } } ] } } },
      "properties": { "couponNeverRaisesPrice": { "holds": { "op": "lte", "args": [{ "formula": "payableAmount" }, { "noun": "subtotal" }] } },
        "higherSubtotalNeverLowersPrice": {
        "assume": { "op": "lt", "args": [{ "noun": "subtotal" }, { "literal": { "type": "money", "currency": "TWD", "value": "1000000" } }] },
        "followUp": { "subtotal": { "op": "add", "args": [{ "noun": "subtotal" }, { "literal": { "type": "money", "currency": "TWD", "value": "1" } }] } },
        "holds": { "op": "gte", "args": [{ "formula": "payableAmount", "run": "followUp" }, { "formula": "payableAmount" }] } } } } } }
]
```

What this shows:

- `coalesce` says what no coupon means. Without it, validate reports `formula.value_absent`.
- A literal compared with money or with a unit carries the same currency or unit, `0` included. Otherwise it is `CURRENCY_MISMATCH` or `UNIT_MISMATCH`.
- `add`, `sub`, comparisons, `min`, `max` and the branches of `if` need the same unit. `mul` and `div` combine units. `div` always needs `scale` and `rounding`. A result with more decimal places than its declared `scale` needs a `round`, which takes `arg`, `scale` and `rounding`.
- `rounding` is one of the six below. Take it from the requirement; when it only says "rounded", ask what happens to a half.

| `rounding` | Goes to | 2.5 | -2.5 |
| --- | --- | --- | --- |
| `half-up` | The nearest; a half away from zero | 3 | -3 |
| `half-even` | The nearest; a half to the even digit | 2 | -2 |
| `down` | Towards zero | 2 | -2 |
| `up` | Away from zero | 3 | -3 |
| `floor` | The lower one | 2 | -3 |
| `ceiling` | The higher one ("a started hour counts") | 3 | -2 |

Convert with a literal that carries the unit of the factor:

```json batch
[
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "The shipping weight is the weight of the goods plus the packaging, in kilograms.",
    "expression": { "formulas": { "shippingWeight": { "type": { "type": "decimal", "scale": 3, "min": "0", "max": "32", "unit": "kg" }, "expression": { "op": "add", "args": [
      { "noun": "parcelWeight" },
      { "op": "div", "scale": 3, "rounding": "half-up", "args": [{ "noun": "packagingWeight" }, { "literal": { "type": "decimal", "value": "1000", "unit": "g/kg" } }] } ] } } } } } }
]
```

## 3. Properties

Structured content is checked for contradictions inside itself. It cannot tell that you misread the requirement. A property says something the requirement asserts about the result, and is checked for all inputs.

- `holds` is the claim. `assume` (optional) limits the inputs. `followUp` (optional) computes a second set of inputs from the first, and `"run": "followUp"` in `holds` reads the result for those: "a higher subtotal never lowers the price".
- Do not restate the formula in `holds`. It always holds and says nothing.
- Keep the follow-up inside the range of the noun, with an `assume` that leaves room below its `max` if needed. A sample whose follow-up is out of range is thrown away: it counts neither for nor against the claim. When all are thrown away, or fewer than 10 are left and there may be more, the check has not finished (`property.sampling_incomplete`).
- The same finding, with an input, means that the property has no value there: a division by zero, or a formula outside its range. It is then not proved, although nothing contradicts it. If the requirement says nothing about such inputs, leave them out with `assume`, or ask first: `any` of "there are no groups" and the claim, in that order. If it does, give the formula a value there.
- A division has no value when its divisor is 0. validate reports `*.evaluation_failure` with such an input, for a formula or Predicate, and for a division written directly in an effect or an `assume`. Take the answer from the requirement: `if` the divisor is 0, or, for an effect, a condition that refuses those inputs.
- A property may read a table output (`{ "output": "pick.by" }`). The output is what the table decides, so "the two answers never come together" is checked against its rules, and a counterexample names the inputs of the table. An input that no rule answers, or that two rules answer differently, is neither: the check has not finished, and the finding names one. Fill the gap from the requirement, declare the combination `infeasible` if it cannot happen, or leave it out with a condition in `assume` on the inputs; a condition on the output cannot leave it out. The same goes for the `assume` of an anchor. A table with an operation column never has an answer here.
- `property.vacuous`: `assume` is never true, so nothing is checked. `property.counterexample`: a real input breaks it. Fix the formula, the property or the requirement; do not narrow `assume` until the counterexample is gone.
- A followed-up noun must be an input, not one with `definedBy` (`property.follow_up_computed`).
- A list noun in a `followUp` takes `{ "op": "map", "as": "i", "set": { … } }`, an `edit`, or a list formula, as in an effect (operations.md).

A property is a check of the model, not evidence for the Rule: the Rule still needs a Scenario with rows.

## 4. What can be proved

- Sums, differences, comparisons, `min`, `max`, `if`, and multiplying by a constant: usually **proved**.
- A variable times a variable: **sampled** only. When one factor is really a constant, write it as a constant formula.
- Lists: **bounded** or sampled unless the list has a small `maxItems`. Write one only when the business has that limit (lists.md).
- On a Predicate, "defined: proved" means only that it can be computed for every input. It does not say that the condition is right; rows do that.

## 5. Measured targets

A target for speed, availability, size or error rate is an ordinary Rule with structure:

1. A noun for what is measured, with how it is measured in the definition: `duration` for latency, a number with a unit for throughput (`req/s`).
2. A constant formula for the limit.
3. A Predicate that compares them.
4. Properties for how limits relate ("the limit is below the client's timeout"). With constant formulas these are proved.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "p95Latency", "title": "95th percentile latency", "definition": "Time in which 95% of search requests are answered, measured per day.", "type": { "type": "duration", "scale": 3, "min": "PT0S" } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "{{number:95%}} of search requests are answered within {{number:0.2 seconds}}.",
    "notes": "Verified by the load test; a person accepts the measured result.",
    "expression": {
      "formulas": { "p95LatencyLimit": { "type": { "type": "duration", "scale": 3 }, "expression": { "literal": { "type": "duration", "value": "PT0.2S" } } },
        "clientTimeout": { "type": { "type": "duration", "scale": 3 }, "expression": { "literal": { "type": "duration", "value": "PT5S" } } } },
      "predicates": { "searchIsFastEnough": { "predicate": { "op": "lte", "args": [{ "noun": "p95Latency" }, { "formula": "p95LatencyLimit" }] } } },
      "properties": { "limitIsBelowClientTimeout": { "holds": { "op": "lt", "args": [{ "formula": "p95LatencyLimit" }, { "formula": "clientTimeout" }] } } } } } }
]
```

The spec proves that the limits agree with each other, not that the product meets them. Say in `notes` how it is measured; the evidence is a measurement that a person accepts. Do not present the Predicate as proof of the target.
