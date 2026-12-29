# Decision tables

Use a table when an answer depends on a combination of conditions and every combination needs one. The checker compares the table with all inputs exactly: gaps, contradictions, overlaps and rules that never decide. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "paymentMethod", "title": "Payment method", "definition": "How the customer pays.", "type": { "type": "enum", "values": ["CARD", "COD"] } } },
  { "op": "create", "kind": "noun", "data": { "key": "orderTotal", "title": "Order total", "definition": "What the order costs.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } } },
  { "op": "create", "kind": "noun", "data": { "key": "paidAmount", "title": "Paid amount", "definition": "What the customer paid.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } } },
  { "op": "create", "kind": "feature", "alias": "tmp:f", "data": { "title": "Payment", "summary": "Accepting payment for an order." } },
  { "op": "create", "kind": "rule", "alias": "tmp:pay", "data": { "parent": "tmp:f", "statement": "A payment is accepted when it equals the order total, except cash on delivery over {{number:20,000}}.",
    "expression": { "predicates": { "amountMatchesTotal": { "predicate": { "op": "eq", "args": [{ "noun": "paidAmount" }, { "noun": "orderTotal" }] } } } },
    "decisionTable": { "key": "paymentDecision", "inputs": ["amountMatchesTotal", "paymentMethod", "orderTotal"],
      "outputs": [{ "key": "accepted", "type": { "type": "boolean" } }], "hitPolicy": "unique",
      "rules": [
        { "key": "amountMismatch", "when": { "amountMatchesTotal": false }, "then": { "accepted": false }, "why": "The paid amount must equal the total." },
        { "key": "card", "when": { "amountMatchesTotal": true, "paymentMethod": "CARD" }, "then": { "accepted": true } },
        { "key": "smallCash", "when": { "amountMatchesTotal": true, "paymentMethod": "COD", "orderTotal": { "lte": "20000" } }, "then": { "accepted": true } },
        { "key": "largeCash", "when": { "amountMatchesTotal": true, "paymentMethod": "COD", "orderTotal": { "gt": "20000" } }, "then": { "accepted": false } } ] } } }
]
```

## Writing one

- **Inputs** are nouns, formulas, Predicates, outputs of other tables (`"paymentDecision.accepted"`), a Lifecycle state (`{ "lifecycleId": … }`), or the operation (`{ "operation": true }`, operation-details.md). Put arithmetic in a formula and use that as the column.
- **Cells**: a value, a list of values (`["CARD", "COD"]`), or an interval (`{ "gt": "20000" }`, `{ "gte": "1", "lt": "5" }`), in the unit of the column. A column left out of `when` matches everything.
- **A column that may have no value** needs a rule for it: `{ "absent": true }` matches no value, `{ "absent": false }` any value.
- **Hit policy**: `unique` when each input has one rule; prefer it, because it finds contradictions. `first` when the order means priority. `deny-overrides` when one answer always wins (`deny: { output, values }`).
- **`infeasible`** declares combinations that cannot happen, each with a `why` that is true in the domain, also when another Rule is what makes them impossible: tables do not read each other's Rules. It is not a way to hide a gap.
- **`why`** on a rule gives its reason.
- **Reading an output elsewhere**: a formula or a Predicate is checked on its own for every value of the output's type, also combinations that the table never gives. If `formula.result_out_of_range` names such a combination, say in the formula what it gives there, or widen its type. A property is checked with what the table decides (calculations.md).
- **`guards`** let a table decide a conditional event of a Lifecycle; `"guards": [{ "event": "pay", "output": "accepted", "values": [true] }]`, and the Rule needs a `condition` anchor on that event. When an operation triggers the event, decide the operation's outcome instead.

A second table that reads the first, and a column that may be left out:

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "deliverySlot", "title": "Delivery slot", "definition": "When the parcel is delivered. Left out when the customer has no preference.", "type": { "type": "enum", "values": ["MORNING", "EVENING"], "optional": true } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "An accepted cash order is delivered in the evening when the customer has no preference; a card order, in the morning.",
    "decisionTable": { "key": "slotDecision", "inputs": ["paymentDecision.accepted", "paymentMethod", "deliverySlot"],
      "outputs": [{ "key": "slot", "type": { "type": "enum", "values": ["MORNING", "EVENING", "NONE"] } }], "hitPolicy": "first",
      "rules": [
        { "key": "refused", "when": { "paymentDecision.accepted": false }, "then": { "slot": "NONE" } },
        { "key": "wantsMorning", "when": { "deliverySlot": "MORNING" }, "then": { "slot": "MORNING" } },
        { "key": "wantsEvening", "when": { "deliverySlot": "EVENING" }, "then": { "slot": "EVENING" } },
        { "key": "cash", "when": { "paymentMethod": "COD", "deliverySlot": { "absent": true } }, "then": { "slot": "EVENING" } },
        { "key": "card", "when": { "paymentMethod": "CARD", "deliverySlot": { "absent": true } }, "then": { "slot": "MORNING" } } ] } } }
]
```

A combination that cannot happen:

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "tokenKind", "title": "Token kind", "definition": "Who uses the token.", "type": { "type": "enum", "values": ["PERSON", "AGENT"] } } },
  { "op": "create", "kind": "noun", "data": { "key": "asksToApprove", "title": "Asks to approve", "definition": "Whether the approve permission was selected.", "type": { "type": "boolean" } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "A person's token may approve payments; other uses are read-only.",
    "decisionTable": { "key": "tokenUse", "inputs": ["tokenKind", "asksToApprove"], "outputs": [{ "key": "readOnly", "type": { "type": "boolean" } }], "hitPolicy": "unique",
      "infeasible": [{ "when": { "tokenKind": "AGENT", "asksToApprove": true }, "why": "An agent token is never offered the approve permission." }],
      "rules": [
        { "key": "approves", "when": { "tokenKind": "PERSON", "asksToApprove": true }, "then": { "readOnly": false } },
        { "key": "readsOnly", "when": { "asksToApprove": false }, "then": { "readOnly": true } } ] } } }
]
```

Each table is checked on its own, for every value its input columns can have, not only for those another table produces.

## Findings

| Finding | What to do |
| --- | --- |
| `decision_table.gap` | Ask what the answer is, or declare it `infeasible` with the real reason. States that a Lifecycle never reaches do not count, unless the Lifecycle is deleted: then read another one instead |
| `decision_table.contradiction` | Two rules give different answers. Decide which is right; do not switch to `first` just to pick one |
| `decision_table.overlap` | Two rules give the same answer. Merge them if that reads better |
| `decision_table.unreachable_rule` | The rule matches no possible input. Its condition is wrong, or it is not needed |
| `decision_table.ineffective_rule` | Other rules always decide first. The order or a condition is wrong |
| `decision_table.check_incomplete` | Not checked. Fewer columns: join related conditions in a Predicate, or split into two tables |
| `example.infeasible` | A row uses a combination declared impossible. One of the two is wrong |

`get_semantic_node` on the Rule lists the exact combinations in `decisionTableCheck`.
