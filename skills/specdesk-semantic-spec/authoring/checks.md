# Checks: what they mean, and closing what is open

## 1. How far a claim is checked

| Level | What it means | What you may say |
| --- | --- | --- |
| **proved** | True for every input the types allow | "Proved" |
| **bounded** | True for every input with at most N items in each list before the operation | "Holds for lists up to N items; longer ones are not checked" |
| **sampled** | No counterexample among a limited number of random inputs | "Not proved; no counterexample found" |
| **examples** | The written rows agree | "Holds for these rows" |
| **structure** | It is written down in a form that is read, and nothing more | "Declared" |

- Only the first is proof. Never report a lower level as "verified" or "proved", and do not add them up.
- A proof is about the claim as written, for the types as declared. It says nothing about a wrong requirement, or about the product.
- The levels are in `checks` under `definitions` and `properties` of a Rule (`get_semantic_node`), and in `evidence` and `strongestLevel` of `get_coverage`. **A sampled claim gives no diagnostic**: you have to look.
- Look at the count too. Under `sampled`, the text says how many inputs reached the claim: "on 94 of 200" is a fair try, "on 1 of 200" is one example. Few inputs get there when several conditions must hold at once. A claim that too few samples reached is reported as not finished (`checkIncomplete`), so treat it like the others in section 3.
- For an invariant on an operation, that text is in `claim` of `evidence` (`get_coverage`), not on the Predicate: `checks` on the Predicate only says that it can be computed. `bounded` gives the list size: "at most 8 item(s)".
- Whether the values after an operation fit their types is checked too, but nothing shows when that was only sampled. Give rows at the limits.

## 2. Findings

`validate_change_set` with `wait: true`, until `checks.complete` is true. Before that, contradictions can be missing: "still checking" is not a pass. The response to a write is never the full answer, and it does not list problems in other Rules.

| Kind | Examples | Stops the merge | What to do |
| --- | --- | --- | --- |
| error | wrong type, missing target | Yes | Fix |
| `knownContradiction` | `example.mismatch`, `formula.result_out_of_range`, `property.counterexample`, `effect.conflict`, `decision_table.contradiction` | When this change set causes it | Fix the cause |
| `unfinished` | `*.value_absent`, `*.order_tied`, `decision_table.gap`, `operation.outcome_not_given` | No | Decide from the requirement and write it |
| `checkIncomplete` | `*_check_incomplete`, `*.sampling_incomplete`, `example.evaluation_incomplete` | No | Make it checkable (section 3) |
| `information` | `semantic.text_number_unmarked`, `operation.failures_overlap`, `example.boundary_uncovered` | No | Read each one |

`preExisting: true` marks a finding that was there before this change set. `mergeBlocked` is true for an error and for a known contradiction that this change set causes. False does not mean done: unfinished and unchecked findings, approvals and threads are not in it.

Common ones that are not in the other files:

| Finding | What to do |
| --- | --- |
| `formula.result_out_of_range` | An input takes the result out of its range. A limit on the inputs, a `max` in the formula, or a refusal is missing: ask which |
| `formula.branch_unreachable` | A branch can never happen. The condition is wrong, or the branch is not needed |
| `semantic.dependency_cycle` | Definitions depend on each other in a circle. Break it |
| `noun.defined_by_type` | Write the definition's type as `{ "noun": "<this noun>" }` |
| `anchor.invariant_examples_empty` | No row reaches the anchored place. Add one |
| `anchor.assume_counterexample` | With `assume` true, the Predicate can still be false. Fix one of them from the requirement |
| `anchor.assume_unmet` | No sample satisfied `assume`: only the rows count |
| `anchor.field_missing` | A `shape` anchor names a field that is gone |

## 3. Before you hand over

The service lets an unfinished or unchecked spec through for now. The goal is a spec that is strict once stored, so go through this list for everything the change set touches.

1. **Nothing is still running.** `checks.complete` is true and `checks.open` is empty. `unavailable` or `skipped` claims have no result: simplify them.
2. **No error, no known contradiction, nothing unfinished** in what you wrote.
3. **Every check that did not finish.** With `sampling.settled` it did finish, and what is missing is a fact about the stored data (operation-values.md). Otherwise, rewrite until it does:
   - split a Predicate with several claims into several;
   - judge one generic item with scalar nouns instead of a whole list;
   - read fewer lists in one claim; replace "fewer than N are larger" with `collect` and `limit`;
   - move combinations into a decision table, or split a table with many columns;
   - make a Lifecycle smaller.
4. **Every claim that is only sampled**, read from `checks`:
   - declare the ranges and `maxItems` that the requirement gives;
   - when few samples reach the claim, write the inputs so that more of them are valid: a start and a length instead of a start and an end;
   - write a factor that never changes as a constant formula, so that no variable multiplies another;
   - make a limit that is a setting a noun, so that small values are tried;
   - relate one pattern to the text, not two patterns to each other;
   - otherwise add rows at the threshold, and report it as sampled.
5. **Every Rule whose logic is only text.** In `get_coverage`, look for Rules with an empty `normalization.structured`, for Rules where it lists only `anchor` and the anchor has no `predicate` and no `effects`, and for `textOnly`. Nothing else reports them. Decide with authoring.md section 4: write the structure, or say which of the three kinds it is.
6. **Every Rule has rows**: no `status: "gap"`, and no outcome without a row under `operations`.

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
