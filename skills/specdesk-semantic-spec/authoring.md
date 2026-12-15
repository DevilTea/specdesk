# Authoring structured content

How to write typed nouns, formulas, Predicates, properties, decision tables and examples tables with `write_semantic_nodes`. Shapes here are the MCP key view: formulas, Predicates and properties are keyed by name, a decision table carries its name in `key`, references are written by name, and an element's `id` sits inside it.

> Scope: this covers structured content only. P1-29 will add EARS sentence patterns, Design by Contract mapping to anchor kinds, failure and exception questions per requirement, when not to use a Lifecycle (with counterexamples), how to write a bounded counter as a Lifecycle member, temporary aliases, topics and review threads.

## 1. Expected values come from the requirement

- Write every expected value in an examples row from the requirement text, a stakeholder's example or another spec, never from what `evaluate_expressions` computes. A row copied from the formula agrees with the formula by construction and cannot catch a formula that misreads the requirement (D328, D347).
- Use `evaluate_expressions` only to check a formula you wrote: give inputs from a requirement example and compare the result with the number the requirement states. Its response repeats this rule in `claim`.
- Suggested example rows (from a property counterexample in `validate_change_set`, or from an uncovered boundary or a surviving mutant in the Workbench Rule view) come with inputs filled and the expectation empty. Fill the expectation from the requirement; if the requirement does not answer it, ask, because the gap is a requirement gap (D347 (3)).
- A value placeholder `{{value:<column>}}` in a step may only name a column of this Scenario's examples table, never a formula outside it, and a placeholder naming an expected column is refused unless every row gives that column: the exported value becomes a product-test expectation (11 §2).

## 2. What `source` on an examples row means

Every row has a required `source`, with no default (D356):

- `requirement`: the expected values were written from the requirement.
- `derived`: the expected values were computed by hand or derived from another spec.

`source` decides the hint validate attaches when the row disagrees with the structure (D345 (5)): `requirement` says check the formula or the requirement first; `derived` says check the example first. It does not decide who is right. Mark it honestly, because a wrong `source` points the fixer at the wrong side.

Do not confuse it with the `source` of a column: in a decision table input or an examples column written as `{ id?, source }`, `source` is the noun, formula, Predicate, output or Lifecycle member the column reads.

## 3. Granularity

- One business rule per Rule. Its formulas, Predicates, properties, decision table and anchors live on that Rule; the statement summarizes them. Impact lists every referrer of a changed Rule (D147, D247), so unrelated rules in one Rule make the referrers of either look affected by a change to the other.
- A Rule holds at most one decision table (D326, D343). Several formulas and Predicates on one Rule are fine when they belong to the same business rule.
- Define each value once and reference it by name everywhere (D306). Do not restate a total inside a decision table, a Predicate or another formula; reference the formula.
- One invariant anchor per place (same Lifecycle, state or event, kind) on a Rule. To claim several things there, write one Predicate with `all`, or split the Rule; a second anchor is refused (D386).
- Formalize where an error is costly; a text-only Rule is still allowed (D306). A statement with numbers or thresholds and no structured content cannot be checked by anything (D398), so prefer structure for those. The normalization coverage counts the Rules with a decision table, formula, Predicate or Lifecycle anchor; mark every meaningful number or threshold in a statement as a number fragment, `{{number:10,000}}`, `{{number:2 秒}}`, `{{number:30%}}` (`{ number: "…" }` in a fragment array), and every number that is not a value (a section, a decision ID, 第 3 點) as a plain-text fragment, `{{plain:§7.4}}`, `{{plain:D405}}` (D413). Only a Rule statement takes them; the text inside is kept as written and shows unchanged. A Rule with a number fragment and no decision table, formula or Predicate gets the information `rule.normalization_hint`, which lists the fragments nothing checks; a Rule with only anchors gets it too, except for numbers that appear as integer, decimal or money literals in a Predicate one of its invariant anchors links (through the formulas and Predicates it uses, and the anchor's `assume`). Write the Predicate with the same number as the statement (`>= 30000`, not `> 29999`). Digits left unmarked in a statement's text are listed by validate as the information `semantic.text_number_unmarked` (in the write response and on the Rule in the Workbench) until you mark them; they get no hint. Mark a Rule `normalizationNotNeeded: true` only when it cannot be written as structured content, for example a response-time target; it then leaves the ratio and gets no hint. Decide this when you write the Rule, not after review: the mark is in the Rule's digest, so adding or removing it later makes a handoff stale and voids a waiver or accepted evidence bound to the Rule (D412). The two fragments are in the digest as well: mark numbers when you write the Rule, because re-marking later has the same effect (D413).
- A noun describes one data shape within one aggregate: a record `list` with `sum`, filters and Predicates. There is no cross-aggregate reference or quantifier yet (D313).
- Within one list, write "every item satisfies P" as "the count of items that do not satisfy P equals 0", and "at least one item satisfies P" as "the count of items that satisfy P is greater than 0". Count with `sum` of the literal `1` and a `where` (D420):

```json
"expression": { "formulas": { "itemsWithoutQuantity": {
  "type": { "type": "integer", "min": "0" },
  "expression": { "op": "sum", "list": "items",
    "of": { "literal": { "type": "integer", "value": "1" } },
    "where": { "op": "not", "args": [{ "op": "gte", "args": [
      { "field": "quantity" }, { "literal": { "type": "integer", "value": "1" } } ] }] } } } },
  "predicates": { "everyItemHasQuantity": { "predicate": { "op": "eq", "args": [
    { "formula": "itemsWithoutQuantity" }, { "literal": { "type": "integer", "value": "0" } } ] } } } }
```

  Evaluating such a count on examples works like any formula. A proof over it does not scale: a property or an anchor's sampled Predicate built on filtered sums usually exhausts the proof limit once the list can hold about 5 or more items (with the platform's default limit; whoever runs the instance can raise it), so its evidence stops at examples or sampled, not proved. This is the expected result, not an error in the Rule.
