# Checks: what they mean, and closing what is open

## 1. How far a claim is checked

| Level | What it means | What you may say |
| --- | --- | --- |
| **proved** | True for every input the types allow, and it has a value for each | "Proved" |
| **bounded** | True for every input with at most N items in each list before the operation | "Holds for lists up to N items; longer ones are not checked" |
| **sampled** | No counterexample among a limited number of random inputs | "Not proved; no counterexample found" |
| **examples** | The written rows agree | "Holds for these rows" |
| **structure** | It is written down in a form that is read, and nothing more | "Declared" |

- Only the first is proof. Never report a lower level as "verified" or "proved", and do not add them up.
- A proof is about the claim as written, for the types as declared. It says nothing about a wrong requirement, or about the product.
- **A spec can agree with itself and still differ from the requirement. Only rows notice that.** A maximum of 100 where the requirement says 200, or the limits of two groups swapped: nothing contradicts, so no check reports it. A forgotten condition often shows only as `operation.outcome_not_given`, which does not block the merge. So read every expected value from the requirement. One worked out from the spec agrees with the mistake.
- The levels are in `checks` under `definitions` and `properties` of a Rule (`get_semantic_node`), and in `evidence` and `strongestLevel` of `get_coverage`. **A sampled claim gives no diagnostic**: you have to look.
- Look at the count too. Under `sampled`, the text says how many inputs reached the claim, that is, satisfied its premise: 12 is weaker than 200. Few get there when several conditions must hold at once.
- **Fewer than 10 different inputs that satisfy the premise, and it is not known whether there are more: the check did not finish.** It is not a pass. The message says how many were found and why there is no proof (`checkIncomplete`, section 3). When those few are all there are and each was checked, the claim is `sampled`, and its text says that no other input reaches it. For the merge, a claim on the target branch that reached at least one input without a counterexample counts as checked: a counterexample that your change set then brings blocks the merge.
- For an invariant on an operation, that text is in `claim` of `evidence` (`get_coverage`), and only once a row counts for it: a row that reaches the outcome, on an operation whose conditions all have a Predicate or a table. It is not on the Predicate: `checks` there only says that it can be computed. `bounded` gives the list size: "at most 8 item(s)".
- When comparing two effects on a noun reached too few inputs (`effect.conflict_check_incomplete`), an invariant that reads the noun is still checked. A counterexample is reported, but without one the invariant is not finished either. Close the comparison first.
- Whether the values after an operation fit their types is checked too, but nothing shows when that was only sampled. Give rows at the limits.

## 2. Findings

`validate_change_set` with `wait: true`, until `checks.complete` is true. Before that, contradictions can be missing: "still checking" is not a pass. `recheck: true`, only together with `wait: true`, tries once more the claims about how the system runs that ran out of CPU time; `wait` alone does that once for the same content. The response to a write is never the full answer, and it does not list problems in other Rules.

| Kind | Examples | Stops the merge | What to do |
| --- | --- | --- | --- |
| error | wrong type, missing target | Yes | Fix |
| `knownContradiction` | `example.mismatch`, `formula.result_out_of_range`, `property.counterexample`, `effect.conflict`, `decision_table.contradiction` | When this change set causes it | Fix the cause |
| `unfinished` | `*.value_absent`, `*.order_tied`, `*.evaluation_failure`, `decision_table.gap`, `operation.outcome_not_given`, `operation.outcome_never_selected`, `operation.change_not_computed`, `anchor.invariant_not_checked` | No | Decide from the requirement and write it. The last two: operation-details.md, section 4 |
| `checkIncomplete` | `*_check_incomplete`, `*.sampling_incomplete`, `example.evaluation_incomplete` | No | Make it checkable (section 3) |
| `information` | `semantic.text_number_unmarked`, `operation.failures_overlap`, `example.list_order` | No | Read each one |

`preExisting: true` marks a finding that was there before this change set.

