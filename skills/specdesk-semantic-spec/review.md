# Reviewing semantic specs

Criteria for review Agents and humans checking a change set: structured content (formulas, Predicates, properties, decision tables, invariant anchors, examples tables; checks 1 to 12) and requirements in general (quality characteristics, Lifecycles, statements, Scenarios, relations, topics and threads; checks 13 to 16). Each check says what to read and what a finding looks like. Report findings on review threads anchored to the node or example row; recording a waiver or accepting evidence is a human's decision.

## How to read a change set

1. `get_changes` lists what changed: nodes with their `title`, and example rows as their own entries (kind exampleRow, with `holderTitle`, the title of their Scenario). Value changes propagate along formula and decision dependencies (D330); the dependents are not listed here but in `get_impact`, with relation expression.dependency or decisionTable.dependency.
2. `get_semantic_node` on each changed Rule returns the key view of `expression` and `decisionTable`, plus `definitions` (per formula and Predicate: generated `text`, `dependencies`, type, unit, and `checks` with level `proved`, `bounded` (with `size`) or `sampled`) and `properties` (with `checks`). A Rule with a decision table also has `decisionTableCheck`: the checker's findings and the regions of gaps, overlaps, contradictions and each row. On a Scenario it returns `examples.rows`, each row computed the way validate does, and `boundaries`: the boundary coverage of each Rule it demonstrates or reaches, with uncovered boundaries and suggested rows.
3. `validate_change_set` lists every diagnostic with its level and, for checks, its `kind`: `knownContradiction`, `unfinished`, `checkIncomplete` or `information` (D265, D276). Pass `wait: true` and repeat until `checks.complete` is true; before that, contradictions can still be missing (D499), and `baseOpen` means some `preExisting` marks can be missing too. It checks the whole Workspace, so `preExisting: true` marks a diagnostic the change set's base already had: review the others as this change set's. `resource` names the resource of each diagnostic, and a Lifecycle diagnostic also has `keyPath`, its position with elements named by key.
4. `get_impact` shows who references what changed. An example row is its own node held by its Scenario (D357): a Scenario whose rows alone changed has `changed: false` there; `get_changes` lists the changed rows (kind exampleRow, `holder`). `get_spec_materials` with `at: { changeSetId }`, a `scope` and `materials: ["rules", "readiness"]` shows `readiness` (blocking and advisory) and each Rule's evidence (kind, level, claim, assumptions) as an implementer will see it. A Lifecycle scope expands the whole Feature of each Rule anchored on it (D250), so its `readiness` also lists the other Rules of those Features, for example their coverage gaps. `get_coverage` lists the evidence of every Rule in the Workspace (or one Feature), so a Rule without evidence shows up even outside the scope you read.
5. `evaluate_expressions` recomputes any formula, Predicate or decision table on inputs you choose, without writing.

## Checks

### 1. Expected values trace to the requirement

- Read: each examples row (`get_semantic_node` on the Scenario), the requirement it demonstrates (topics in `derivedFrom`, the Rule statement), and the row's `source`.
- Check: every expected value with `source: requirement` can be found in or directly read off the requirement. Rows added together with a new formula whose expectations match its output exactly, at odd precision, with no requirement basis, were probably copied from `evaluate_expressions` (D328).
- Finding: "Row `<title>` expects 1080 for subtotal 1000; the requirement says orders of 1000 or more ship free. The value looks computed from the formula: write it from the requirement."

### 2. `source` is honest

- Read: `source` on each row; on a contradiction, the hint in the validate message.
- Check: `requirement` only where the expectation comes from the requirement; `derived` for values computed by hand or taken from another spec (D356). A wrong `source` makes the contradiction hint point at the wrong side (D345 (5)).
- Finding: "Row `<title>` is marked requirement, but the requirement states no amount for this case: mark it derived or get the number from the owner."

### 3. Statement and structure agree

- Read: the Rule statement next to `definitions[].text` (text generated from the structure, D306) and the decision table rules.
- Check: the structure is the authority and the statement its summary (D261). Thresholds, units, inclusive or exclusive bounds and outcomes must match.
- Finding: "Statement says 'over 1000', the formula uses `gte 1000`. Fix whichever the requirement contradicts."

### 4. Units and currency