- Rows of one examples table share the Scenario's `eventPath`. Rows that need a different event path go in another Scenario. A Scenario uses either an `eventPath` or a state column for a given Lifecycle, not both (D354).

## 4. Naming discipline

Names are the keys of nouns, formulas, Predicates and decision tables. They share one namespace for the whole Workspace (D324).

- Write camelCase starting with a lowercase ASCII letter, letters and digits only (`^[a-z][A-Za-z0-9]*$`, at most 64 characters). Use English identifiers; put human wording in `title`.
- Names are unique ignoring ASCII case: `orderId` and `orderID` cannot both exist (D341). Check with `find_semantic_names` (by `prefix` and `kinds`) before creating one. A new name that a live definition already uses is refused; two change sets that each add it both write, and validate then blocks the merge with `validation.name_duplicate`.
- A deleted definition holds no name. Restoring one whose name a live definition now uses is refused: rename the live one first (both in one batch is fine) (D341).
- References are stored as IDs, so changing a key never breaks a reference (D324). But keep the element's `id` when you rename: an element written without `id` is matched by its key (ASCII case-insensitive), so a new key without `id` creates a new element and removes the old one, and references to the old one stop resolving (D342).
- A noun's key, its list field keys and its enum values are a data contract: they become JSON Schema and OpenAPI field names and the example data typed by the noun (D340, D358). Renaming one changes the contract; example datasets (fixtures) written with the old key become a validate error. Examples-table rows store IDs and survive the rename.
- Field keys follow the noun-key syntax and are unique in their noun ignoring case. Enum values are data: any non-empty one-line string, case-sensitive (`OPEN` and `open` differ) (D358, D374).
- Keys scoped to an element are not in the namespace: decision table output and rule keys (unique in the table ignoring case, D378), property keys (unique in the Rule), Lifecycle element keys (scoped to the Lifecycle).
- Reads write a name only when writing it back resolves to the same ID; otherwise they write the ID. Write data back as read and do not "fix" an ID into a name (11 §2).
- When a name is ambiguous or not found, the batch is refused; write the ID instead of guessing.

## 5. Units and currency

A numeric noun type (`integer`, `decimal`, `money`) may carry a `unit`; the unit is part of the type (D359).

**Writing a unit** (D367):

- String form: `"kg"`, `"1/kg"`, `"kg*m/s^2"`, `"kg^-1"`. `*` multiplies, `^` gives a nonzero integer exponent, at most one `/`, and everything after `/` is denominator. So `"J/kg*K"` means J/(kg·K), not (J/kg)·K.
- Object form: `{ "kg": -1 }` (name to nonzero exponent).
- Reads return the normal string: names in code-point order, negative exponents after `/`, exponent 1 omitted, `1` as an empty numerator (`"1/kg"`). Write it back as read.
- Unit names are your own vocabulary (`kg`, `g`, `箱`), case-sensitive (`mm` and `Mm` differ), with no spaces, `*`, `/`, `^` or brackets, not starting with a digit, `+`, `-` or `.`, and never `1`. Each name is an independent base unit.
- Currency is not a unit. Put it in `currency`; never write `"TWD/kg"` in `unit`. Fee per kilogram is `{ "type": "money", "currency": "TWD", "scale": 0, "unit": "1/kg" }`. Reads and `find_semantic_names` never put the currency in `unit`; `TWD/kg` appears only in display text.

**Computing with units** (D359):

