# Reviewing structured content

Criteria for review Agents and humans checking formulas, Predicates, properties, decision tables, invariant anchors and examples tables in a change set. Each check says what to read and what a finding looks like. Report findings on review threads anchored to the node or example row; recording a waiver or accepting evidence is a human's decision.

> Scope: this covers structured content only. P1-29 will add the IEEE 29148 quality characteristics for requirements in general, Lifecycle misuse (D262) and the review of statements, Scenarios and relations.

## How to read a change set

1. `get_changes` lists what changed: nodes, and example rows as their own entries (kind exampleRow). Value changes propagate along formula and decision dependencies (D330), shown as relation expression.dependency or decisionTable.dependency.
2. `get_semantic_node` on each changed Rule returns the key view of `expression` and `decisionTable`, plus `definitions` (per formula and Predicate: generated `text`, `dependencies`, type, unit, and `checks` with level `proved` or `sampled`) and `properties` (with `checks`). On a Scenario it returns `examples.rows`, each row computed the way validate does.
3. `validate_change_set` lists every diagnostic with its level and, for checks, its `kind`: `knownContradiction`, `unfinished`, `checkIncomplete` or `information` (D265, D276).
4. `get_impact` shows who references what changed; `get_implementation_context` with `at: { changeSetId }` and a `scope` shows `readiness` (blocking and advisory) and each Rule's evidence (kind, level, claim, assumptions) as an implementer will see it.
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

- Read: `validate_change_set` diagnostics on the table (gap, contradiction, overlap, unreachable rule, check incomplete), and the table's rules, `infeasible` entries and `guards`.
- Check:
  - The hit policy matches the requirement: `unique` when rules must not overlap, `first` when order expresses priority.
  - Every gap is either filled by a rule or declared infeasible with a `why` that holds in the domain; infeasible is not a way to hide a gap.
  - Under `unique` or `deny-overrides`, a contradiction is a known contradiction and blocks delivery.
  - Each guard's event is a condition event of this Rule, and some input combination produces it and some does not (D235).
- Finding: "Gap: `paymentMethod` = BANK_TRANSFER with total over 20000 has no rule, and the requirement does not say it is impossible."

### 8. Properties constrain something

- Read: `properties` on the Rule (`checks` levels) and validate diagnostics `property.counterexample`, `property.vacuous`, `property.sampling_incomplete`.
- Check:
  - `holds` states a relation from the requirement, not the formula's own definition restated (that always holds).
  - `assume` is satisfiable and not so narrow that it checks only a corner; `property.vacuous` means it never holds.
  - `followUp` stays within noun ranges; otherwise samples are discarded and the check does not complete.
  - The level is read correctly: `proved` covers what its text says; `sampled` means no counterexample in a bounded sample, not a proof, and sampling is not verification evidence on its own (D312, D360).
  - A counterexample was fixed at its cause, not by weakening `assume` or `holds` until it disappears.
- Finding: "`totalIsSum` asserts `total = discounted + shipping`, which is the definition of `total`; it can never fail. Replace it with what the requirement adds, for example that a larger coupon never raises the total."

### 9. Examples cover boundaries and discriminate

- Read: each threshold in the Rule's comparisons (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`), decision table interval ends and declared range ends; the rows' inputs. `evaluate_expressions` with a row's inputs and `comparisons: true` lists every comparison computed and both sides. The Workbench Rule view also shows boundary coverage and spec mutation results; no MCP tool returns them yet.
- Check: rows sit on each threshold and on both sides of it, so `gte` vs `gt` and an off-by-one threshold would be caught. Uncovered boundaries (`example.boundary_uncovered`) and surviving mutants (`example.weak`) are information only (D328, D360), but on a costly rule they are worth a row whose expectation comes from the requirement.
- Finding: "No row at subtotal exactly 1000, so changing `gte 1000` to `gt 1000` goes unnoticed. Add a row with subtotal 1000 and the expected shipping from the requirement."

### 10. Invariant anchors with a Predicate

- Read: the Rule's `anchors` (an invariant anchor's `predicate` and `assume`), diagnostics on the anchor from `validate_change_set`, and the Rule's evidence and `readiness` in `get_implementation_context` (an empty anchor scope is reported with coverage, not by validate).
- Check: the anchor's scope has at least one row (rows that pass the anchored place, or rows of Scenarios demonstrating the Rule that have no position on that Lifecycle), or it is unfinished (D327, D355). `assume` describes what may be assumed about data in that state; when none of the samples meets it (`anchor.assume_unmet`), the evidence stays at examples level (D368).
- Finding: "The invariant on `paid` links `paidEqualsTotal`, but no row reaches `paid` and no Scenario demonstrates the Rule: the anchor scope is empty, so it is no evidence."

### 11. Diagnostics left unresolved

- Read: `validate_change_set`; `readiness.blocking` and `readiness.advisory` from `get_implementation_context`.
- Check:
  - No validate errors remain; they block the merge.
  - Every known contradiction (for example `example.mismatch`, `example.infeasible`, `formula.result_out_of_range`, `property.counterexample`, a decision table contradiction) is fixed, or a human has recorded a waiver with a reason (D265).
  - Unfinished findings (for example `property.vacuous`, `formula.branch_unreachable`, a decision table gap) and check-incomplete findings each have an explanation or a follow-up; they block neither merge nor delivery, so they are easy to leave behind.
- Finding: "`example.mismatch` on row `<title>` (source: requirement) is still open: the formula or the requirement is wrong; neither the row nor a waiver addresses it."

### 12. Impact was checked

- Read: `get_impact` for the change set (or with `refs` for the changed definitions).
- Check: Rules and example rows that depend on a changed noun type, formula, Predicate or decision table (D330) were looked at, and their example rows still hold.
- Finding: "Changing `feePerKg` to per gram affects `shippingFee` on two other Rules; their rows were not updated."