- Read: noun types (`get_semantic_node` on the noun, or `find_semantic_names` for `unit` and `currency` at a glance), formula types and literals with units.
- Check:
  - Each quantity has the unit the requirement uses, and rates have the right direction (`1/kg` for per kilogram).
  - Conversion literals are written explicitly and the right way round: `÷ 1000 g/kg` turns grams into kilograms; `× 1000 g/kg` turns kilograms into grams (D359).
  - String units were not misread: everything after the single `/` is denominator, so `J/kg*K` is J/(kg·K) (D367).
  - No currency inside a `unit`; currency only in `currency`.
  - Numbers that should share a unit are not left dimensionless to avoid `UNIT_MISMATCH`.
- Finding: "`feePerKg` has unit `kg` instead of `1/kg`; `shippingFee` then computes TWD·kg², which only type-checks because its declared type was changed to match."

### 5. Names

- Read: `find_semantic_names` with the prefixes the change set introduced.
- Check: camelCase English keys that say what the value is; no near-duplicates that differ only in wording (exact case-insensitive duplicates are already a validate error, `validation.name_duplicate`). A renamed element kept its `id`; a noun key, field key or enum value change is a data-contract change and should be intentional, with example data updated (D340, D358).
- Finding: "`totalAmount` and `orderTotal` compute the same value on two Rules: keep one and reference it (D306)."

### 6. Representation and duplication

- Read: the Rules that hold related definitions; `dependencies` on each definition.
- Check:
  - Each value is defined once and referenced; a decision table reads formulas and Predicates as columns instead of restating them (D306).
  - A decision table is used where the outcome depends on combinations that must all be answered; a formula where a value is computed (see authoring §6).
  - One business rule per Rule; one Predicate per invariant anchor place, combined with `all` when needed (D386).
  - A Rule whose statement has numbers or thresholds but no structure cannot be checked (D398); ask whether it should be structured.
- Finding: "The free-shipping threshold 1000 appears in `shipping` and again as a cell in `deliveryDecision`: make the table read a Predicate `freeShipping`."

### 7. Decision tables

- Read: `validate_change_set` diagnostics on the table (gap, contradiction, overlap, unreachable rule, check incomplete), and the table's rules, `infeasible` entries and `guards`. `get_semantic_node` on the Rule adds `decisionTableCheck`: the same findings plus the regions of each gap, overlap and contradiction with a witness, so you can name the uncovered combinations instead of guessing them.
- Check:
  - The hit policy matches the requirement: `unique` when rules must not overlap, `first` when order expresses priority.
  - Every gap is either filled by a rule or declared infeasible with a `why` that holds in the domain; infeasible is not a way to hide a gap.
  - Under `unique` or `deny-overrides`, a contradiction is a known contradiction and blocks delivery.
  - Each guard's event is a condition event of this Rule, and some input combination produces it and some does not (D235).
- Finding: "Gap: `paymentMethod` = BANK_TRANSFER with total over 20000 has no rule, and the requirement does not say it is impossible."

### 8. Properties constrain something

- Read: `properties` on the Rule (`checks` levels) and validate diagnostics `property.counterexample`, `property.vacuous`, `property.sampling_incomplete` (fewer than 10 different inputs reached the claim, or another reason the message gives; not a pass, D526).
- Check:
  - `holds` states a relation from the requirement, not the formula's own definition restated (that always holds).
  - `assume` is satisfiable and not so narrow that it checks only a corner; `property.vacuous` means it never holds.
  - `followUp` stays within noun ranges; otherwise samples are discarded and the check does not complete.
  - The level is read correctly: `proved` covers what its text says; `bounded` covers only inputs with at most `size` items in each list before the operation; `sampled` means no counterexample in a bounded sample, not a proof (its text says how many inputs reached the claim, so 12 is weaker than 200), and sampling is not verification evidence on its own (D312, D360).
  - A counterexample was fixed at its cause, not by weakening `assume` or `holds` until it disappears.
- Finding: "`totalIsSum` asserts `total = discounted + shipping`, which is the definition of `total`; it can never fail. Replace it with what the requirement adds, for example that a larger coupon never raises the total."

### 9. Examples cover boundaries and discriminate

