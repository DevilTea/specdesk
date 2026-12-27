# Reviewing semantic specs

For review Agents and people checking a change set. Checks 1 to 12 are about structured content, 13 to 16 about requirements in general. Each says what to look for and what a finding looks like. Report findings on review threads, on the node or example row. Recording a waiver or accepting evidence is a person's decision.

The question behind every check: is each piece of logic written so that it can be checked, was it checked, and does the change set say honestly where it was not?

## How to read a change set

1. `get_change_set`: when `targetMoved` is true, the target branch has changes this change set does not include yet, often because another change set was just merged. Call `sync_change_set` first, or the checks below judge an outdated base. If you may not call it, say in your report which base you reviewed. Then `get_changes`: what changed, with example rows as their own entries.
2. `get_semantic_node` on each changed Rule: its content, the `text` generated from the structure, dependencies, and the level of the claims in `checks` (for an invariant on an operation, read `claim` in `evidence` of `get_coverage` instead). A Rule with a decision table has `decisionTableCheck` with the exact gaps, overlaps and contradictions. A Scenario has `examples.rows`, computed as validate does, and `boundaries` with what no row covers.
3. `validate_change_set` with `wait: true` until `checks.complete` is true. `preExisting: true` marks what the base already had; the others belong to this change set.
4. `get_impact`: who refers to what changed. A Scenario whose rows alone changed shows `changed: false` there; `get_changes` lists the rows.
5. `get_coverage`: the evidence of every Rule, also of Rules nobody pointed you to. `get_spec_materials` with `materials: ["rules", "readiness"]` shows what an implementer would get, with what blocks it. A Lifecycle scope brings in the whole Features of the Rules anchored on it. `handoff.checks_pending` means there is nothing to judge yet.
6. `evaluate_expressions`: compute a definition on inputs you choose.

[authoring/checks.md](authoring/checks.md) explains the levels and the kinds of finding. Read the other `authoring/` files for the kinds of content the change set contains.

## Checks

### 1. Expected values trace to the requirement

Every value with `source: requirement` can be read off the requirement (the topics in `derivedFrom`, the statement). Rows added together with a new formula, matching its output exactly and with no basis in the requirement, were probably copied from the tool.

> Row "large order" expects 1080 for subtotal 1000, but the requirement says orders of 1000 or more ship free. Write the value from the requirement.

### 2. `source` is honest

`derived` when the value was worked out by hand or taken from another spec. A wrong `source` points whoever fixes a mismatch at the wrong side.

> Row "coupon" is marked `requirement`, but the requirement gives no amount for this case.

### 3. Statement and structure agree

The structure decides; the statement summarizes it. Compare thresholds, units, inclusive or exclusive bounds, and outcomes with the generated `text`.

> The statement says "over 1000", the formula uses `gte 1000`.

### 4. Units and currency

- Each quantity has the unit of the requirement; rates point the right way (`1/kg` for "per kilogram").
- Conversions are written out and the right way round: `÷ 1000 g/kg` turns grams into kilograms.
- Everything after the `/` is the denominator. Currency is only in `currency`.
- No number was left without a unit to avoid `UNIT_MISMATCH`.

> `feePerKg` has the unit `kg` instead of `1/kg`, and the declared type of `shippingFee` was changed to match.

### 5. Names

Camel-case English that says what the value is; no two names for one thing (`find_semantic_names`). A renamed element kept its `id`. A changed noun key, field key or enum value changes a data contract: was that meant, and is the example data updated?

> `totalAmount` and `orderTotal` compute the same value on two Rules: keep one and refer to it.

### 6. Representation and duplication

- Each value is defined once and referred to by name.
- The representation fits (authoring.md section 3): a table for combinations, a formula for a value, `forall` and `exists` for items, an operation for what a caller asks.
- One business rule per Rule.
- An enum noun standing for operations, or a `data` anchor on an event that a caller causes, should be an operation.

> The threshold 1000 is in `shipsFree` and again in a cell of `deliveryDecision`: let the table read the Predicate.

### 7. Decision tables

