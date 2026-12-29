# Operations

An operation is one thing a caller asks the product to do: create a token, cancel an order. Use it whenever the requirement says who may ask, when it is refused, what it changes, or what comes back. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

## 1. The operation and its outcomes

It is its own node, not part of a Feature. The data it reads and changes are nouns.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "callerRole", "title": "Caller role", "definition": "The role of whoever calls.", "type": { "type": "enum", "values": ["ADMIN", "MEMBER"] } } },
  { "op": "create", "kind": "noun", "data": { "key": "tokenName", "title": "Token name", "definition": "The name the caller gives.", "type": { "type": "text", "maxLength": 40 } } },
  { "op": "create", "kind": "noun", "data": { "key": "tokens", "title": "Tokens", "definition": "The tokens of the project.",
    "type": { "type": "list", "identity": "name", "maxItems": 2, "fields": [{ "key": "name", "type": { "type": "text", "maxLength": 40 } }, { "key": "used", "type": { "type": "boolean" } }] } } },
  { "op": "create", "kind": "operation", "data": { "key": "createToken", "title": "Create a token", "params": ["callerRole", "tokenName"],
    "outcomes": [
      { "key": "forbidden", "code": "FORBIDDEN", "title": "Not allowed", "kind": "failure" },
      { "key": "nameTaken", "code": "NAME_TAKEN", "title": "The name is in use", "kind": "failure" },
      { "key": "limitReached", "code": "LIMIT_REACHED", "title": "Too many tokens", "kind": "failure" },
      { "key": "unavailable", "code": "UNAVAILABLE", "title": "Service unavailable", "kind": "failure", "source": "environment" },
      { "key": "created", "code": "CREATED", "title": "Token created", "kind": "success", "changes": ["tokens"] } ] } },
  { "op": "create", "kind": "operation", "data": { "key": "deleteToken", "title": "Delete a token", "params": ["tokenName"],
    "outcomes": [
      { "key": "notFound", "code": "NOT_FOUND", "title": "No such token", "kind": "failure" },
      { "key": "deleted", "code": "DELETED", "title": "Token deleted", "kind": "success", "changes": ["tokens"] } ] } }
]
```

- `params`: the nouns the caller gives; leave it out when there are none. A noun with `definedBy` is never one (`operation.param_computed`): list what its definition reads that the caller gives.
- `outcomes`: everything that can come back, each with a `key`, a `code` (what the product returns), a `title` and a `kind`. Put the failures in the order the caller should see them: **when several apply, the first in the list is returned**.
- `changes`: the stored nouns an outcome changes. A noun that is not listed keeps its value.
- To copy an operation, leave out the `id` of every outcome: an ID that another operation uses, even a deleted one, is refused (`semantic.element_id_duplicate`).
- `source: "environment"`: a failure that nothing in the spec decides (a timeout, a full disk). Only for that: it is not a way to skip writing a condition.
- `returns` and `choices` (a value the system picks itself, such as a new ID or one of several equally good) are in operation-values.md; `events` and `creates` are in operation-details.md.

## 2. Rules anchored on it

| Kind | The Rule says | `outcome` | Also |
| --- | --- | --- | --- |
| `permission` | Who may | The failure when they may not | `predicate` that must hold |
| `condition` | What must be true of the data | The failure when it is not | `predicate` that must hold |
| `effect` | What an outcome changes or returns | That outcome, success or failure | `effects` in the Rule's `expression`; no predicate |
| `invariant` | What the outcome keeps true | That outcome | `predicate`; no `assume` |
| `choice` | What a value the system picks must meet | That outcome | `predicate` that reads the picked noun: see operation-values.md |

`predicate` may be left out when nothing can express the condition. The outcome is then open: rows that depend on it cannot be checked. Treat that as a gap to close.

```json batch
[
  { "op": "create", "kind": "feature", "alias": "tmp:tokens", "data": { "title": "Access tokens", "summary": "Creating and deleting the tokens of a project." } },
  { "op": "create", "kind": "rule", "alias": "tmp:who", "data": { "parent": "tmp:tokens", "statement": "Only administrators create {{ref:tokens}}.",
    "anchors": [{ "operationId": "createToken", "kind": "permission", "outcome": "forbidden", "predicate": "callerIsAdmin" }],
    "expression": { "predicates": { "callerIsAdmin": { "predicate": { "op": "eq", "args": [{ "noun": "callerRole" }, { "literal": { "type": "enum", "value": "ADMIN" } }] } } } } } },
  { "op": "create", "kind": "rule", "alias": "tmp:name", "data": { "parent": "tmp:tokens", "statement": "A token name is used once in a project, and only an existing token is deleted.",
    "anchors": [
      { "operationId": "createToken", "kind": "condition", "outcome": "nameTaken", "predicate": "nameIsFree" },
      { "operationId": "deleteToken", "kind": "condition", "outcome": "notFound", "predicate": "nameIsUsed" } ],
    "expression": { "predicates": {
      "nameIsUsed": { "predicate": { "op": "exists", "list": "tokens", "holds": { "op": "eq", "args": [{ "field": "name" }, { "noun": "tokenName" }] } } },
      "nameIsFree": { "predicate": { "op": "not", "args": [{ "predicate": "nameIsUsed" }] } } } } } },
  { "op": "create", "kind": "rule", "alias": "tmp:limit", "data": { "parent": "tmp:tokens", "statement": "A project has at most {{number:2}} tokens.",
    "anchors": [
      { "operationId": "createToken", "kind": "condition", "outcome": "limitReached", "predicate": "roomForAToken" },
      { "operationId": "createToken", "kind": "invariant", "outcome": "created", "predicate": "withinTheLimit" } ],
    "expression": { "predicates": {
      "roomForAToken": { "predicate": { "op": "lt", "args": [{ "op": "count", "list": "tokens" }, { "literal": { "type": "integer", "value": "2" } }] } },
      "withinTheLimit": { "predicate": { "op": "lte", "args": [{ "op": "count", "list": "tokens" }, { "literal": { "type": "integer", "value": "2" } }] } } } } } }
]
```

**About stored data, `invariant` means "stays true", not "becomes true".** The check assumes the Predicate holds before the operation and proves that it still holds after it. It does not check that the very first state satisfies it.

- "A project has at most 2 tokens" is an invariant.
- "After creating, a token with that name exists" is not: it is false before, so nothing is checked (`anchor.invariant_vacuous`) and the anchor is no evidence, even when every row agrees. Write that as an `effect`, and show it in a row with `after`.

**About the values of one call, it must hold for every call.** A param that no outcome of the operation lists in `changes` belongs to one call, so nothing is assumed about it. This applies when the Predicate reads only such params, directly or through formulas, Predicates, `definedBy` nouns and tables.

- With `quantity` from 1 to 10, "twice the quantity is at most 5" fails with `quantity` 3 (`anchor.effect_breaks_invariant`).
- Refuse those calls in a condition with a Predicate, narrow the type of the param, or correct the invariant: the requirement says which. A condition that is only text refuses nothing here.
- A param that any outcome of the operation lists in `changes` is stored data: the first rule applies.
- An invariant that reads a returned noun: operation-values.md.

## 3. Effects

An effect computes each changed noun from the values **before** the operation and the params.

- A scalar or record gets an expression. A record is replaced whole, so write the fields that stay the same too. `{ "absent": true }` clears an optional noun.
- A list gets one of:
  - `{ "op": "map", "as": "t", "set": { … } }`: change every item.
  - `{ "edit": { "remove": …, "change": …, "add": [ … ] } }`: any of the three. `remove` and `change` take `as` and `where`; `add` lists whole records. Items are removed, then changed, then added, and every part reads the list before the operation.
  - `{ "formula": "<list formula>" }`: replace the whole list ("keep the newest N", lists.md).
- `remove`, `add` and replacing do not work yet on a list whose items hold a list, or a set of text, integers or references.
- A side effect is an effect: an entry in an activity log, a mail to send or a payment record is an item added to a list noun. When it has steps of its own (retries, giving up), see `creates` in operation-details.md.
- Every noun in `changes` needs an effect. Without one, what happens to it is only text (`operation.change_not_computed`), and an invariant that reads it is not checked (`anchor.invariant_not_checked`).

```json batch
[
  { "op": "create", "kind": "rule", "alias": "tmp:adds", "data": { "parent": "tmp:tokens", "statement": "Creating a token adds it as unused.",
    "anchors": [{ "operationId": "createToken", "kind": "effect", "outcome": "created" }],
    "expression": { "effects": [{ "outcome": "created", "set": { "tokens": { "edit": {
      "add": [{ "record": { "name": { "noun": "tokenName" }, "used": { "literal": { "type": "boolean", "value": false } } } }] } } } }] } } },
  { "op": "create", "kind": "rule", "alias": "tmp:removes", "data": { "parent": "tmp:tokens", "statement": "Deleting a token removes it.",
    "anchors": [{ "operationId": "deleteToken", "kind": "effect", "outcome": "deleted" }],
    "expression": { "effects": [{ "outcome": "deleted", "set": { "tokens": { "edit": {
      "remove": { "as": "t", "where": { "op": "eq", "args": [{ "field": "name", "of": "t" }, { "noun": "tokenName" }] } } } } } }] } } }
]
```

## 4. Rows that test it

A Scenario tests an operation when one `when` step names it with `{{ref:<operation>}}`. Name exactly one, and only in `when`. The input columns are the values before the operation, params included.

- `{ "outcome": true }` expects the outcome; the column is named `outcome`.
- `{ "after": "tokens" }` expects a value after it; the column is named `after.tokens`.
- Give every outcome a row. `get_coverage` lists the outcomes without one under `operations`.
- For an outcome with `source: "environment"`, the row says that the outside system gave it this time: write it under `outcome`, and give at least one `after`. The outcome itself is not compared, so without `after` the row tests nothing.
- Give `after` in the failure rows too: a refusal changes nothing, unless an effect says so.

```json batch
[
  { "op": "create", "kind": "scenario", "data": { "title": "Creating a token", "demonstrates": ["tmp:who", "tmp:name", "tmp:limit", "tmp:adds"],
    "given": ["a project with the tokens {{value:tokens}}"], "when": ["a caller with the role {{value:callerRole}} calls {{ref:createToken}}"], "then": ["the caller gets {{value:outcome}}"],
    "examples": { "inputs": ["callerRole", "tokenName", "tokens"], "expects": [{ "outcome": true }, { "after": "tokens" }],
      "rows": [
        { "title": "first token", "source": "requirement", "values": { "callerRole": "ADMIN", "tokenName": "ci", "tokens": [] },
          "expect": { "outcome": "created", "after.tokens": [{ "name": "ci", "used": false }] } },
        { "title": "a member asks", "source": "requirement", "values": { "callerRole": "MEMBER", "tokenName": "ci", "tokens": [] },
          "expect": { "outcome": "forbidden", "after.tokens": [] } },
        { "title": "name in use", "source": "requirement", "values": { "callerRole": "ADMIN", "tokenName": "ci", "tokens": [{ "name": "ci", "used": true }] },
          "expect": { "outcome": "nameTaken" } },
        { "title": "project full", "source": "requirement", "values": { "callerRole": "ADMIN", "tokenName": "ci", "tokens": [{ "name": "a", "used": true }, { "name": "b", "used": false }] },
          "expect": { "outcome": "limitReached" } },
        { "title": "service down", "source": "requirement", "values": { "callerRole": "ADMIN", "tokenName": "ci", "tokens": [] },
          "expect": { "outcome": "unavailable", "after.tokens": [] } } ] } } },
  { "op": "create", "kind": "scenario", "data": { "title": "Deleting a token", "demonstrates": ["tmp:name", "tmp:removes"],
    "when": ["the caller calls {{ref:deleteToken}}"], "then": ["the caller gets {{value:outcome}}"],
    "examples": { "inputs": ["tokenName", "tokens"], "expects": [{ "outcome": true }, { "after": "tokens" }],
      "rows": [
        { "title": "existing token", "source": "requirement", "values": { "tokenName": "ci", "tokens": [{ "name": "ci", "used": true }, { "name": "b", "used": true }] },
          "expect": { "outcome": "deleted", "after.tokens": [{ "name": "b", "used": true }] } },
        { "title": "unknown token", "source": "requirement", "values": { "tokenName": "ci", "tokens": [] }, "expect": { "outcome": "notFound", "after.tokens": [] } } ] } } }
]
```

## 5. What the checks tell you

The model is checked for every input that selects each outcome, not only for the rows.

| Finding | What it means, and what to do |
| --- | --- |
| `operation.outcome_not_given` | No Rule gives this failure. A condition is missing, or the outcome is not real |
| `operation.outcome_shadowed` | An earlier failure always comes first. Check the order of `outcomes` |
| `operation.outcome_never_selected` | Proved: no valid input gives this outcome, so its effects and invariants are checked for no input. With the conditions "stock is at least 5" and "stock is at most 3", no call succeeds. The order can cause it too: a refusal at 3 or less, behind an earlier one at 5 or less, never comes out. The message names the conditions involved, and every outcome with the same reason: one wrong condition is one finding, placed on the first outcome. Combinations that a table declares `infeasible` count too. Read the requirement first, then correct a condition or the order, or remove the outcome when the requirement has no such case |
| `operation.failures_overlap` | Information, one per operation: which failures come before which when several apply. Check that this is the order the caller should see. It compares different Rules only: when one Rule gives several failures, check their order yourself |
| `effect.result_out_of_range` | An effect gives a value its noun does not allow: one item too many, a repeated identity, a counter past its end, a text too long, a field kept where its `onlyIf` does not hold. Usually a condition is missing: what should happen then? |
| `effect.ref_target_missing` | Items that point to a removed item stay behind. Remove or change them in the same outcome, or refuse the operation |
| `effect.conflict` | Two effects of one outcome give different values to a noun. Fix the Rules |
| `anchor.effect_breaks_invariant` | The outcome can make an invariant false. Decide what is missing: a condition or a part of the effect. When it is about the values of one call, the claim itself may be wrong |
| `example.mismatch` | A row and the model disagree (examples.md) |
| `example.model_unverifiable` | A row expects what the model cannot compute: a text-only condition or effect |

The `effect.*` and `anchor.*` findings above give inputs that show the problem in `sampling.inputs`. Read those first.

For a range finding, start with the effect and the conditions. Change the type only when the requirement allows that value.

No finding does not mean proved: checks.md says how to read the level of each claim.