**These findings are never in the answer of `validate_change_set`**: `example.boundary_uncovered` (a threshold or an end of a range without a row), `anchor.invariant_examples_empty` (no row reaches an invariant) and `rule.normalization_hint` (a number in the text that nothing checks). Read them in `findings` of `get_coverage`. `boundaries` in `get_semantic_node` shows the first one too. `get_coverage` answers in pages: read on with `nextOffset`.

**What stops the merge** carries `blocksMerge: true`: every error, and a known contradiction that this change set causes and nobody has waived. The `level` of such a contradiction is still `advisory`, so do not judge by the level. `mergeBlocked` sums it up:

| `mergeBlocked` | Meaning |
| --- | --- |
| `true` | At least one finding has `blocksMerge`, and the base can be read |
| `false` | The content does not block. Only this value says so |
| `null` | Not known yet: a claim the merge waits for has no result (`checks.mergeOpen`), the base cannot be read (then it is always `null`, even when a finding has `blocksMerge`; fix that finding anyway), or `validation.merge_unknown` gives another reason. Not a pass: call again with `wait: true` |

Read `mergeBlocked`, not `summary`: `summary` also counts findings with `uncommitted: true`, which are about files that no write committed and which never block this merge. A new change set in which nothing is written yet has the error `merge.empty`.

`false` does not mean done. Unfinished and unchecked findings do not block, and drafts, approvals, blocking threads and Impact confirmations are checked by the merge itself.

**What stops the handoff** is a separate question: `readiness.blocking` in `get_spec_materials`. Known contradictions that nobody has waived block it, even when they were there before. Coverage gaps block it only when the Workspace says so, in `handoff.blockingCoverageGaps` (`get_change_set_workspace_settings`; empty by default):

- `testBasis`: a Rule without evidence (`coverage.no_evidence`).
- `exampleTargets`: a formula, a Predicate, a threshold, a table rule, an outcome, an effect or another target that no row reaches with an expected value that passes (`coverage.example_target`), including the outcomes of the operations that the Rules in scope anchor on.

So a change set can merge and still not be ready to hand over. Read the setting before you say that a gap does not matter, and close the gap with rows. Do not change the setting to get past it: what blocks is a decision of the people who own the Workspace. When `readiness.advisory` has `handoff.settings_unreadable`, that decision cannot be read: an empty `blocking` does not mean ready until the settings are fixed.

Common ones that are not in the other files:

| Finding | What to do |
| --- | --- |
| `example.value_invalid` | An error. A value in a row does not fit its type: written in the wrong form, a field missing or not declared, an identity that repeats, a `ref` to no item in the list the row gives. Correct the row. When the requirement does allow the value, the type is wrong |
| `example.input_out_of_range` | The same, for an input outside the range of its noun, or a list with more items than `maxItems`. What happens to such a value in the product belongs in another Rule (data.md, section 8) |
| `fixture.value_mismatch` | The same, for example data: its value does not fit the noun |
| `formula.result_out_of_range` | An input takes the result out of its range. A limit on the inputs, a `max` in the formula, or a refusal is missing: ask which |
| `formula.branch_unreachable` | A branch can never happen. The condition is wrong, or the branch is not needed |
| `semantic.dependency_cycle` | Definitions depend on each other in a circle. Break it |
| `noun.defined_by_type` | Write the definition's type as `{ "noun": "<this noun>" }` |
| `anchor.invariant_examples_empty` | Only in `get_coverage`. No row reaches the anchored place. Add one |
| `anchor.assume_counterexample` | With `assume` true, the Predicate can still be false. Fix one of them from the requirement |
| `anchor.assume_vacuous` | `assume` is proved never to hold, so the anchor is no evidence even when every row agrees. Correct `assume` |
| `anchor.assume_unmet` | No sample satisfied `assume`, without a proof that none can: only the rows count |
| `anchor.field_missing` | A `shape` anchor names a field that is gone |

## 3. Before you hand over

