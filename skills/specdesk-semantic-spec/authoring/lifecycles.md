# Lifecycles

Use a Lifecycle when one subject has states, and the same event means different things, or is impossible, in different states. Read "When not to use a Lifecycle" in authoring.md first.

**A status field or a Lifecycle?** When the things that have a state are the items of a list (bookings, tokens):

- An `enum` field on the item, when a request names one item among many, one operation changes several of them, or Rules count or compare items by state. A Lifecycle follows one subject and cannot say which item. Each forbidden change is then a condition with a row; nothing checks the order as a whole.
- A Lifecycle, when the requirement makes claims about order (it always ends, it never goes back), or when time or an outside system moves it.
- No state at all, when nothing is ever asked about the finished items: remove them.
- Not the same state in both: nothing checks that they agree. If you need both, keep in the Lifecycle only what the field does not say, and write that in `notes`.

With a field, "only an active booking is cancelled" is this Predicate, and the effect sets the field:

```json
{ "op": "exists", "list": "bookings", "as": "b", "holds": { "op": "all", "args": [
  { "op": "eq", "args": [{ "field": "id", "of": "b" }, { "noun": "bookingId" }] },
  { "op": "eq", "args": [{ "field": "status", "of": "b" }, { "literal": { "type": "enum", "value": "ACTIVE" } }] } ] } }
```