- Read: each threshold in the Rule's comparisons (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`), decision table interval ends and declared range ends; the rows' inputs. `evaluate_expressions` with a row's inputs and `comparisons: true` lists every comparison computed and both sides. Boundary coverage and suggested rows come with `boundaries` on a Scenario read with `get_semantic_node` and with each row of `get_coverage`. Spec mutation results are only in the Workbench Rule view; no MCP tool returns them yet.
- Check: rows sit on each threshold and on both sides of it, so `gte` vs `gt` and an off-by-one threshold would be caught. Uncovered boundaries (`example.boundary_uncovered`) and surviving mutants (`example.weak`) are information only (D328, D360), but on a costly rule they are worth a row whose expectation comes from the requirement.
- For a value that may be left out, check that the requirement says what no value means and that a row shows it (`null`). `*.value_absent` findings each need an answer: a default the requirement does not give, or an `isPresent` that silently passes, is a guess to raise with the author (D498).
- For a `collect`, check that `orderBy` follows the order the requirement gives, that the requirement (not the author) decides the last tie, and that it says what happens when no item matches. A `*.order_tied` finding is a question for the requirement; an identity field, or `ordered` on the list, added only to silence it is a guess. Check rows where two items tie on the first entry and where the best item is ruled out by `where` (D498). For a list formula with `limit`, also check a row with more matching items than `limit`, one with fewer, and one where two items tie at the cut (D512); a `*.rank_tied` finding is the same question.
- For a record, check that a comparison of whole records is what the requirement asks (it covers every field), that an effect writes the fields that stay the same, and that a row shows each optional record inside it left out (D498).
- For an effect that removes items (`edit`, or a list formula), read what happens to every list that points to them with a `ref`. validate reports a `ref` left without its item (`effect.ref_target_missing`, D519), but not when the outcome lists that noun in `changes` without an effect.
- For a text pattern, check a row that misses by one character and rows at the ends of each repeat; for `foldCase`, a pair that differs only in letter case (D497).
- Finding: "No row at subtotal exactly 1000, so changing `gte 1000` to `gt 1000` goes unnoticed. Add a row with subtotal 1000 and the expected shipping from the requirement."

### 10. Invariant anchors with a Predicate

- Read: the Rule's `anchors` (an invariant anchor's `predicate` and `assume`), diagnostics on the anchor from `validate_change_set`, and the Rule's evidence and `readiness` in `get_spec_materials` (an empty anchor scope is reported with coverage, not by validate; `get_coverage` lists it in the Rule's `findings`).
- Check: the anchor's scope has at least one row (rows that pass the anchored place, or rows of Scenarios demonstrating the Rule that have no position on that Lifecycle), or it is unfinished (D327, D355). `assume` describes what may be assumed about data in that state; when none of the samples meets it (`anchor.assume_unmet`), the evidence stays at examples level (D368).
- Finding: "The invariant on `paid` links `paidEqualsTotal`, but no row reaches `paid` and no Scenario demonstrates the Rule: the anchor scope is empty, so it is no evidence."
- An invariant anchored on an operation outcome counts only rows whose `when` names that operation and whose computed outcome is the anchor's outcome; its Predicate reads the after values (D464). Check that the rows reach that outcome, not only the expected one.

### 10a. Operation outcomes and after values