The service lets an unfinished or unchecked spec through for now. The goal is a spec that is strict once stored, so go through this list for everything the change set touches.

1. **Nothing is still running.** `checks.complete` is true and `checks.open` is empty. `unavailable` or `skipped` claims have no result: simplify them.
2. **No error, no known contradiction, nothing unfinished** in what you wrote. `anchor.invariant_not_checked` and `operation.change_not_computed` belong here: nothing was checked, so there is no level to report.
3. **Every check that did not finish.** `sampling.settled` means that the check ran to its end without an answer. The message says which case it is: too few inputs (the last point below), or a counterexample that needs stored data which may not exist (operation-values.md). Otherwise, rewrite until it finishes:
   - split a Predicate with several claims into several;
   - judge one generic item with scalar nouns instead of a whole list;
   - read fewer lists in one claim; replace "fewer than N are larger" with `collect` and `limit`;
   - move combinations into a decision table, or split a table with many columns;
   - make a Lifecycle smaller;
   - when too few inputs satisfy the premise, act on the reason the message gives. For a product of two values, state the bound that the requirement gives, not a product in `assume`. For a budget, split the claim or the premise. Otherwise add rows at that place, and say in the notes that the check is not finished.
4. **Every claim that is only sampled**: read `checks`, and for an `invariant` on an operation `claim` in `evidence` of `get_coverage`, because `checks` does not show it. Also every `invariant` on a Lifecycle: only rows check whether an operation makes it true (lifecycles.md, section 3). No finding reports either:
   - declare the ranges that the requirement gives. Write `maxItems` only when the business really limits the list; otherwise accept **bounded**, which is the expected result for a correct rule about a list without a limit;
   - when few samples reach the claim, write the inputs so that more of them are valid: a start and a length instead of a start and an end;
   - write a factor that never changes as a constant formula, so that no variable multiplies another;
   - make a limit that is a setting a noun, so that small values are tried;
   - relate one pattern to the text, not two patterns to each other;
   - otherwise add rows at the threshold, report it as sampled, and stop. A count compared with a limit, or items compared in pairs, can stay sampled however it is written (lists.md, section 5).
5. **Every Rule whose logic is only text.** In `get_coverage`, look for Rules with an empty `normalization.structured`, for Rules where it lists only `anchor` and the anchor has no `predicate` and no `effects`, and for `textOnly`. Nothing else reports them. Decide with authoring.md section 4: write the structure, or say which of the three kinds it is.
6. **Every noun in `changes` has an `effect`**, and at least one row gives its value in `after`. When the rows expect only the outcome, nothing tests what the operation changes.
7. **Every Rule has rows that reach all of it.** In `get_coverage`, no target under `exampleTargets` has the result `not_hit` or `no_expected`, no outcome under `operations` has `gap: true`, and `findings` has no `anchor.invariant_examples_empty`. Do not go by `status`: a complete decision table without a single row is `covered`, and so is a Rule whose only evidence is `structure`. For each `example.boundary_uncovered`, add the row or know why it does not matter. A boundary that is proved impossible for every row is not listed; `boundaries.leftOut` counts those. Points under `unreachable` need no row unless the message says that a row may still be on them.

What you truly cannot close stays visible:

- in the Rule's `notes`: what is not checked, how far it was checked, and why it cannot be written or proved;
- on a review thread on that Rule, so that a person decides;
- in your report, with the level in the tool's words.

**Not a way to close anything:**

- asking for a waiver, or treating one as a fix. It is a person's decision about a contradiction they accept;
- widening a range, dropping `maxItems` or `pattern`, making a field optional, or loosening a type, when the requirement did not ask for it;
- replacing a Predicate or an effect with text, or removing an anchor;
- marking a Rule with logic as `normalizationNotNeeded`;
- narrowing `assume`, or weakening a property or an assertion, until it passes;
- inventing a tie-break, a default or an `infeasible` combination;
- changing an expected value to the computed one.