- `add`, `sub`, comparisons, `min`, `max`, both branches of `if` and the options of `in` need the same unit; otherwise `UNIT_MISMATCH`. `mul` and `div` add and subtract exponents, so `parcelWeight × feePerKg` gives TWD. `round` and `sum` keep the unit. A formula's declared type must have the unit it computes.
- There is no implicit conversion: `kg + g` is `UNIT_MISMATCH`. Convert explicitly with a literal that carries a unit, such as `packagingWeight ÷ 1000 g/kg`, or a formula that is only that literal, to name the factor once.
- Every literal added to or compared with a unit-bearing value carries the same unit, including `0`. A bare `0` is `UNIT_MISMATCH`.
- Money follows the same rule for currency: different currencies, or money against a plain number, are `CURRENCY_MISMATCH`, so a literal compared with money carries the currency, `0` included.
- `div` always needs `scale` and `rounding`; `mul` needs `rounding` when it has a `scale`. A formula whose result has more decimal places than its declared `scale` needs an explicit `round` (or a `scale` and `rounding` on the `mul` or `div` that produces them).
- Values bound to a typed position carry no unit or currency of their own: examples row values, decision table cells and `evaluate_expressions` inputs are decimal strings in the unit of the column's source or the noun. A decision table therefore never converts.

```json
{ "op": "create", "kind": "noun", "data": { "key": "packagingWeight", "title": "Packaging weight", "definition": "Weight of the packaging material.", "type": { "type": "decimal", "scale": 0, "min": "0", "unit": "g" } } }
```

```json
"expression": { "formulas": { "shippingWeight": {
  "type": { "type": "decimal", "scale": 3, "unit": "kg" },
  "expression": { "op": "add", "args": [
    { "noun": "parcelWeight" },
    { "op": "div", "scale": 3, "rounding": "half-up", "args": [
      { "noun": "packagingWeight" },
      { "literal": { "type": "decimal", "value": "1000", "unit": "g/kg" } } ] } ] } } },
  "predicates": { "hasWeight": { "predicate": { "op": "gt", "args": [
    { "noun": "parcelWeight" },
    { "literal": { "type": "decimal", "value": "0", "unit": "kg" } } ] } } } }
```

Here `parcelWeight` is a `kg` noun. A unit, currency, type, scale or cycle error whose definitions all sit in this Rule refuses the write; one that involves another resource is a validate error that blocks the merge.

## 6. Decision table or formula

Pick by the shape of the requirement:

- **Formula**: the requirement computes a value: arithmetic, `round`, `min`, `max`, `sum` over list items, a small `if`. You get range claims (declared `min`, `max`), evaluation-failure checks, branch reachability and authored properties (11 §6).
- **Predicate**: the requirement is a yes/no condition used in more than one place: a compliance check, a decision table column, the claim of an invariant anchor.
- **Decision table**: the requirement chooses an outcome from combinations of conditions (enum values, booleans, numeric intervals, Lifecycle states) and you need every combination answered once. The checker proves completeness, overlap, contradiction and unreachable rules exactly over the inputs (11 §8, D326), and a condition Rule's table can carry `guards` for its condition events (D235). Use it for permission tables of state × operation too (D262).
- **Combine them**: compute in formulas and Predicates, decide in a table whose input columns name those formulas and Predicates. Formulas cannot read a decision table output (expressions reference only nouns, formulas and Predicates), so the table sits at the end of the chain and examples read its outputs as `"<table>.<output>"`.

Decision table rules of thumb:

- Choose the hit policy deliberately: `unique` (one rule per input), `first` (order matters; later rules shadowed by earlier ones are reported), `deny-overrides` (with `deny: { output, values }`). Under `unique` and `deny-overrides` a contradiction is a known contradiction (D392).
- Declare combinations that cannot happen in `infeasible` with a real `why`, instead of leaving them as gaps; an example row that lands in one is a known contradiction (D379).
- Cells are in the source's unit and grid: `"20000"`, or an interval `{ "gt": "20000" }`, or a list of those.

```json
"decisionTable": { "key": "paymentDecision", "inputs": ["amountMatchesTotal", "paymentMethod", "total"],
  "outputs": [{ "key": "allowed", "type": { "type": "boolean" } }], "hitPolicy": "first",
  "rules": [
    { "key": "amountMismatch", "when": { "amountMatchesTotal": false }, "then": { "allowed": false }, "why": "The paid amount must equal the total." },
    { "key": "cashOnDeliveryLimit", "when": { "paymentMethod": "COD", "total": { "gt": "20000" } }, "then": { "allowed": false } },
    { "key": "otherwise", "then": { "allowed": true } } ] }
```

## 7. Properties