- The hit policy is meant: `unique` when rules must not overlap, `first` when order is priority.
- Each `infeasible` entry has a `why` that is true in the domain. It does not hide a gap.
- Each guard's event is a conditional event of the Rule; some input lets it happen and some does not.

> Gap: bank transfer over 20000 has no rule, and the requirement does not say it is impossible.

### 8. Properties constrain something

- `holds` states something the requirement asserts, not the formula again.
- `assume` can be true, and is not so narrow that only a corner is checked.
- A counterexample was fixed at its cause, not by narrowing the property.

> `totalIsSum` repeats the definition of `total` and can never fail. State what the requirement adds: a larger coupon never raises the total.

### 9. Examples cover boundaries and tell cases apart

- Rows sit on each threshold and on both sides of it. For every condition there is a row where only that one fails, and a row for every role and every exemption.
- An optional value has a row without it, and the requirement says what that means. A default the requirement does not give is a guess.
- `collect`: the order follows the requirement; the requirement decides the last tie; there are rows with a tie, with nothing that matches, and with the best item ruled out by `where`. With `limit`: more items than the limit, fewer, and a tie at the cut. An identity or `ordered` added only to silence `*.order_tied` is a guess.
- Text: one that misses by one character, and lengths at the ends of a repeat; for `foldCase`, two that differ only in case.
- Records: each kind, and each optional part left out. Comparing whole records covers every field: is that what is asked?

> No row has a subtotal of exactly 1000, so changing `gte` to `gt` would go unnoticed.

### 10. Operations and invariants

- Every failure the requirement names is an outcome, in the order the caller should see it, with a Rule that gives it. `source: "environment"` is only for what an outside system decides.
- Every noun in `choices`: the requirement really allows each value the `choice` Rules allow, and they leave out none of its limits. `fresh` is only for a new identity. A `choice` holds no condition on the inputs alone. Where the requirement allows a tie, the rows show two different picks that are both right.
- Every noun in `changes` and `returns` has an effect or a `definedBy`. A list inside a returned record cannot be computed yet: the statement says what it holds.
- Every outcome has a row that expects it, and every effect a row that expects its `after` value.
- When items are removed, the requirement says what happens to what points to them. A noun listed in `changes` without an effect is not checked for this (`operation.change_not_computed`).
- An `invariant` is something that stays true, not something that becomes true. Nobody checks that the first state satisfies it: ask who makes sure.
- `anchor.invariant_not_checked` and `operation.change_not_computed` mean that nothing was checked. Such an invariant protects nothing: ask for what is missing. `*_incomplete` means that the check started and did not finish.
- An `invariant` on a Lifecycle state has rows that reach the state, and an `assume` that says only what the requirement guarantees. Whether an operation makes it true is checked only by rows, with or without `assume`, and `validate_change_set` does not say so (authoring/lifecycles.md, section 3).
- An event some state does not allow has a `whenUnavailable` that the requirement agrees with. A subject that a noun names and that may already exist has a `whenExists`.
- `initial`, `outside` and `per` say what the requirement says. A noun read back with `initialUnknown` has no first value written: ask for it, and do not read it as "no value".

> "A token creates a token" gives `forbidden`, but no row reaches `created`, so the effect on `tokens` is never checked.

### 11. Nothing is silently unchecked

This is what the tools do not stop. Go through "Before you hand over" in [authoring/checks.md](authoring/checks.md) and look for:

- a check that did not finish, or a claim that is only sampled, without a reason in the Rule's notes or on a thread. Could it be rewritten?
- a Rule whose logic is only text. `get_coverage` shows it; nothing else does.
- a summary, a statement or a note that says "verified" or "proved" where the level is bounded, sampled or examples.
- a finding that disappeared by waiver, by a wider type, by `normalizationNotNeeded`, or by turning structure into text. Compare with the base.
- `mergeBlocked` misread. `true`: a finding has `blocksMerge: true` (an error, or a contradiction this change set causes that nobody has waived, whose level is still `advisory`), and the base can be read. `false`: the content does not block, and the base can be read; only this value says so. `null`: not known yet, or the base cannot be read (then it is always `null`, even when a finding has `blocksMerge`); call again with `wait: true`. `summary.errors` is not a substitute: it also counts files that no write committed (`uncommitted: true`). Even `false` is not "done": unfinished and unchecked findings, drafts, approvals, threads and confirmations are not in it.
- a coverage gap called harmless. Known contradictions that nobody has waived block the handoff, and coverage gaps do when `handoff.blockingCoverageGaps` lists their kind (`testBasis`, `exampleTargets`). Read `readiness.blocking` in `get_spec_materials`, and check that the change set did not shorten that setting to get through.
- a `maxItems` that the requirement does not give, added to turn **bounded** into **proved**.
- a sampled claim that few inputs reached. Its text gives the count. Fewer than 10, when there may be more, is reported as a check that did not finish.

