# Claims about how the system runs: reading the results

A claim says something about every sequence of operations: "stock is never negative", "an order can always still be closed". A Rule holds them under `claims` of its `expression`.

**Not open yet.** This version refuses `claims` on write (`semantic.not_supported_yet`), and the whole batch with it. Do not try to get around that. Say what you can with an `invariant` Rule on each operation ([authoring/operation-values.md](authoring/operation-values.md)), and write the rest as a text Rule that says what is not checked. This file is for reading results once claims are open, in `claims` of `get_semantic_node` and `affectedClaims` of `get_spec_materials`.

## 1. Read in this order

1. **Is there a result?** `checked: false` is not a pass and not a failure. `state` says `queued`, `running` or `unavailable`: call `validate_change_set` with `wait: true` and read again. The reason `over_claim_limit`: it is beyond the limit and is not checked. No `state`: this version does not check it, or, in `affectedClaims`, the claim is outside the scope and nobody is checking it. Read its Rule, or call `validate_change_set` with `wait: true`.
2. **Is it about the right thing?** `about` lists the subjects; `owned` says whose each piece of data is. A wrong `per` gives a wrong answer that looks fine.
3. **Did it check anything?** `holds` with `vacuous` (`subject`, `premise` or `unsure`) proves nothing, even when `level` is `proved`. `fails` with `vacuous` is still a real failure, and it can stop the merge: what the claim needs is never created. Find out why the subject is never created, or the condition never happens.
4. **`outOfRange`**: calls that certainly give a noun a value its type does not allow, each with its path. Any conclusion can carry it. Fix these first, because the claim cannot be settled past such a call.
5. **`conclusion`**, with the table below.

| `conclusion` | It means | Do |
| --- | --- | --- |
| `holds`, `level` is `proved` | True for every sequence. `excluded` lists subjects that never exist | Say "proved" |
| `holds`, `level` is `bounded` | True only inside every entry of `limits` | Report the limits with it, never "proved" |
| `fails` | `path` is a real sequence that breaks it, step by step. A claim that something can be reached fails without a path: no sequence gets there. With `for`, `given` names one set of values that is never reached; there may be more | Fix the cause |
| `undecided` | Not finished. `reasons` says why and where. `possiblePath` may be wrong: one of its steps is not certain | Section 3 |

In a path, `null` is no value. An unknown value is `null` too, and is listed in `unknown`.

## 2. Findings

| Finding | Stops the merge | Do |
| --- | --- | --- |
| `claim.counterexample` | When this change set causes it | Walk the path and find the first step that the requirement forbids. Usually a condition or an effect is missing. Do not weaken the claim |
| `claim.out_of_range_reached` | When this change set causes it | The finding is on the outcome that gives the bad value, and `reached` has the path. Refuse the call, or limit the change |
| `claim.check_incomplete` | No | Section 3 |
| `claim.vacuous` | No | The claim checks nothing: correct its condition, or add what creates the subject |

- **No `claim.out_of_range_reached` does not mean that no value goes out of range.** It is found only while checking a claim, only among the operations that matter to that claim, and is listed only when the whole path is certain. Do not report its absence as a check that passed.
- When `effect.result_out_of_range` or `example.effect_out_of_range` already names the same outcome and noun, that finding carries `reached` and there is no second one. Both appear when only the path is new: a call added elsewhere made an old problem reachable. Then the one with the path blocks.
- `effect.result_out_of_range` without `reached` is not harmless. Nobody has found a way there, or no claim looked.

## 3. When it is not finished

Each entry of `reasons` has a code and a place. Common ones:

| Reason | Do |
| --- | --- |
| `spec_invalid` | Fix the errors in what it reads first |
| `owner_missing`, `start_guessed` | Write `per` or `initial` from the requirement ([authoring/stored-data.md](authoring/stored-data.md)). Ask when it does not say |
| `effect_missing`, `effect_conflict` | Write what the outcome changes the noun to, once |
| `exists_unhandled`, `unavailable_unhandled` | Say which outcome the caller gets then (`whenExists`, `whenUnavailable`) |
| `value_out_of_type` | A value may leave its type. When `outOfRange` is there, fix that call. When it is not, the path is not certain: look at the operation the reason names. When `detail` says it is another subject, that one can do it, and after that nothing about the claimed one is known either |
| `budget` | When the CPU time ran out, `recheck: true` together with `wait: true` tries once more. Otherwise say less in one claim |
| `construct_not_compared` | This version does not check something the claim uses. Rewriting the spec to avoid it is not the goal: report it |

What stays undecided is reported as not checked, with its reasons. It does not block the merge, and it is not a pass.