Automatic claims need no authoring (11 §6, D347): the result stays in the declared range (counterexample: `formula.result_out_of_range`, a known contradiction); evaluation does not fail (division by zero is unfinished); every `if` branch is reachable (proved unreachable: `formula.branch_unreachable`, unfinished); structural monotonicity. Declare `min` and `max` on formula types to get the range claim. Automatic claims only catch contradictions inside the definition, not a wrong requirement, so write properties for what the requirement says about behaviour (D347 (2)).

**Format** (D361), under `expression.properties`, keyed by a key unique in the Rule:

```json
"properties": { "noCouponKeepsSubtotal": {
  "assume": { "op": "eq", "args": [{ "noun": "coupon" }, { "literal": { "type": "money", "currency": "TWD", "value": "0" } }] },
  "holds": { "op": "eq", "args": [{ "formula": "discounted" }, { "formula": "subtotal" }] } } }
```

- `assume` (optional): a Predicate the generated inputs must satisfy; other samples are skipped.
- `followUp` (optional): a second input set computed from the first. Map a scalar noun name to an expression; map a list noun to `{ "op": "map", "set": { <field key>: <expression> } }`, where `{ "field": … }` reads that item's original field. Unlisted nouns and fields are copied (D361).
- `holds` (required): the Predicate that must hold. Inside it, a reference with `"run": "followUp"` reads the second input set; without it, the first.

```json
"properties": { "moreQuantityNeverLowersSubtotal": {
  "followUp": { "lineItems": { "op": "map", "set": {
    "quantity": { "op": "add", "args": [{ "field": "quantity" }, { "literal": { "type": "integer", "value": "1" } }] } } } },
  "holds": { "op": "gte", "args": [{ "formula": "subtotal", "run": "followUp" }, { "formula": "subtotal" }] } } }
```

**What the checker does** (11 §6, D345, D347, D360):

- It first tries to prove the claim (interval analysis, linear integer arithmetic, unrolling a list that has `maxItems`). If it cannot, it samples inputs from the noun types, biased toward range ends and thresholds, with a seed taken from the compiled definition, so results are deterministic and renaming keys does not change them.
- A counterexample is shrunk to a small input and reported as `property.counterexample`, a known contradiction, with a suggested row. Fix the property, the formula or the requirement; never weaken the property just to silence it.
- No counterexample: the level shows on `get_semantic_node` under `properties[].checks` (`proved` or `sampled`, with why it was not proved, such as nonlinear or a list without `maxItems`). This is not a diagnostic and not verification evidence by itself (D312, D360).

**Vacuous and empty properties**:

- `assume` proved never true: `property.vacuous`, unfinished. The property checks nothing.
- Every second input out of range, or evaluation always failing: `property.sampling_incomplete`. A follow-up sample outside a noun's range is discarded, not counted as a counterexample; if all are discarded the check did not complete. Keep follow-ups inside the range, for example by adding to `assume` a bound below the noun's `max`.

**Pitfalls**:

- Do not restate the formula in `holds` (for example `total = discounted + shipping` when that is the definition). It always holds and constrains nothing; state a relation the requirement asserts.
- Nonlinear definitions (a variable times a variable) and lists without `maxItems` cannot be proved; expect `sampled`. Add `maxItems` when the requirement bounds the list.
- `run` is only allowed in `holds`, and only when the property has `followUp`.

**Invariant anchors**: an `invariant` anchor may link a Predicate with `predicate` (name or ID) and, only then, an `assume` written like a property's (D368). Without `assume` the Predicate is not sampled and its evidence is at most examples-consistent; with `assume`, it is sampled only on inputs satisfying it. Write in `assume` what may be assumed about the data in that state, because random inputs do not represent "the data in this state" (D263, D368).

## 8. Before and after writing

- Look up names first with `find_semantic_names`; read the Rule with `get_semantic_node` and write its data back as read, changing only what you mean to change. To rewrite a statement, send the fragment array you read or a string with the markers (`{{ref:…}}`, `{{number:…}}`, `{{plain:…}}`); sending back the display string `statementText` drops the references and the number and plain-text marks (D413).
- Check a formula on requirement examples with `evaluate_expressions` (`comparisons: true` lists every comparison and both sides). With `scenario`, it computes every row of that Scenario's examples table the way validate does.
- Before changing a shared definition, run `get_impact` with `refs`; after writing, run `validate_change_set` and fix every error. Known contradictions (for example `example.mismatch`, `property.counterexample`) do not block the merge but block delivery; unfinished and check-incomplete findings block neither, yet each one is a gap someone must close or explain (D265, D276).

## 9. Also assigned to this skill

Mark each Rule of an interface Feature (a CLI, a file format, an SDK interface, an event) `uiNotNeeded` until the Partition assignment design (D334) is done. This is authoring guidance, not a mechanical check (D336).