> The claim "at most 60 seats" is sampled on short lists that cannot reach 60. Add rows at 59, 60 and 61, and say in the notes that it is not proved.

### 12. Impact was checked

Rules and rows that depend on a changed type, formula, Predicate or table were looked at and still hold.

> `feePerKg` is now per gram; the rows of two other Rules that use it were not updated.

### 13. Requirement quality (IEEE 29148)

For every changed Rule, structured or not:

| Characteristic | Check | A finding looks like |
| --- | --- | --- |
| Necessary | Without it something would be missing. It traces to a Story through its Feature, or to a topic | "No Story motivates this Feature: who needs it?" |
| Appropriate | It says what must hold, not how to build it | "It prescribes a cache; the requirement is the response time" |
| Unambiguous | One reading. Terms are nouns; no "appropriate", "fast", "etc.", "and/or" | "'It' can be the order or the payment" |
| Complete | The questions of authoring.md section 2 are answered | "What happens when the coupon is larger than the subtotal?" |
| Singular | One obligation | "This limits retries and defines the lock duration: two Rules" |
| Feasible | It can be met together with the other Rules | "The model cannot reach `refunded` once this holds" |
| Verifiable | A check, a row, or a named person who accepts it | "'Responds quickly' has no number" |
| Correct | It says what the source says | "The source counts 30 days from delivery, the Rule from the order" |
| Conforming | It follows the authoring method: pattern, anchor kind, plainest form that can be checked | "A state-driven sentence with a `data` anchor" |

For the Rules of a Feature together:

- **Complete**: each conditional event and each failure outcome has its Rule; each change has its effect.
- **Consistent**: no two Rules conclude differently on the same case, and a term means the same everywhere.
- **Able to be validated**: the Scenarios would convince the person who asked for it.

### 14. Lifecycle fit and misuse

- It is the right form (authoring.md, "When not to use a Lifecycle"): states are not values of a field or roles, and no event exists only to be an anchor.
- Every state has a narrative and every public event a title a user would recognise. The derived Scenarios read as true stories.
- No event is conditional without a condition on data; order is not written as a `condition`.
- Each assertion states a requirement, and `necessary` was chosen on purpose. One edited until it passes is a finding.
- A counter has a small fixed bound from the requirement; a resetting one says "per round". A bound that is a setting, or time, is a named event.
- For `lifecycle.state_unreachable_under_guards`, judge whether the values the guards read really stay the same on the way.

> `orderSize` has the states `small` and `large` and no event between them: that is an input of a decision table.

### 15. Statements, Scenarios and relations

- Terms that have a noun are references. Numbers that mean something are number fragments.
- Each Scenario shows its Rule deciding: without the Rule, the `then` would change. Steps use concrete values. Refusals and failures have Scenarios.
- A Scenario demonstrates the Rules it is evidence for, not only their Feature.
- `constrains` never names the Rule's own Feature. `derivedFrom` is origin, not authority. The Rule is in the right Feature.

> Every step of this Scenario would pass with any refund window: nothing is on the boundary.

### 16. Topics, threads and confirmations

- Open questions of the topics are answered in Rules or are open threads, not settled silently in a statement.
- No blocking thread is open. Threads marked ready really are answered.
- Affected nodes outside the change set are in an impact confirmation thread, and none is stale. A node the change set itself changed needs none.

> The topic leaves "partial refunds" open; the Rule allows them, with no thread or decision.