- Read: Scenarios whose `when` names an operation, their `outcome` and `after.<noun>` columns, and the operation's Rules (conditions, permissions, effects).
- Check: every outcome of the operation has a row that expects it in a passing outcome column (`operations` in `get_coverage` lists one target per outcome; every result except `passed`, `unchecked` and `unreachable` is a coverage gap (`gap: true`), and `exampleTargets` in `handoff.blockingCoverageGaps` makes the gaps of the operations the handoff's Rules anchor on block, D492; `incomplete: true` on an operation means an evaluation budget ran out and its `unchecked` outcomes may still be gaps) and every effect is reached (the Rule targets `outcome` and `effect`). A row whose outcome matches but whose after value differs points at an effect (D455). `example.model_unverifiable` means the expectation is written but not checked by the model: a text-only effect, a text-only condition, or an outcome from outside; decide whether it should be written as an expression. `example.effect_conflict` means two effects of the outcome disagree on a noun: fix the Rules, not the row. The same disagreement found on the model is `effect.conflict` on the operation; `anchor.effect_breaks_invariant` means an outcome's effects break an invariant anchored on it: check the counterexample in `sampling.inputs` against the requirement before changing the effect or the invariant (D464 (2), D495). For events the operation triggers (D493): `operation.event_unavailable_unhandled` means some reachable state does not allow the event and no `whenUnavailable` says what the caller gets then; decide the failure outcome with the requirement owner. A row expecting a `whenUnavailable` outcome needs the Lifecycle state that makes the event unavailable (a state column or an `eventPath`).
- Finding: "Row `token creating a token` expects `forbidden` and gets it, but no row reaches `created`, so the effect on `tokenCount` is never checked."

### 11. Diagnostics left unresolved

- Read: `validate_change_set`; `readiness.blocking` and `readiness.advisory` from `get_spec_materials` (`handoff.checks_pending` means claims in the scope are still being checked: call again, there is no readiness to judge yet).
- Check:
  - No diagnostic with `blocksMerge: true` remains: a validate error (including invalid Workspace settings, a file no approval rule covers, and a change set that changes nothing), or a known contradiction this change set brings that nobody has waived (its level is still `advisory`; D472). `mergeBlocked` sums them up with the checks the merge itself uses. Only `false` means the content does not block; `null` means not known yet: call again with `wait: true`. It covers only the content of the change set: it stays false while a draft flag, approvals, open blocking threads or impact confirmations still block the merge; the merge checks those separately (see the `validate_change_set` description; threads and confirmations are check 16).
  - Every known contradiction (for example `example.mismatch`, `example.infeasible`, `formula.result_out_of_range`, `property.counterexample`, a decision table contradiction) is fixed, or a human has recorded a waiver with a reason (D265).
  - Unfinished findings (for example `property.vacuous`, `formula.branch_unreachable`, a decision table gap) and check-incomplete findings each have an explanation or a follow-up; they block neither merge nor delivery, so they are easy to leave behind.
- Finding: "`example.mismatch` on row `<title>` (source: requirement) is still open: the formula or the requirement is wrong; neither the row nor a waiver addresses it."

### 12. Impact was checked

- Read: `get_impact` for the change set (or with `refs` for the changed definitions).
- Check: Rules and example rows that depend on a changed noun type, formula, Predicate or decision table (D330) were looked at, and their example rows still hold.
- Finding: "Changing `feePerKg` to per gram affects `shippingFee` on two other Rules; their rows were not updated."

### 13. Requirement quality (IEEE 29148)

Apply these to every changed Rule, whether or not it has structured content. The characteristics are those of ISO/IEC/IEEE 29148 for a single requirement and for a set.

- Read: the Rule's statement, notes, anchors and relations (`get_semantic_node`); its Feature and sibling Rules (`get_semantic_outline`); the nouns it references.

| Characteristic | Check | A finding looks like |
| --- | --- | --- |
| Necessary | Removing the Rule would leave a gap someone would notice. It traces to a Story through its Feature, or to a topic through `derivedFrom`. | "No Story motivates this Feature and the Rule has no source: who needs it?" |
| Appropriate | It says what must hold, not how to build it, unless the constraint itself is the requirement. | "The statement prescribes a cache; the requirement is the response time." |
| Unambiguous | One reading only. Terms are nouns, not synonyms; no "appropriate", "fast", "etc.", "and/or"; every pronoun has one referent. | "'It' can be the order or the payment; the two readings differ on refund." |
| Complete | The questions in authoring.md section 11 are answered: refusal, failure partway, repetition, limits. Units, currency and thresholds are stated. | "Nothing says what happens when the coupon exceeds the subtotal." |
| Singular | One obligation. "and" joining two duties, or two EARS patterns in one sentence, is two Rules. | "This Rule both limits retries and defines the lock duration; a change to one marks the other affected." |
| Feasible | It can be met within the other Rules and the model: no known contradiction involves it. | "The model cannot reach `refunded` once this condition holds." |
| Verifiable | Someone can tell whether it is met: a check, an example, or a named human acceptance (D264). Numbers are number fragments, and something checks them or the Rule is marked as not needing normalization. | "'Responds quickly' has no number and no acceptance method." |
| Correct | It says what the source says. Compare with the topic or requirement it derives from; expected values follow check 1. | "The source says 30 days from delivery; the Rule says from the order date." |
| Conforming | It follows the authoring method: an EARS pattern, the right anchor kind, the plainest representation that can be checked. | "A state-driven sentence with a `data` anchor: it should be an `invariant` on the state." |

For the set of Rules of a Feature, and of the change set:

- **Complete**: each public event of the Lifecycle the Feature uses has the Rules its kind calls for (a conditional event has a `condition` Rule; an event a role must not trigger has a `permission` Rule or a permission table). Each operation the Feature uses has a Rule for every failure outcome that is not `source: "environment"`, and an `effect` Rule for each noun its success changes and for each noun any outcome returns, unless the noun has a `definedBy` or holds a returned list that cannot be computed yet: one inside a record or an item, or one whose items hold a list or a set of text, integers or refs (authoring.md section 10a). An effect computes any other returned list from a list formula.
- **Consistent**: no two Rules conclude differently on the same case; terms mean the same thing everywhere; no Rule restates another with different numbers.
- **Feasible** and **comprehensible**: a reader can tell what the Feature does from its Rules without the discussion that produced them.
- **Able to be validated**: the Scenarios demonstrating the Feature would convince the person who asked for it.

### 14. Lifecycle fit and misuse

- Read: the Lifecycle's key view and checks (`get_semantic_node`), `get_derived_scenarios`, the Rules anchored on it (the `anchors` of each Rule; `get_spec_materials` with `materials: ["lifecycles"]` lists the anchors per event and state).
- Check that a Lifecycle is the right form (D232, D260, D262):
  - The subject has states, and at least one event means something different in different states. Otherwise it should be a Rule or a decision table.
  - States are not values of a data field ("small order", "large order"), and not roles.
  - A permission matrix is a decision table with a state column, not self-loops on every state.
  - No event exists only so that a Rule has somewhere to anchor.
  - Security guarantees, storage inconsistency and crash recovery are Rules, not states.
- Check the model itself:
  - Every state has a narrative and every public event a title and initiator that a user would recognise; derived Scenarios read as true stories.
  - Every conditional event has a `condition` Rule; no event is marked conditional without a data-dependent guard.
  - Each anchor has the right kind for what its Rule says (authoring.md section 10): order is not written as a `condition`; "who may" is `permission`, not `condition`.
  - Assertions state requirements, each marked necessary or exploratory on purpose. A necessary assertion that fails is a known contradiction; an assertion edited until it passes is a finding.
  - A counter member follows authoring.md section 15: the bound is a fixed small number from the requirement, the bound state is final, every count state has a narrative, a resetting counter asserts a per-round bound and the Rule says "per round". A bound that is a setting, or any elapsed time, should be a named event.
  - `lifecycle.check_incomplete` and `lifecycle.guard_check_incomplete` mean not checked. Nobody may describe that Lifecycle as verified.
  - For `lifecycle.state_unreachable_under_guards`, read the assumption printed with it (conditional events follow their guards; the values the guards read stay the same along the whole path) and judge whether it holds for this subject before accepting or dismissing the finding (D263, D405).
- Finding: "`orderSize` has states `small` and `large` and no event between them: this is the input of a decision table, not a Lifecycle."

### 15. Statements, Scenarios and relations

- Read: `get_changes` for the change set; each changed node with `get_semantic_node`.
- Statements:
  - Terms that have a noun are references, not plain text, so that a changed definition marks the Rule affected.
  - Meaningful numbers are number fragments; citations are plain-text fragments (D413). `semantic.text_number_unmarked` should not remain on a changed Rule.
  - The statement agrees with the structure (check 3) and does not restate the Lifecycle's order.
- Scenarios:
  - Each demonstrates a Rule or Feature, and the steps show that Rule being decisive: remove the Rule and the `then` would change.
  - Steps are concrete (named values, not "a valid order"), one line each, and refer to nouns.
  - A Scenario on a Lifecycle uses an `eventPath` or a state column, not both (D354); `replay_event_path` ends where the `then` says.
  - Failure and refusal paths have Scenarios, not only the path where everything works.
- Relations:
  - `motivates` runs from a Story to Features; `demonstrates` from a Scenario; `constrains` names other Features or Rules a Rule also constrains, never its own Feature (D336).
  - `derivedFrom` points at the topics the node really came from. It is origin, not authority, and never a substitute for a missing Story.
  - A Rule in the wrong Feature is a finding: its `parent` decides which usage contract it belongs to.
- Finding: "The Scenario demonstrates `refundWindow` but every step would pass with any window: no step is on the boundary."

### 16. Topics, threads and confirmations

- Read: `list_review_threads` and `get_review_thread` for the change set's nodes; `get_impact_confirmations`; the topics in `derivedFrom` (`get_topic`).
- Check:
  - Open questions from the topics were answered in Rules or are open threads, not silently decided in a statement.
  - No blocking thread is open (`review.open_blocking_thread` blocks the merge); threads marked ready really are answered.
  - Affected nodes outside the change set are in an impact confirmation thread, and none is stale (27 §3.1, D152). A node with `changed: true` in `get_impact_confirmations` needs no thread (D149): its `unlisted` status is expected.
- Finding: "The topic leaves 'partial refunds' open; the Rule allows them with no thread or decision recorded."