The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "paidAmount", "title": "Paid amount", "definition": "What the customer has paid.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "0" } } },
  { "op": "create", "kind": "noun", "data": { "key": "orderTotal", "title": "Order total", "definition": "What the order costs.", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "1" } } },
  { "op": "create", "kind": "lifecycle", "alias": "tmp:order", "data": { "subject": { "title": "Order", "summary": "From checkout to payment or cancellation" }, "root": "order",
    "machines": { "order": { "kind": "fsm", "initial": "unpaid",
      "states": {
        "unpaid": { "title": "Awaiting payment", "narrative": "The order is waiting for payment", "on": { "pay": "paid", "cancel": "cancelled", "paymentTimedOut": "cancelled" } },
        "paid": { "title": "Paid", "narrative": "The order is paid", "final": true },
        "cancelled": { "title": "Cancelled", "narrative": "The order is cancelled", "final": true } },
      "events": {
        "pay": { "title": "Pay", "initiator": "user", "condition": true },
        "cancel": { "title": "Cancel", "initiator": "user" },
        "paymentTimedOut": { "title": "The payment period ends", "initiator": "environment" } },
      "assertions": {
        "endsInOneStep": { "kind": "response", "necessary": true, "within": 1, "assert": { "kind": "final" } },
        "canBePaid": { "kind": "reachability", "necessary": true, "assert": { "kind": "state", "is": "paid" } } } } } } }
]
```

## 1. Steps

1. **Name the subject**: one kind of thing the product keeps.
2. **List the states it can stay in.** Give each a short `title` and a one-line `narrative` in the product's language. A step it only passes through is `transient`; an end is `final`.
3. **List the public events** on the root machine: `title`, `initiator` (`user`, `service` or `environment`), `condition: true` when data decides whether it can happen, `interrupt: true` when it can cut in at any step. Wording and flags belong only on the root's events.
4. **Use a composition when parts move independently** (payment and shipping of one order). Each member is a machine. A public event lists the member events it drives in `dispatch`, and is possible only when all of them are. `finalMembers` says which members decide that the whole is finished.
5. **Write assertions** (section 2).
6. **Anchor the Rules** (section 3). Every conditional event needs a `condition` Rule.
7. **Read what the model implies**: `get_derived_scenarios` lists the paths. A path that reads wrong is a modelling error. `replay_event_path` shows where a sequence ends.

Order lives here and nowhere else. When a caller causes the event, write an operation that triggers it (operation-details.md).

A write replaces the whole Lifecycle. Read it, change what you mean to change, and keep every `id`: dropping one deletes that element and breaks what refers to it.

## 2. Assertions

An assertion is a claim about the model that the checker tests on every reachable state. `necessary: true` means its failure is a contradiction; `false` is for exploring. There is no default.

| `kind` | Says | Fields |
| --- | --- | --- |
| `invariant` | In every reachable state (that satisfies `when`), `assert` holds | `when?`, `assert` |
| `transition` | Every time `event` happens (from a state that satisfies `when`), `assert` holds afterwards | `event?`, `when?`, `assert` |
| `reachability` | Some reachable state satisfies `assert` | `assert` |
| `recoverability` | From every state (that satisfies `when`) there is a way to `assert` | `when?`, `assert`, `within?` |
| `response` | From every state (that satisfies `when`), every way leads to `assert` within so many steps | `when?`, `assert`, `within` |

`when` and `assert` are `{ "kind": "state", "is": "paid" }`, `{ "kind": "final" }`, `{ "kind": "deadEnd" }`, `{ "kind": "enabled", "event": "pay" }`, in a `transition` also `{ "kind": "unchanged" }`, and combinations with `all`, `any` (`of`: a list), `not` (`of`: one) and `implies` (`if`, `then`). Add `member` to ask about one member of a composition.

They see order only, not data. Whether a state can be reached given how the data changes has no format yet.

## 3. Rules on a Lifecycle

```json batch
[
  { "op": "create", "kind": "feature", "alias": "tmp:f", "data": { "title": "Paying an order", "summary": "Payment before the deadline." } },
  { "op": "create", "kind": "rule", "alias": "tmp:covers", "data": { "parent": "tmp:f", "statement": "A payment is taken only when it covers the order total.",
    "anchors": [{ "lifecycleId": "tmp:order", "event": "pay", "kind": "condition" }],
    "expression": { "predicates": { "paymentCoversTotal": { "predicate": { "op": "gte", "args": [{ "noun": "paidAmount" }, { "noun": "orderTotal" }] } } } } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "The payment period ends {{number:30 minutes}} after checkout.",
    "anchors": [{ "lifecycleId": "tmp:order", "event": "paymentTimedOut", "kind": "data" }],
    "expression": { "formulas": { "paymentPeriod": { "type": { "type": "duration" }, "expression": { "literal": { "type": "duration", "value": "PT30M" } } } } } } },
  { "op": "create", "kind": "rule", "alias": "tmp:paid", "data": { "parent": "tmp:f", "statement": "While an order is paid, the paid amount covers its total.",
    "anchors": [{ "lifecycleId": "tmp:order", "state": "paid", "kind": "invariant", "predicate": "paymentCoversTotal" }] } },
  { "op": "create", "kind": "scenario", "data": { "title": "Paying in time", "demonstrates": ["tmp:covers", "tmp:paid"], "given": ["an order of {{value:orderTotal}}"], "when": ["the customer pays {{value:paidAmount}}"], "then": ["the order is paid"],
    "eventPath": { "lifecycleId": "tmp:order", "events": ["pay"] },
    "examples": { "inputs": ["paidAmount", "orderTotal"], "expects": ["paymentCoversTotal"],
      "rows": [{ "title": "exact amount", "source": "requirement", "values": { "paidAmount": "500", "orderTotal": "500" }, "expect": { "paymentCoversTotal": true } }] } } }
]
```

- A `condition` Rule may hold a decision table whose `guards` decide the event (decision-tables.md).
- An `invariant` on a state is checked only on the rows that reach it: at most **examples**, and `validate_change_set` does not say so. With `assume`, which says what may be taken for granted about the data in that state, it is also sampled. On the anchor, `predicate` is a name, but `assume` is an expression: `"predicate": "isEmpty", "assume": { "predicate": "isClosed" }`. State in `assume` only what the requirement guarantees. **Nothing checks the `assume` itself, except whether it can hold at all (`anchor.assume_vacuous`: then the anchor is no evidence), and the sampling does not look at the effects of operations**: it only asks whether the predicate follows from the `assume`. So an operation that enters the state with wrong values is still found only by a row. Give each such operation a row whose values do not satisfy the predicate before it.

## 4. Counts and time

**Time is always a named event** (`paymentTimedOut`). The model has no clock. The duration goes in the Rule that defines the event, as above.

**A count is a named event by default** (`attemptLimitReached`), with a Rule that says when it happens.

**A counter as a member**, only when the count changes what can happen next, the bound is a fixed number in the requirement, and it is at most about 10:

- One machine with states `c0` … `cN` and one event `inc`. The last state is `final`, only to avoid a dead-end finding; do not list the counter in `finalMembers`.
- The public event that uses up an attempt drives the working member and the counter. At the bound it stops being possible, without any guard.

```json batch
[
  { "op": "create", "kind": "lifecycle", "alias": "tmp:delivery", "data": { "subject": { "title": "Webhook delivery", "summary": "Sent again at most twice" }, "root": "delivery",
    "machines": {
      "delivery": { "kind": "composition", "members": { "work": { "machine": "sending" }, "retries": { "machine": "retryCount" } }, "finalMembers": ["work"],
        "events": {
          "succeed": { "title": "The receiver accepts", "initiator": "environment", "dispatch": [{ "member": "work", "event": "succeed" }] },
          "retry": { "title": "Send again", "initiator": "service", "dispatch": [{ "member": "work", "event": "resend" }, { "member": "retries", "event": "inc" }] },
          "giveUp": { "title": "Give up", "initiator": "service", "dispatch": [{ "member": "work", "event": "stop" }] } },
        "assertions": { "noThirdRetry": { "kind": "invariant", "necessary": true, "when": { "kind": "state", "member": "retries", "is": "c2" }, "assert": { "kind": "not", "of": { "kind": "enabled", "event": "retry" } } } } },
      "sending": { "kind": "fsm", "initial": "waiting",
        "states": {
          "waiting": { "title": "Waiting", "narrative": "The delivery waits for an answer", "on": { "succeed": "delivered", "resend": "waiting", "stop": "failed" } },
          "delivered": { "title": "Delivered", "narrative": "The receiver accepted the delivery", "final": true },
          "failed": { "title": "Failed", "narrative": "The delivery was given up", "final": true } },
        "events": { "succeed": {}, "resend": {}, "stop": {} } },
      "retryCount": { "kind": "fsm", "initial": "c0",
        "states": {
          "c0": { "title": "No retry", "narrative": "Not sent again yet", "on": { "inc": "c1" } },
          "c1": { "title": "One retry", "narrative": "Sent again once", "on": { "inc": "c2" } },
          "c2": { "title": "Two retries", "narrative": "Sent again twice", "final": true } },
        "events": { "inc": {} } } } } }
]
```

The Rule with the number anchors on the state at the bound:

```json batch
[
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "A webhook is sent again at most {{number:2}} times.",
    "anchors": [{ "lifecycleId": "tmp:delivery", "state": "c2", "member": ["retries"], "kind": "invariant" }],
    "notes": "Checked by the assertion noThirdRetry of the Lifecycle; the tools cannot link a Rule to an assertion." } }
]
```

**A Rule cannot name the assertion that checks it.** There is no anchor for it. An `invariant` anchor without `predicate` on the state (or event) the assertion is about is the closest: it counts as **structure** when the Lifecycle was checked and no necessary assertion fails. A `data` anchor gives no evidence. Either way the Rule stays `textOnly`, and its number is still a `rule.normalization_hint`. Name the assertion in `notes`; do not add a formula that nothing reads to make the hint go away.

**A counter that resets** gets a reset event from every state back to `c0`, and `cN` is then not final. "It always ends" is now false. Assert the bound of one round, and say "per round" in the Rule.

Several counters multiply the size of the model. If the check does not finish, use named events. Counters that share events, or that are combined with guards, are not well tried: look at the result with care.

"At most 5 items per order" is not a counter of a Lifecycle; it is a `count` over a list (lists.md).

## 5. Findings

| Finding | What to do |
| --- | --- |
| `lifecycle.model_invalid`, `lifecycle.model_unverified` | The write is refused. Fix the path it names; for the second, make the model smaller |
| `lifecycle.assertion_failed` | The model or the assertion is wrong. Decide from the requirement; never weaken the assertion until it passes |
| `lifecycle.condition_event_unanchored` | A conditional event has no `condition` Rule. Write it, or the event is not conditional |
| `lifecycle.define_warning`, `lifecycle.single_outcome_step`, `lifecycle.interrupt_only_step`, `lifecycle.unused_event` | A dead end, an unreachable state, or a part that does nothing: finish the model |
| `lifecycle.state_wording_missing`, `lifecycle.event_wording_missing` | Write the wording |
| `lifecycle.empty_state_machine` | This is a Rule or a decision table |
| `lifecycle.user_cannot_finish` | Information. Should a user be able to leave these states alone, for example by cancelling? If not, leave it |
| `lifecycle.check_incomplete`, `lifecycle.guard_check_incomplete` | Not checked. Over a limit: make the model smaller. On an assertion that "is not settled": the answer depends on an event whose condition may have no value, or whose failure outcome comes from a table with a gap. The message names both. Ask for an optional noun with `isPresent` first, or fill the gap |
| `lifecycle.state_unreachable_under_guards` | The guards never let the subject get there. It assumes that the values the guards read do not change along the way: judge whether that is true here. An event whose conditions may have no value counts as possible and is not reported, so ask for an optional noun with `isPresent` first |
| `decision_table.gap`, `decision_table.contradiction` on a guard table | A gap that only occurs in states the subject cannot reach does not count; a contradiction there still does |
| `lifecycle.guard_value_changed_by_operation` | Information: an operation changes a value a guard reads, so that assumption does not hold. The first values an outcome gives the subject it `creates` are not reported, unless the operation reads what they were before |
