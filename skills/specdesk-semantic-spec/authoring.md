# Authoring semantic specs

How to write typed nouns, formulas, Predicates, properties, decision tables and examples tables with `write_semantic_nodes`. Shapes here are the MCP key view: formulas, Predicates and properties are keyed by name, a decision table carries its name in `key`, references are written by name, and an element's `id` sits inside it.

Sections 1 to 9 cover structured content. Sections 10 to 18 cover the method around it: from a requirement sentence to nodes and anchors, the questions every requirement must answer, which representation to choose, where definitions go, Lifecycles, counts and time, and how to work in a change set with topics and review threads. When you start from prose requirements, read 10 to 14 first.

## 1. Expected values come from the requirement

- Write every expected value in an examples row from the requirement text, a stakeholder's example or another spec, never from what `evaluate_expressions` computes. A row copied from the formula agrees with the formula by construction and cannot catch a formula that misreads the requirement (D328, D347).
- Use `evaluate_expressions` only to check a formula you wrote: give inputs from a requirement example and compare the result with the number the requirement states. Its response repeats this rule in `claim`.
- Suggested example rows (from a property counterexample in `validate_change_set`, from an uncovered boundary in `boundaries` on a Scenario read with `get_semantic_node` or in `get_coverage`, or from a surviving mutant in the Workbench Rule view) come with inputs filled and the expectation empty. Fill the expectation from the requirement; if the requirement does not answer it, ask, because the gap is a requirement gap (D347 (3)).
- A value placeholder `{{value:<column>}}` in a step may only name a column of this Scenario's examples table, never a formula outside it; naming anything else refuses the write. A placeholder naming an expected column needs that column in every row: the exported value becomes a product-test expectation (11 §2). A row without it does not refuse the write, but `validation` in the response lists it, it is a validate error that blocks the merge, and the Gherkin export refuses the Scenario until every row gives it.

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
- A noun describes one data shape. Fields that belong to one value go in a `record` (section 5): a response with a status and a body is one noun, not one noun per field. A list may name an `identity` field (text, integer or enum; its values are unique in the list), and a field may be `{ "type": "ref", "list": "<list noun>" }`, whose value is the identity of an item of that list. When the child is read on its own or others point at it, write one-to-many as a ref field on the child list (`widgets.view` → `views`, D467). When it only exists as part of one value (the lines of an order), make it a list inside the record (section 5, D508).
- Within one list, write "every item satisfies P" with `forall` and "at least one item satisfies P" with `exists` (D467, replacing the count-equals-0 idiom of D420). Count matching items with `count` and a `where`; read a referenced item's field with `follow`:

```json
"expression": { "predicates": {
  "everyItemHasQuantity": { "predicate": { "op": "forall", "list": "items", "holds": { "op": "gte", "args": [
    { "field": "quantity" }, { "literal": { "type": "integer", "value": "1" } } ] } } },
  "everyWidgetUsesMaterial": { "predicate": { "op": "forall", "list": "widgets", "holds": { "op": "eq", "args": [
    { "field": "view", "follow": ["app", "designSystem"] }, { "literal": { "type": "enum", "value": "MATERIAL" } } ] } } } },
  "formulas": { "largeItems": { "type": { "type": "integer", "min": "0" },
    "expression": { "op": "count", "list": "items", "where": { "op": "gt", "args": [
      { "field": "quantity" }, { "literal": { "type": "integer", "value": "10" } } ] } } } } }
```

  These operators nest (D487 (2)). Name the item with `as` and say which item a field belongs to with `of`. "Every file that has code owners is approved by one of them":

```json
{ "op": "forall", "list": "files", "as": "file", "holds": { "op": "any", "args": [
  { "op": "not", "args": [{ "op": "exists", "list": "owners", "as": "o", "holds":
    { "op": "eq", "args": [{ "field": "file", "of": "o" }, { "field": "path", "of": "file" }] } }] },
  { "op": "exists", "list": "owners", "as": "o", "holds": { "op": "all", "args": [
    { "op": "eq", "args": [{ "field": "file", "of": "o" }, { "field": "path", "of": "file" }] },
    { "op": "exists", "list": "approvals", "as": "a", "holds":
      { "op": "eq", "args": [{ "field": "user", "of": "a" }, { "field": "user", "of": "o" }] } }] } }] } }
```

  With one item in reach, `as` and `of` may be left out; inside a nested operator every `field` needs `of`. An inner name must differ from the names around it. Pick names from the domain (`file`, `order`), since the Workbench and handoffs show them (`file.path`). Write "no duplicates" as "exactly one item equals it": `forall` over the list as `a`, holding that the `count` of the same list as `b`, where `b`'s key equals `a`'s key, is 1. The wrong pairing is the usual mistake ("any owner approved" instead of "one owner of each file approved"), so give an example row where one file is approved and another is not; the mutation check also swaps `forall` and `exists` and reports rows that cannot tell them apart.
  Order and equality. Write `"ordered": true` on a list only when the order of its items means something (steps of a flow, a ranking). Then `{ "position": "s" }` is the place of the item named `s`, counted from 1, and it always needs the name. "The steps are numbered in order" is `forall` over `steps` as `s`, holding `{ "field": "number", "of": "s" }` = `{ "position": "s" }`. `eq` between two lists compares an ordered list place by place, and any other list by its items and how many times each occurs: the same mail sent twice is not the same as once. That makes "doing it twice equals doing it once" a real check. Without `ordered`, reading a position is a type error, and an example row whose list differs only in order matches with the information `example.list_order`: declare `ordered` if the order was meant to count. Equality of long lists without `ordered` is proved only for a few items per list and is `bounded` or `sampled` beyond that.

  Take the first item. "Among the available hosts, the highest priority, then the one not booked for longest" is one `collect`:

  ```json
  {
    "op": "collect", "list": "hosts", "as": "h", "first": true,
    "where": { "op": "eq", "args": [{ "field": "available", "of": "h" }, { "literal": { "type": "boolean", "value": true } }] },
    "orderBy": [
      { "by": { "field": "priority", "of": "h" }, "direction": "desc" },
      { "by": { "op": "coalesce", "args": [{ "field": "lastBookedAt", "of": "h" }, { "literal": { "type": "instant", "value": "1970-01-01T00:00:00Z" } }] } },
      { "by": { "field": "name", "of": "h" } }
    ],
    "of": { "field": "name", "of": "h" }
  }
  ```

  - Every `by` needs a value for every item that matches: say with `coalesce` where an item without one goes. In the example a host never booked comes first.
  - No item matches: there is no value. Make the formula `optional`, or give a default with `coalesce`; an effect usually belongs to an outcome whose condition says that someone is available. Otherwise validate reports `*.value_absent` and names the list.
  - On a list with `"ordered": true` the order of the list settles what `orderBy` leaves tied, whatever the `direction`: the earlier item is taken. Declare `ordered` only when the order of the items means something, not to silence a finding.
  - On any other list, several items come first with different results: the spec does not say which one, so there is no answer. validate reports `formula.order_tied`, `property.order_tied`, `effect.order_tied` or `anchor.order_tied` (unfinished, does not block the merge) with an input that does it. Ask what decides then; add it as the last entry of `orderBy`. The identity field always settles it, but it is a decision: do not add it without asking when the requirement is silent.
  - Take several fields of the chosen item with `"of": { "record": { … } }`. Without `of` the result is the whole item, which does not fit a record noun or formula type with fields of its own.
  - Write what the order is for as a property: "no available host has a higher priority than the chosen one". It catches two entries of `orderBy` written in the wrong order. Give rows that tell the entries, their direction and the `where` apart; ones that do not are `example.weak`.

  Take several items. "Keep the newest `keep` autosaved versions" is a formula whose type is a list and whose whole expression is one `collect` with `limit` instead of `first`:

  ```json
  {
    "type": { "type": "list", "identity": "id", "fields": [{ "key": "id", "type": { "type": "integer" } }] },
    "expression": {
      "op": "collect", "list": "versions", "as": "v",
      "where": { "op": "eq", "args": [{ "field": "kind", "of": "v" }, { "literal": { "type": "enum", "value": "auto" } }] },
      "orderBy": [{ "by": { "field": "savedAt", "of": "v" }, "direction": "desc" }, { "by": { "field": "number", "of": "v" }, "direction": "desc" }],
      "limit": { "noun": "keep" },
      "of": { "record": { "id": { "field": "id", "of": "v" } } }
    }
  }
  ```

  - `{ "noun": "versions" }` as the type gives items of the same shape as that list; then leave `of` out to keep whole items. Never add `optional`: a list formula with nothing in it is the empty list.
  - Other formulas, predicates and properties read it with `"list": { "formula": "kept" }`. `eq` compares it with a whole list only when both have the type of the same list noun. An examples row writes the expected list of items.
  - `limit` without `orderBy` is a type error unless the list is `ordered`. When `limit` cuts between items that tie and the results differ, validate reports `*.order_tied` as above; two versions saved in the same second are the usual case. Declare `"ordered": true` on the formula's type only when the order of the result means something; then every tie has to be settled.
  - Do not write "the newest N" as "fewer than N items are newer": items with the same time get the same count, so too many or too few are kept. validate reports it as `formula.rank_tied` or `effect.rank_tied`.
  - To join lists, write the whole expression as `{ "op": "concat", "args": [<collect>, …] }`: each part is one `collect` without `first`, with its own `where`, `orderBy`, `limit` and `of`, and every part must give the fields of the formula's type. "The definitions after a batch of writes" is the definitions no write touches, followed by the written ones. Nothing is removed as a duplicate: when the type has an `identity`, exclude from one part the items the other part gives, or validate reports `formula.result_out_of_range`. An `ordered` type keeps the order of `args`, and every part needs an order.
  - A list noun cannot be `definedBy` a list formula: read the formula where the list is needed, or state the result as a property over it. An effect, and the `followUp` of a property, can set a whole list noun to one (section 10a).

  A predicate written by name cannot be used where items are read, but a noun computed by its `definedBy` (a formula or a predicate) can: its value does not depend on the item. An examples row that reads along a ref must give every list the expression reaches; a row checks a ref against the target list it gives (D487 (1)), and duplicate identities or refs to no item are errors (`example.value_invalid`, `fixture.value_mismatch`).
  Evaluating these on examples works like any formula. A proof over a list is bounded by the proof limits: with the platform's default limit a `forall` or `exists` proves up to about 10 items per list, a `count` with `where` about 9, and reading along a ref about 6 items per list (each extra list multiplies the work). Nested operators multiply too: three lists nested three deep are checked completely up to at least 4 items each. Past that, or on a list without `maxItems`, the checker goes up from 0 items per list as far as the limits allow, and the level is `bounded` ("With at most N item(s) in each list, … Longer lists were not finished."), not proved (D496). This is the expected result, not an error in the Rule. The size counts the items before the operation or in the first input. Reading along refs is the slowest kind: a claim over three lists linked by refs takes about 2 seconds with 2 items per list and about 5–8 seconds beyond that, on every write response and validate that checks the Rule (D488).
- Reach for a list only when the Rule compares or counts across items. When it holds for each item on its own ("a token's effective permission is selected, held by the owner and allowed by the policy", checked permission by permission), describe one generic item with scalar nouns, such as a boolean per condition, and write the Rule over that item. The checks can then prove it; the same Rule over a list of 36 permissions with filtered sums cannot (D451 (2)).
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

Here `parcelWeight` is a `kg` noun. A unit, currency, type, scale or cycle error does not refuse the write, even when every definition sits in this Rule: `validation` in the response lists it, and it is a validate error that blocks the merge until you fix it.

**Time, text and sets** (D465, D466, D467): a noun type can also be `duration` (seconds, with `scale`), `instant` (UTC, whole seconds), `text` (one line, optional `maxLength` and `pattern`) or `set` (`of` names an enum noun by key, alias or ID). Write times in ISO 8601 (`PT90M`, `P1DT2H`, `2026-03-01T00:00:00Z`); durations take days, hours, minutes and seconds only, with no months or time zones, and a negative duration has a leading minus (`-P1D`). Values are stored as written and compared by seconds; results come back in the normal form (`P1DT1H1M1.5S`, zero is `PT0S`). `instant - instant` is a duration, and `instant ± duration` is an instant only when the duration is whole seconds: a duration with a `scale` gives `SCALE_MISMATCH` there, so `round` it to scale 0 first (D484). A duration never mixes with a `unit`. Text compares with `eq`, `neq` and, in code point order, `gt`, `gte`, `lt`, `lte`; it has no `in`. Sets use `contains`, `subset`, `isEmpty`, `union`, `intersect`, `difference` and `count`, never `eq`; examples rows and fixtures write a set as an array of enum values. Decision table columns and outputs take only boolean, integer, decimal, money and enum.

**Sets of text, integers and identities.** When the values are not a fixed enum, write the type of each value in `of`:

```json
{ "type": "set", "of": { "type": "text", "maxLength": 20 }, "maxItems": 5 }
{ "type": "set", "of": { "type": "integer", "min": "1", "max": "65535" }, "maxItems": 10 }
{ "type": "set", "of": { "type": "ref", "list": "skills" } }
```

- Use `ref` when each value names an item of a list noun ("the skills a job needs"); the list needs an `identity`. In an examples row that gives the list, every value must be the identity of one of its items. Use a list noun instead when a value has more than one part, repeats, or has an order.
- Give `maxItems` when the requirement has a limit. Without it, a claim over a set of text is only checked up to a small size, not proved.
- A literal names its type: `{ "literal": { "type": "set", "of": "text", "values": ["urgent"] } }`, or `"of": "integer"` with values as strings. An enum set literal still has no `of`.
- "Every needed skill is held" is `subset` (`{ "op": "subset", "args": [{ "field": "needs" }, { "noun": "heldSkills" }] }`); "has the tag urgent" is `contains`. `unionOver` joins the sets of a list; for "in the set of every item", write `forall` with `contains`, because `intersectOver` does not take these sets.
- Rows and fixtures write an array without repeats: `["go", "js"]`, `["80", "443"]`. The order does not matter.

**Text patterns and letter case** (D497). Use these instead of leaving "must look like" and "ignoring case" in prose:

- A `pattern` on a text type says what every legal value looks like, so an input that breaks it cannot appear in an example row. When the requirement says what happens to a bad value ("reject a key that does not start with a lowercase letter"), leave the pattern off the input noun and test it with `matches` in a condition Predicate, so a row can hold the bad value.
- `{ "op": "matches", "args": [<text>], "pattern": "..." }` matches the whole text. Leave out `^` and `$`. Supported: characters, `.`, `\d` `\w` `\s` and their capitals, `[...]`, `[^...]`, `*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}` (at most 100), `|`, groups and `(?<name>...)`. Lookahead, lookbehind, back references, `\b` and `\p{...}` are refused; write two Predicates instead of a lookahead.
- `{ "op": "foldCase", "arg": <text>, "letters": "ascii" }` removes letter case. Fold both sides of the comparison. Choose `ascii` for keys, codes and identifiers and `unicode` for names people type; the requirement decides, so ask when it only says "ignoring case".
- Give rows on both sides: a text that matches, one that misses by one character, and lengths at the ends of a repeat. For `foldCase`, a pair that differs only in case. Mutants of the pattern repeats and a dropped `foldCase` that no row catches are reported as `example.weak`.
- Claims that relate two different patterns stay at Sampled: the prover treats text as opaque.
- Checking a pattern has a fixed step budget. Long repeats next to each other (`.{0,100}.{0,100}.{100}`) can use it up, and the check then says it did not finish. Prefer `maxLength` for the length and a pattern for the characters.

```json
"expression": { "predicates": {
  "keyIsWellFormed": { "predicate": { "op": "matches", "args": [{ "noun": "newKey" }], "pattern": "[a-z][A-Za-z0-9]*" } },
  "keyIsFree": { "predicate": { "op": "not", "args": [{ "op": "exists", "list": "definitions", "holds": { "op": "eq", "args": [
    { "op": "foldCase", "arg": { "field": "key" }, "letters": "ascii" },
    { "op": "foldCase", "arg": { "noun": "newKey" }, "letters": "ascii" } ] } }] } } } }
```

**Values that may be left out** (D498). When the requirement says a value can be missing ("the expiry date is optional", "nobody assigned yet"), say so in the type instead of inventing a stand-in such as `0` or an empty text:

- `"optional": true` goes on a scalar or `record` noun, a field of a list or record (a `ref` too) or a formula type. A list noun is empty instead; an identity field and a decision table output always have a value.
- Using a missing value directly has no answer, and validate reports it with an input that does it and names the noun or field left out (`formula.value_absent`, `property.value_absent`, `effect.value_absent`, `anchor.value_absent`; unfinished, does not block the merge). Decide from the requirement what no value means, then write it: ask `isPresent` first, give a default with `coalesce`, or leave such items out with `where`. When the requirement does not say, ask; do not pick a default yourself.
- `all`, `any` and `if` stop at the first answer in the order written, so ask before you use: `any(not isPresent(x), now < x)`, not the other way round. `sum`, `count`, `forall` and `exists` compute every item, and one item without the value leaves the whole result without an answer.
- `{ "absent": true }` is no value in an expression: a branch of `if`, the value of an optional formula, or what an effect sets a noun to ("clears the assignee"). Test for it with `isPresent`, never with `eq`.
- A decision table column that may have no value needs a rule for it, or the table has a gap: `{ "absent": true }` matches no value and `{ "absent": false }` any value. A column left out of `when` matches both.
- In an examples row, no value is `null` for a whole column, in `values` and in `expect`; leaving the column out is still a missing value. In a list item, a record or example data, leave the field out. Give at least one row without the value: coverage lists an optional noun or formula that no row leaves empty (`example.boundary_uncovered`).

```json
"expression": { "predicates": { "couponIsValid": { "predicate": { "op": "any", "args": [
    { "op": "not", "args": [{ "op": "isPresent", "args": [{ "noun": "couponExpiresAt" }] }] },
    { "op": "lt", "args": [{ "noun": "now" }, { "noun": "couponExpiresAt" }] } ] } } },
  "formulas": { "payable": { "type": { "type": "integer" }, "expression": { "op": "sub", "args": [
    { "noun": "orderTotal" },
    { "op": "coalesce", "args": [{ "noun": "couponAmount" }, { "literal": { "type": "integer", "value": "0" } }] } ] } } } }
```

**Records** (D498). When the requirement describes one thing with several fields (a response, an address, a price with its tax), give it one noun of type `record` instead of a flat noun per field:

- Reuse a shape by writing the field or formula type as `{ "noun": "<name>" }`. Two nouns that each write the same fields have different types and do not compare. The field follows the noun it names, so a change there shows up in Impact here. The noun must have a type; missing nouns, wrong kinds, loops and types that grow too large are validate errors (`noun.field_noun_*`).
- Read a field with `{ "noun": "response", "follow": ["body", "code"] }`. When `body` may be left out, ask `isPresent` on `body` first: reading a field inside a record that has no value has no answer, even when that field is itself optional.
- Write a whole record with `{ "record": { … } }`. A field you leave out has no value, which is a type error for a required field. An effect replaces the whole record, so write the fields that do not change as well, read from the noun itself.
- When one field has no answer (a missing value used directly, a division by zero), the whole record has none, and so has every comparison with it. Fix the field that the finding names, for example `response.body.code`.
- `eq` and `neq` compare every field; a field left out on both sides counts as equal. Records have no order. Compare one field when the requirement is about one field.
- Decision table columns do not take a record: name the field with a formula and use that formula as the column. A `ref` is a field only inside the items of a list.
- In rows and example data a record is an object with the field keys: `{ "status": "200", "body": { "code": "ok" } }`. Give a row for each optional record inside it left out.

**Fields that exist only in some cases** (D509). When the requirement says "a percentage discount has a rate, a fixed discount has an amount", do not make both fields `optional`: say when each one exists.

- `{ "key": "percent", "type": { "type": "integer", "onlyIf": { "kind": ["PERCENT"] } } }`: the field is required when `kind` of the same item or record is one of these values, and may not be given otherwise. When `kind` itself is left out, the field may not be given either.
- `{ "noun": "decisionTableFile", "loosen": ["infeasible.why"] }` as the type of a noun: the same shape, but the listed fields may be left out and their pattern, range and length are not checked. Use it for data that comes in and may be refused ("a file without `why` is refused"): the rule and its example rows read the loose noun, and tell the cases apart with `isPresent`. Do not copy the noun. It may also be the type of a field, not of a formula. The identity of a list cannot be loosened.
- The condition names exactly one enum field of the same item or record, with values of that enum. A condition on several fields, a number or a field elsewhere is a Predicate, not a shape: write it as an `invariant` Rule.
- Ask the condition before you read the field: `if kind eq PERCENT then percent …` always has a value; reading `percent` without asking is `formula.value_absent`. In a `sum` or `count`, put the condition in `where`.
- A formula or an effect that builds the record changes both together: setting `kind` to `FIXED` needs `amount` and leaves out `percent`. Leaving out a field that the new `kind` needs is `effect.value_absent` or `formula.value_absent`; keeping one that it rules out is `formula.result_out_of_range` for a formula. For an effect it is `effect.result_out_of_range`, also without an examples row that reaches it.
- Give at least one row for each kind.

**Lists inside a record** (D508). `{ "key": "lines", "type": { "noun": "orderLines" } }` or a list type written in place, `"optional": true` or not:

- Name one list noun in every field that holds the same kind of list. Two lists that each write the same fields have different types, so one cannot go where the other is expected.
- Read it item by item with `"list": { "noun": "order", "follow": ["lines"] }` in `count`, `sum`, `unionOver`, `intersectOver`, `forall`, `exists` and `collect`. When the list is optional, ask `isPresent` first; no value and an empty list are different.
- The noun must be an input: a list inside a noun computed by its `definedBy` cannot be read item by item. Read it from the noun that the formula takes it from.
- An effect or a `followUp` keeps such a list: write `{ "noun": "order", "follow": ["lines"] }` for the same field (inside a `map`, `{ "field": "box", "follow": ["lines"] }`, or leave the field out), or `{ "absent": true }` for an optional one. To model an operation that changes the items, keep the list as a noun of its own.
- `eq` and `neq` compare whole lists, and records that hold them, when both take the list type from the same noun (see "Order and equality" in section 3).
- Read a list inside the items of another list with a nested operator (section 3): `"list": { "field": "lines", "of": "order" }`. "Every line of every order has a positive quantity" is `forall` over `orders` as `order`, holding a `forall` over that list as `line`, holding `{ "field": "qty", "of": "line" }` > 0.
- A requirement about the shape itself ("every infeasible combination has an ID and a reason") is a Rule anchored on those fields: `{ "nounId": "decisionTableFile", "kind": "shape", "fields": ["infeasible.id", "infeasible.why"] }`. Keys are joined with dots and go through records, lists (also one inside another list) and fields that take the type of a noun. One anchor per noun, with every field the Rule is about; a field removed later blocks the merge (`anchor.field_missing`). It counts as evidence of the kind `shape`: `structure` when the fields exist, `examples` once example data or example rows with a valid value give every one of them, so write a sample that includes the optional ones. The type does the checking, not the anchor: say "required" by not writing `optional`, a format with `pattern`. `summary.shapeOnly` in `get_coverage` counts the Rules with no other evidence.

```json
"expression": {
  "predicates": { "failedWithCode": { "predicate": { "op": "all", "args": [
    { "op": "isPresent", "args": [{ "noun": "response", "follow": ["body"] }] },
    { "op": "eq", "args": [{ "noun": "response", "follow": ["body", "code"] }, { "literal": { "type": "enum", "value": "NOT_FOUND" } }] } ] } } },
  "formulas": { "emptyResponse": { "type": { "noun": "response" },
    "expression": { "record": { "status": { "literal": { "type": "integer", "value": "204" } } } } } } }
```

## 6. Decision table or formula

Pick by the shape of the requirement:

- **Formula**: the requirement computes a value: arithmetic, `round`, `min`, `max`, `sum` over list items, a small `if`. You get range claims (declared `min`, `max`), evaluation-failure checks, branch reachability and authored properties (11 §6).
- **Predicate**: the requirement is a yes/no condition used in more than one place: a compliance check, a decision table column, the claim of an invariant anchor.
- **Decision table**: the requirement chooses an outcome from combinations of conditions (enum values, booleans, numeric intervals, Lifecycle states) and you need every combination answered once. The checker proves completeness, overlap, contradiction and unreachable rules exactly over the inputs (11 §8, D326), and a condition Rule's table can carry `guards` for its condition events (D235). Use it for permission tables of role × state too (D262); the operation itself is no longer an enum noun column but the `{ "operation": true }` column of a Rule anchored on those operations, with an output of their outcomes (section 10a, D463, D489).
- **Combine them**: compute in formulas and Predicates, decide in a table whose input columns name those formulas and Predicates. A formula, a Predicate or another table's input column can read a table's output with `{ "output": "<table>.<output>" }` (D468), and examples read outputs as `"<table>.<output>"`. Each table is still checked on its own: a downstream table or formula is checked for every value of the output's type, not only the values the upstream table can decide.
- **Name a computed value**: when the requirement names a value that a formula, Predicate or table output computes ("the shipping fee", "is eligible"), give the noun `definedBy` (`{ "formula": "shippingFee" }`, `{ "predicate": "eligible" }` or `{ "output": "paymentDecision.allowed" }`; D468). Its type must be exactly the definition's type (D485), so write the formula's or output's type as `{ "noun": "<this noun>" }` (an output or a Predicate always has a value, so a noun computed by one is never `optional`); a mismatch, or a noun without a type, is `noun.defined_by_type` and blocks the merge. The noun is no longer an input: definitions that read it use the computed value, in an examples table it can only be an expected column (validate reports it as an input column of the wrong kind), and a property's `followUp` cannot change it (`property.follow_up_computed`; change the nouns its definition reads instead, D486). Names in `definedBy` and `{ "output": … }` resolve as of after the whole batch, so one batch can create or rename a table and read its outputs by the new names (D486). A loop through computed nouns, outputs, formulas and Predicates is `semantic.dependency_cycle`; Impact and handoffs follow `definedBy` and `{ output }` like any other dependency.

Decision table rules of thumb:

- Choose the hit policy deliberately: `unique` (one rule per input), `first` (order matters; later rules shadowed by earlier ones are reported), `deny-overrides` (with `deny: { output, values }`). Under `unique` and `deny-overrides` a contradiction is a known contradiction (D392).
- Declare combinations that cannot happen in `infeasible` with a real `why`, instead of leaving them as gaps; an example row that lands in one is a known contradiction (D379).
  - Declare them even when another Rule is what makes them impossible: the checker does not compare Rules (D408), so an undeclared impossible row looks like any other row. For example, in a token permissions table, "Agent token × an approve permission selected" cannot happen, because an Agent token is never offered those permissions (22 §1.2); declare that combination `infeasible` with that reason rather than giving it an outcome or leaving it out (D451 (7)).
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
- `followUp` (optional): a second input set computed from the first. Map a scalar noun name to an expression; map a list noun to `{ "op": "map", "set": { <field key>: <expression> } }`, where `{ "field": … }` reads that item's original field, or to an `edit` or a list formula as in an effect (section 10a). Unlisted nouns and fields are copied (D361).
- `holds` (required): the Predicate that must hold. Inside it, a reference with `"run": "followUp"` reads the second input set; without it, the first.

```json
"properties": { "moreQuantityNeverLowersSubtotal": {
  "followUp": { "lineItems": { "op": "map", "set": {
    "quantity": { "op": "add", "args": [{ "field": "quantity" }, { "literal": { "type": "integer", "value": "1" } }] } } } },
  "holds": { "op": "gte", "args": [{ "formula": "subtotal", "run": "followUp" }, { "formula": "subtotal" }] } } }
```

**What the checker does** (11 §6, D345, D347, D360):

- It first tries to prove the claim (interval analysis, linear integer arithmetic, unrolling a list that has `maxItems`). If it cannot, it samples inputs from the noun types, biased toward range ends and thresholds, with a seed taken from the compiled definition, so results are deterministic: renaming keys, or writing the same content again with new IDs, does not change them. When few samples satisfy the premise, it starts again from inputs that do and changes them a little.
- A counterexample is shrunk to a small input and reported as `property.counterexample`, a known contradiction, with a suggested row. Fix the property, the formula or the requirement; never weaken the property just to silence it.
- No counterexample: the level shows on `get_semantic_node` under `properties[].checks` (`proved`, `bounded` with its `size`, or `sampled`, with why it was not proved, such as nonlinear or a list without `maxItems`; `sampled` with `size` and `unreached` means every input up to that size was checked, but none was found that satisfies the assumption (`premise`) or gets to a limit the claim compares with (`threshold`), so it does not count). This is not a diagnostic and not verification evidence by itself (D312, D360).

**Vacuous and empty properties**:

- `assume` proved never true: `property.vacuous`, unfinished. The property checks nothing.
- Every second input out of range, or evaluation always failing: `property.sampling_incomplete`. A follow-up sample outside a noun's range is discarded, not counted as a counterexample; if all are discarded the check did not complete. Keep follow-ups inside the range, for example by adding to `assume` a bound below the noun's `max`.
- Fewer than 10 different inputs that satisfy the premise were found, with no counterexample: the check did not finish (`property.sampling_incomplete`, `formula.sampling_incomplete`, `anchor.sampling_incomplete`, `anchor.invariant_proof_incomplete`, `effect.result_check_incomplete`; D526). It is not a pass. A merge still treats such a claim on the target branch as checked, so a counterexample the change set introduces there blocks the merge (D529). The message gives how many samples reached the claim and why there is no proof. Act on the second part: for a product of two values, state the bound the requirement gives instead of a product in `assume`; for a budget, split the claim or the premise; otherwise add example rows at that place and say in the Rule's `notes` that it is not finished. If only a few inputs can satisfy the premise and all of them were checked, the claim is `sampled` and its text says no other input reaches it (asked only when it reads no list or set).

**Pitfalls**:

- Do not restate the formula in `holds` (for example `total = discounted + shipping` when that is the definition). It always holds and constrains nothing; state a relation the requirement asserts.
- Nonlinear definitions (a variable times a variable) cannot be proved; expect `sampled`. Lists without `maxItems` cannot be proved either; expect `bounded`. Add `maxItems` only when the requirement bounds the list, never to raise the level.
- An `invariant` over a list without `maxItems` that compares items in pairs (no two bookings overlap) or counts them (at most 3 active bookings per user) ends at `bounded`, not `proved`, even when the spec is right: the proof goes up one item at a time and each size costs several times more (about 4 items for pairs, 9 for a count, in a booking spec with nine conditions). That is the expected result; keep the rule as it is. An invariant that reads along a `ref` (`follow`) into a list while the outcome adds items is not proved at all and stays `sampled`; when the item itself can carry the fact, compare its own field.
- A size that cannot reach what the claim compares with stays `sampled`, and the text says so: with at least 60 seats, no list of up to 50 items can overbook, so nothing was learned. Show the threshold with an example row instead.
- `run` is only allowed in `holds`, and only when the property has `followUp`.

**Invariant anchors**: an `invariant` anchor may link a Predicate with `predicate` (name or ID) and, only then and only on a Lifecycle, an `assume` written like a property's (D368; an anchor on an operation takes no `assume`, D491). Without `assume` the Predicate is not sampled and its evidence is at most examples-consistent; with `assume`, it is sampled only on inputs satisfying it. Write in `assume` what may be assumed about the data in that state, because random inputs do not represent "the data in this state" (D263, D368).

## 8. Before and after writing

- Look up names first with `find_semantic_names`; read the Rule with `get_semantic_node` and write its data back as read, changing only what you mean to change. To rewrite a statement, send the fragment array you read or a string with the markers (`{{ref:…}}`, `{{number:…}}`, `{{plain:…}}`); sending back the display string `statementText` drops the references and the number and plain-text marks (D413).
- Check a formula on requirement examples with `evaluate_expressions` (`comparisons: true` lists every comparison and both sides). With `scenario`, it computes every row of that Scenario's examples table the way validate does.
- Before changing a shared definition, run `get_impact` with `refs`; after writing, run `validate_change_set` with `wait: true` and fix every error. Known contradictions (for example `example.mismatch`, `property.counterexample`) block delivery, and one the target branch does not have yet blocks the merge until it is fixed or waived (D472); unfinished and check-incomplete findings block neither, yet each one is a gap someone must close or explain (D265, D276).

## 9. Also assigned to this skill

Mark each Rule of an interface Feature (a CLI, a file format, an SDK interface, an event) `uiNotNeeded` until a Feature can declare the apps that need UI (D407, D475; phase 2 UI module). This is authoring guidance, not a mechanical check (D336).

## 10. From a requirement sentence to nodes

**The nodes** (11 §2):

- A Story says who wants what and why. It `motivates` Features.
- A Feature is one capability or one usage contract (D336). It holds Rules.
- List a Feature's key Scenarios in `keyScenarios`, in the order a reader should see them: usually the happy path from start to a final state first, then the cases that matter most (D457, D460). Each becomes a tab of the Feature page's scenario switcher; the other Scenarios that demonstrate the Feature or its Rules go into its menu. Nothing is picked for you: with no `keyScenarios` the switcher shows only "All". Each Scenario appears once (a repeat is refused), and an entry that is missing, deleted, not a Scenario or does not demonstrate this Feature or its Rules only warns (`semantic.key_scenario_unusable`). `mainScenario` is refused on write (`semantic.main_scenario_replaced`); a Feature that still stores it reads as a one-item `keyScenarios`, so write that list back when you next update the Feature (temporary compatibility; see specdesk `docs/plan/spec-migration-record.md` §4.8).
- Group Features into chapters in product-flow order (11 §6, D460). The chapter list is one ordered list, written whole with `op: "chapters"` (`{ list: [{ id?, alias?, title }], expectedRevision }`; `expectedRevision` is `chapters.revision` from `get_semantic_outline`, left out while there is no list yet). A Feature's `chapter` and its order in the chapter work like a Rule's `parent` and `rank`: give `chapter` and `place` on create, change them with `move { id, chapter, place }` (`chapter: null` moves it to Ungrouped), and never write `rank`. Add a chapter and move Features into it in the same batch (a new chapter's `alias` works in `chapter`). Chapters are display only: no digest, no Impact, and a Feature whose chapter is not in the list only warns and shows under Ungrouped (removing a chapter that still has Features returns those warnings in the write's `validation`). Features written before D460 have no `rank` and come first in their group by ID; placing a Feature last (the default) or next to ranked Features writes only that Feature (temporary compatibility; see specdesk `docs/plan/spec-migration-record.md` §4.8). `get_changes` lists a Feature moved to another chapter (`movedFrom`, `null` from Ungrouped) or reordered, and the chapter list as one entry (`kind: "chapters"`, `chapterChanges`).
- A Rule is one requirement. Its `parent` is its Feature; `constrains` names the other Features or Rules it also constrains.
- A Scenario is one concrete example. It `demonstrates` Features or Rules.
- A noun is one domain term with a definition (section 13).
- An operation is one thing a caller asks the product to do (create a token, revoke it), with its parameters and its possible outcomes (section 10a).
- A Lifecycle is the model of one subject's states and events (section 14).

**Sentence patterns.** Rewrite each requirement into one of the EARS patterns before you write it. The pattern tells you whether the Rule needs an anchor and of which kind.

| EARS pattern | Shape | Write it as |
| --- | --- | --- |
| Ubiquitous | "The system shall …" | A Rule with no anchor. If it is a calculation or a classification, add a formula or decision table (section 6). |
| State-driven | "While <state>, the system shall …" | A Rule with an `invariant` anchor on that state. |
| Event-driven | "When <event>, the system shall …" | A Rule with a `data` anchor on that event (what the event carries, or what follows on data), or an `invariant` anchor on the event when it states what always holds right after it. |
| Unwanted behaviour | "If <failure or refusal>, then the system shall …" | A conditional event with a `condition` Rule that decides whether it happens, and a Rule anchored on the failure event or failure state that says what follows. |
| Optional feature | "Where <option> is present, the system shall …" | A Rule whose condition reads a noun (a decision table input or a Predicate), never a separate copy of the Feature. |
| Complex | "While <state>, when <event>, …" | One Rule per obligation, anchored on the public event. Leave "only while <state>" to the Lifecycle: which events are possible in which state is the model's job, not the Rule's (D232). |

A sentence that fits no pattern usually holds two requirements, or a design decision instead of a requirement. Split it or raise it on a review thread.

**Contracts.** Design by Contract maps onto the four anchor kinds. An anchor is `{ lifecycleId, event | state, member?, kind }` on the Rule (11 §7.3). `member` goes only with `state` (the member path of that state, needed when the root is a composition); an event anchor names a public event and takes no `member`. An `invariant` anchor may also carry `predicate` and `assume` (section 7).

| Contract part | Question | Anchor kind | Anchored on |
| --- | --- | --- | --- |
| Precondition on data | May this event happen now, given the data? | `condition` | A conditional event only |
| Precondition on the caller | Who may trigger this event? | `permission` | An event |
| Postcondition | What does the event carry, and what is true of the data afterwards? | `data` | An event |
| Invariant | What always holds in this state, or right after this event? | `invariant` | A state or an event |

- Order ("you cannot pay before you check out") is not a precondition Rule. The Lifecycle already says which events are possible in which state; a Rule that repeats it will drift from the model (D232).
- Every conditional event needs a `condition` Rule, or validate reports `lifecycle.condition_event_unanchored`. An event with no data-dependent guard is not conditional: do not mark it so to "be safe".
- An `invariant` anchor may link a Predicate (section 7). One Predicate per anchored place (D386).
- A Rule with no Lifecycle to anchor on is fine. Do not invent a Lifecycle to have somewhere to anchor (section 12).
- **Rules about creating the subject** (who may create it, what forbids creating it now, such as "a token cannot create a token" or "no new tokens while the project is archived") anchor on the operation that creates it (section 10a, D463). The older way, a Rule with no anchor whose `notes` say it governs creation, is superseded.
- **Side effects of an operation** (a counter goes up, an entry in the activity log) are `effect` Rules on the outcome that has them, usually the success (section 10a). The older way, a text Rule with a `data` anchor on the event, is superseded for anything an operation does (D463). A text Rule is still fine where an error is cheap (D306). What a screen shows around the event (a list of affected items before a confirmation) belongs to the UI spec, not to the semantic spec (D451 (4)).

## 10a. Operations

An operation (11 §2, D463, D489) is what a caller asks for: "create a token", "revoke a token", "merge a change set". It is its own node, not part of a Feature, and its `key` is a name in the Workspace namespace like a noun key.

```json
{ "op": "create", "kind": "operation", "alias": "tmp:createToken", "data": {
  "key": "createToken", "title": "Create a token",
  "params": ["callerIsToken"],
  "outcomes": [
    { "key": "created", "code": "CREATED", "title": "Token created", "kind": "success", "changes": ["tokenCount"] },
    { "key": "forbidden", "code": "FORBIDDEN", "title": "Not allowed", "kind": "failure" },
    { "key": "unavailable", "code": "UNAVAILABLE", "title": "Service unavailable", "kind": "failure", "source": "environment" } ] } }
```

- `params` are the nouns the caller gives. Each outcome's `changes` lists the nouns it changes; a noun it does not list keeps its value. Both are written by noun key (or `tmp:` alias, or ID) and read back as `{ id, key }`.
- An outcome's optional `returns` lists the nouns it gives the caller (a receipt, the details of an error), written like `changes`. A returned value belongs to this one call and is not stored: an effect sets it, or the noun's `definedBy` computes it. With `definedBy` it is an ordinary computed noun, with a value before and after the operation, so conditions and effects may read it (a remaining quota computed from the limit and the used amount). Without, it has no value before the operation. No other operation may list a returned noun in its `changes` (`operation.changes_returned_noun`, blocks the merge): to keep it, write another noun (`lastDownloadCode` beside the returned `downloadCode`). Another operation may take it as a param, unless it has `definedBy` (`operation.param_computed_returned_noun`): its definition decides its value, not the caller. A returned noun with neither an effect nor `definedBy` is unfinished (`operation.return_not_computed`). A returned list noun is computed by an effect that sets it to a list formula (`"set": { "removed": { "formula": "removedItems" } }`, see effects below); `map` and `edit` change what the list held before the operation, so they are refused on it (`effect.reads_returned_noun`). There is no way yet to compute a list inside a returned record or list item, or a returned list whose items hold a list or a set of text, integers or refs: list the noun, say in the statement of a Rule what it contains, and leave the finding. The same noun cannot also be in `params` or in any outcome's `changes` of the operation (refused). Put what a message tells the caller in fields, not in one long text.
- Outcomes are ordered: the first failure whose condition holds is the outcome. Each has a `key` unique in the operation (ignoring case), a `code` unique and case-sensitive (what an API returns), a one-line `title`, and `kind`. Only a failure may say `source: "environment"` (a timeout, a full disk): nothing in the spec decides it. Keep an outcome's `id` when you rewrite the operation; an outcome without `id` keeps the ID of the one with the same key.
- `events` (`[{ lifecycleId, event, whenUnavailable? }]`) and `creates` (a Lifecycle) say which Lifecycle event the outcome triggers and which subject it creates. The Lifecycle and event must exist, and `whenUnavailable` must be a failure outcome of this operation (D489). What they do (D463, D493):
  - An event an outcome lists is triggered by the operation, not by the environment. Anchor the Rules that decide it on the operation; a Rule anchored on that event blocks the merge (`anchor.event_triggered_by_operation`). The operation's condition and permission Rules count as the condition Rule of a condition event it triggers.
  - If any event of the outcome is unavailable in the state before the operation, the whole outcome is replaced by the earliest `whenUnavailable` (in `outcomes` order) of the unavailable events; none of the original events happen. Events on the same Lifecycle are taken in `events` order (D494): the first is judged in the state before the operation, each later one in the state the earlier ones reach, so `[arm, fire]` from `idle` works; events on different Lifecycles are each judged from the state before the operation. An event that is unavailable when it is reached from some reachable state needs `whenUnavailable` (else `operation.event_unavailable_unhandled`, unfinished).
  - `creates` makes a new subject that starts at the Lifecycle's initial state; events on it in the same outcome are judged from that state. The operation's condition and permission Rules must not read that Lifecycle's state (`anchor.operation_reads_created_state`), and a Scenario testing the operation gives no state column or `eventPath` of it (`example.created_lifecycle_state`). Initial noun values come from `effect`.
  - The Lifecycle check applies the guard derived from the operation's Rules to every event it triggers, and reports as information a noun those guards read that an outcome changes (`lifecycle.guard_value_changed_by_operation`).

Rules anchor on an operation with `{ operationId, kind, outcome?, predicate? }` (operation key, `tmp:` alias or ID; outcome by key):

| Anchor kind | What the Rule says | `outcome` | `predicate` |
| --- | --- | --- | --- |
| `condition` | What the data must satisfy for the operation to go ahead | The failure outcome when it does not | The Predicate that must hold (or text only) |
| `permission` | Who may do it | The failure outcome when the caller may not | The Predicate that must hold (or text only) |
| `effect` | What an outcome changes | That outcome (usually the success; a failure may change nouns too, such as a count of failed attempts) | None: write `effects` in the Rule's `expression` |
| `invariant` | What holds after an outcome | That outcome | The Predicate that must hold |

`outcome` is required, except on condition and permission anchors of a Rule whose decision table outputs the outcome (below). A condition or permission anchor on a success outcome, or an outcome of another operation, blocks the merge (`anchor.outcome_kind`, `anchor.outcome_missing`).

```json
{ "anchors": [{ "operationId": "createToken", "kind": "effect", "outcome": "created" }],
  "expression": { "effects": [{ "outcome": "created", "set": {
    "tokenCount": { "op": "add", "args": [{ "noun": "tokenCount" }, { "literal": { "type": "integer", "value": "1" } }] } } }] } }
```

- An effect sets only nouns the outcome's `changes` or `returns` lists (`effect.change_unlisted`), never a noun with `definedBy` (`effect.set_computed`), and its values read the nouns as they were before the operation and the `params`.
- An effect changes a list noun in one of three ways. `map` changes every item. `edit` removes, changes and adds items: `remove` and `change` take `as` and `where`, `add` lists whole records; write only the parts you need. `{ "formula": "…" }` replaces the whole list with a list formula, which is also how to return a list. Items are removed first, then changed, then added, and every part reads the list as it was before the operation:

```json
{ "outcome": "saved", "set": { "versions": { "edit": {
  "remove": { "as": "old", "where": { "op": "lt", "args": [{ "field": "number", "of": "old" }, { "noun": "oldestKept" }] } },
  "change": { "as": "v", "set": { "current": { "literal": { "type": "boolean", "value": false } } } },
  "add": [{ "record": { "number": { "noun": "newNumber" }, "current": { "literal": { "type": "boolean", "value": true } } } }]
} } } }
```

  - Another list may point to a removed item with a `ref`. Remove those items in the same outcome, or add a condition that refuses the operation. An example row that gives both lists reports it (`example.effect_out_of_range`); the checks on the model do not. A param belongs to this one call: its refs must point to items before the operation, and may point to removed ones after it (`remove` the `selected` items). A param that an outcome also lists in its `changes` is stored data and is checked after it too.
  - `remove`, `add` and replacing do not work yet on a list whose items hold a list, or a set of text, integers or refs.
  - Several effects of one outcome on the same list are put together: every removal and every addition applies, and changes are compared field by field. One effect removing an item another changes is `effect.conflict`. Two effects adding to an ordered list (`effect.add_order_unknown`), or one replacing a list another edits (`effect.replace_and_edit`), block the merge: write them as one effect.
- validate also checks that the values after the operation fit their nouns, for every input that selects the outcome, without an examples row (D519). A value out of range, a text too long, a field kept where its `onlyIf` does not hold, an identity that repeats or more items than `maxItems` is `effect.result_out_of_range`; a `ref` that points to no item is `effect.ref_target_missing`. That includes a list the operation does not name: when an outcome removes a user and a grants list has a `ref` to users, the grants are checked too. Both are known contradictions on the operation with a counterexample in `sampling.inputs`. Decide what the spec means, then write it: a condition that refuses those inputs (the list is full, the item already exists, the item is still in use, the counter is at its maximum), an effect in the same outcome that also removes or changes the refs, or a wider range on the noun. Do not widen a range or drop `maxItems` only to silence the finding. Refs of a param that no outcome of this operation lists in `changes` are not checked after it. Refs of a noun that only gives its type to other nouns or formulas are not checked either (D520): the nouns with that type are. If such a noun also holds data of its own, list it in the `changes` of the operation that writes it. `effect.result_check_incomplete` means that the check did not finish: it is not a clean result.
- validate checks the effects on the model, for every input that selects the outcome (D464 (2), D495): two effects of one outcome that can compute different values of a noun are `effect.conflict` on the operation, and an effect that makes an `invariant` anchored on the same outcome false (starting from values that satisfy it, unless it reads only params of this call or a noun the operation returns, see below) is `anchor.effect_breaks_invariant` on the invariant Rule. Both are known contradictions with a counterexample in `sampling.inputs`. An outcome with `source: "environment"` can happen for any input, except the combinations the operation's decision tables declare `infeasible` (D517). Several effects may change one list noun when they `map` different fields: only the fields both map are compared, and each field takes the effect that maps it. Every pair of effects on a noun is compared, directly (a value out of the noun's range still counts). The inputs that select an outcome come from the composition below: text-only anchors allow any value; an outcome that triggers events counts only in the states where its events are available in order, and a `whenUnavailable` outcome also covers the inputs of the outcomes it replaces, in the states where their events are unavailable; a decision table output read, and a noun whose `definedBy` is an output, take the value the table decides from the values before the operation. Lifecycle states read are limited to reachable ones. When the composition cannot decide some of the inputs (a replacement cycles through the outcome, the outcome meets an unavailable event without `whenUnavailable`, no table decides between several successes, or a condition or permission table that gives the outcome leaves them unanswered or contradicts itself: a gap does not count as passing, so give every input a row, or declare it `infeasible`), or a decision table output that is read has no single answer for them (a gap or contradicting rules, also through another table or a `definedBy` noun; `infeasible` combinations never happen), the inputs that certainly select the outcome and can be computed are still checked: a counterexample there is a known contradiction, and only without one is the check `effect.conflict_check_incomplete` or `anchor.invariant_proof_incomplete` (not proved, not vacuous). An invariant reading a noun the outcome changes without an effect, a Lifecycle the outcome changes, a noun two effects disagree on, or a decision table output (or a noun whose `definedBy` is one) whose table reads a noun or Lifecycle the outcome changes (the output is not recomputed after the effects) is not proved; it keeps its examples evidence. A proved invariant raises its evidence to proved (bounded when every input up to a stated number of items per list was checked, sampled when only sampling checked it), and still needs example rows.
- A condition or permission Rule must not read the state of a Lifecycle the operation triggers (`anchor.operation_reads_triggered_state`): that state changes only after the operation.
- A condition or permission Rule must not read a noun without `definedBy` that the operation returns (`anchor.operation_reads_returned_noun`), and neither may an effect (`effect.reads_returned_noun`), directly or through formulas, `definedBy` nouns and tables; the message names the nouns it is read through. Read what the noun is computed from instead. In a decision table shared by several operations, a column that only rows of the other operations look at (their `operation` cell names them) does not count.
- An `invariant` that reads nothing but params of the operation (directly, or through formulas, Predicates, `definedBy` nouns and tables) must hold for every call that selects the outcome: validate does not assume it first (D521). With `quantity` from 1 to 10, "twice the quantity is at most 5" is `anchor.effect_breaks_invariant` with `quantity` 3. Refuse those calls in a condition with a Predicate (a text-only condition refuses nothing here), narrow the type of the param, or correct the invariant. A param that any outcome of the operation lists in its `changes` is stored data.
- An `invariant` may read a noun its outcome returns. validate uses the value after the operation, which the effect sets or `definedBy` computes. It assumes nothing about the Predicate before the operation, with or without `definedBy` and also when a definition reads the returned noun, because a returned value belongs to that one call. It is not proved when the noun has no `definedBy` and that outcome does not return it. When the values that compute the Predicate (what it reads, and what the effects it depends on read) all belong to this one call (params that no outcome of the operation lists in `changes`, nouns it returns, and what is computed from those; a returned noun whose `definedBy` reads stored data counts as stored data), a counterexample is a known contradiction, whatever the conditions read, text-only conditions included (D525). When they also use stored data or a Lifecycle state, a counterexample found only without assuming the Predicate before the operation is `anchor.invariant_proof_incomplete`, with `sampling.settled` when the check with that assumption did finish: state what the stored data must satisfy in a condition or a type. If a later change turns it into a known contradiction, that change blocks the merge (D527). `sampling.inputs` may show a value of a returned noun without `definedBy` before the operation. It is an arbitrary value the check picked, not one that exists: ignore it.

A check that runs out of its limit tells the caller which setting to raise. `checkReport` is a record noun with the fields `setting` (text), `currentValue` (integer) and `share` (optional text):

```json
{ "op": "create", "kind": "operation", "data": { "key": "runCheck", "title": "Run a check", "params": ["checkKind"],
  "outcomes": [
    { "key": "notFinished", "code": "NOT_FINISHED", "title": "The limit was used up", "kind": "failure", "returns": ["checkReport"] },
    { "key": "finished", "code": "FINISHED", "title": "Finished", "kind": "success" } ] } }
```

```json
{ "anchors": [{ "operationId": "runCheck", "kind": "effect", "outcome": "notFinished" }],
  "expression": { "effects": [{ "outcome": "notFinished", "set": { "checkReport": { "record": {
    "setting": { "literal": { "type": "text", "value": "WORK_LIMIT" } },
    "currentValue": { "noun": "workLimit" },
    "share": { "op": "if", "condition": { "op": "eq", "args": [{ "noun": "checkKind" }, { "literal": { "type": "enum", "value": "REPLAY" } }] },
      "then": { "literal": { "type": "text", "value": "1/4" } }, "else": { "absent": true } } } } } }] } }
```

- An expression may read a Lifecycle state with `{ "state": { "lifecycleId": "tmp:door" }, "in": ["closed"] }` (add `member` when the root is a composition). An examples row takes it from a state column of that Lifecycle, or else from where the Scenario's `eventPath` ends.
- When the outcome depends on a combination of conditions, or one Rule decides several operations (a permission matrix), let a decision table decide it (D489 (2)): an input column `{ "operation": true }` (cells are operation keys, at most one such column) and an output `{ "key": "result", "type": { "outcome": true } }` (values are outcome keys, at most one such output). Its condition and permission anchors are then `{ operationId, kind }` with no `predicate` or `outcome` (writing them is refused). Operation cells must be operations the Rule anchors as condition or permission; with several such operations, each row's operation cell names exactly one, and its outcome key is resolved against that operation (so `forbidden` in a `createToken` row and in a `revokeToken` row are different outcomes). An outcome that is not an outcome of the row's operation blocks the merge (`decision_table.outcome_missing`). A success outcome in such a table means the Rule lets the operation go ahead. To try it, pass `operation` to `evaluate_expressions`.

```json
{ "anchors": [{ "operationId": "createToken", "kind": "permission" }, { "operationId": "revokeToken", "kind": "permission" }],
  "decisionTable": { "key": "tokenPermissions", "inputs": [{ "operation": true }, "projectArchived"],
    "outputs": [{ "key": "result", "type": { "outcome": true } }], "hitPolicy": "unique",
    "rules": [
      { "key": "archivedCreate", "when": { "operation": "createToken", "projectArchived": true }, "then": { "result": "forbidden" } },
      { "key": "openCreate", "when": { "operation": "createToken", "projectArchived": false }, "then": { "result": "created" } },
      { "key": "archivedRevoke", "when": { "operation": "revokeToken", "projectArchived": true }, "then": { "result": "forbidden" } },
      { "key": "openRevoke", "when": { "operation": "revokeToken", "projectArchived": false }, "then": { "result": "revoked" } } ] } }
```

- How the outcomes compose (D463): when any condition or permission Rule gives a failure, the operation returns the failure listed first in `outcomes`; when all pass, the one success; with several successes, a decision table that outputs them decides which. Order `outcomes` so that the failure the caller should see first comes first. validate checks the composition on the operation: a failure no Rule gives (`operation.outcome_not_given`; not for `source: "environment"` or one a `whenUnavailable` names), a failure every input of which already gives an earlier failure (`operation.outcome_shadowed`; again not for those two), several successes and no table that outputs them (`operation.success_undecided`) are unfinished; two Rules giving different failures for the same inputs is only information (`operation.failures_overlap`). Each Predicate and each text-only anchor counts as an independent condition: the check does not know that `tokenCount < 5` implies `tokenCount < 10` across two Predicates (18 §2.1). To say that one failure only applies where another does not, decide both in one table.
- Write a permission matrix of operations as Rules anchored on each operation, not as an enum noun standing for the operations in a decision table (D262, D365 are superseded by D463). The older forms still write and validate until the spec is rewritten (specdesk `docs/plan/spec-migration-record.md` §4.8); do not add new ones.

**Testing an operation with examples** (D464, D490). A Scenario tests an operation when one of its `when` steps names it with `{{ref:<operation key>}}`; that is the operation under test. Name at most one: two operations in `when` is `example.operation_multiple` and blocks the merge, and naming an operation in `given` or `then` is the wrong kind. The input columns are the values before the operation (its `params` are ordinary noun columns); the `eventPath` is the situation before it, and values stay unchanged along it. Two expected columns read the result; in `expects` write them as objects, and in `expect`, `values` and `{{value:…}}` by their names:

- `{ "outcome": true }`, named `outcome`: the outcome key the operation gives for the row (stored as the outcome ID).
- `{ "after": "<noun>" }`, named `after.<noun key>`: the noun's value after the operation, written like an input value (a list as items). It may name a noun that is also an input column.

```json
{ "when": ["the caller calls {{ref:createToken}}"],
  "examples": { "inputs": ["tokenCount", "callerIsToken"], "expects": [{ "outcome": true }, { "after": "tokenCount" }],
    "rows": [{ "title": "first token", "source": "requirement", "values": { "tokenCount": "0", "callerIsToken": false }, "expect": { "outcome": "created", "after.tokenCount": "1" } },
             { "title": "token creating a token", "source": "requirement", "values": { "tokenCount": "0", "callerIsToken": true }, "expect": { "outcome": "forbidden", "after.tokenCount": "0" } }] } }
```

validate composes the row's outcome from the Rules anchored on the operation and computes the after values from that outcome: a noun not in its `changes` keeps its value, a noun with an `effect` takes the effect's value, a noun with `definedBy` is recomputed from the after values. A noun in the outcome's `returns` takes the effect's value too; after an outcome that does not return it, a noun without `definedBy` has no value, so leave `after.<noun>` out of that row's `expect`. A returned noun cannot be an input column, and neither can a noun with `definedBy`. A different expected value is `example.mismatch`. An expected outcome that an outside system decides (`source: "environment"`), and a noun in `changes` or `returns` with no `effect` (a text-only side effect), are `example.model_unverifiable`: the expectation is written down but the model cannot check it, which is unfinished. An effect that sets a value outside the noun's range or a list that breaks referential integrity is `example.effect_out_of_range`, and two effects of the outcome computing different values for one noun is `example.effect_conflict` (both known contradictions; a list noun compares only the fields both effects map, and its after value takes each field from the effect that maps it). A condition anchor with text only leaves the outcome open (`example.model_unverifiable`). A noun the effects only set (without reading it) needs no input column, and a noun no outcome lists in `changes` keeps its value even when the outcome cannot be computed. Writing either column without an operation under test is refused. Triggered events (D493): the composed outcome is replaced by its `whenUnavailable` when one of its events is unavailable in the state before the operation, which is the row's state columns of that Lifecycle, else where the `eventPath` ends, else every reachable state (available in some and not others leaves the outcome `example.not_evaluable`: give a state column). After the operation the Lifecycle has moved on by the outcome's events; expressions reading its state after the operation read the new state, and an `invariant` anchored on that state counts the row with the after values. An `eventPath` step on an event an operation triggers must be one the row's values let a Rule of that operation select (`example.mismatch` otherwise). The outcome column has no other form: if a noun is named `outcome`, write that noun column by ID (`{ "id": ..., "source": { "noun": "<id>" } }`) and the cells and `{{value:…}}` of both columns by column ID. An `invariant` anchored on an outcome of the operation counts the rows that test the operation and whose computed outcome is that outcome, and its Predicate is evaluated on the after values; with no such row the anchor is unfinished (`anchor.invariant_examples_empty`). Such an anchor takes no `assume` (refused on write, D491): its evidence is the example rows. `get_coverage` lists each outcome of each operation under `operations`; an outcome without a row that expects it in a passing outcome column is a coverage gap (D492).

## 11. Questions every requirement must answer

Before you call a Rule written, answer each question. An answer is a Rule, a table row, a noun type, or an explicit "does not apply" in the Rule's notes. An unanswered question is an open question: raise it on a review thread instead of guessing (section 18).

1. **Trigger.** What starts it, and who may start it?
2. **Missing or invalid input.** What happens when a value is absent, out of range, of the wrong unit or currency, or stale?
3. **Refusal.** When the condition does not hold, what does the subject do: reject, wait, or take another path? What does the caller learn?
4. **Failure partway.** If a step fails after earlier steps took effect, what state is the subject left in, and can it be retried?
5. **Repetition.** What if the same event arrives twice, or late, or out of order?
6. **Limits.** Is there a maximum count, size or time? What happens at the limit and one past it (section 15)?
7. **Concurrency.** What if two actors act on the same subject at once?
8. **Ending.** Can the subject always reach an end, and can a user get there without waiting on someone else?
9. **Boundaries.** Which values sit exactly on each threshold, and which side are they on? Put them in examples rows (section 1).

Questions 4, 5 and 8 are what a Lifecycle checks mechanically; questions 2, 6 and 9 are what typed nouns, decision tables and examples check. Choose the representation that makes the answer checkable (section 12).

## 12. Choosing a representation

Start from the plainest form that the checks can still read.

| The requirement is about | Use | Not |
| --- | --- | --- |
| A fixed fact or duty | A Rule statement | A one-row decision table |
| A computed value | A formula on the Rule | Numbers repeated in several statements |
| A choice among outcomes from finite conditions | A decision table | Nested `if` formulas, or one Rule per combination |
| What must hold for all inputs | A property or an `invariant` anchor with a Predicate | Only examples |
| One concrete case | A Scenario, with an examples table when cases differ only by values | A Rule |
| A subject that has states, where the same event means different things in different states | A Lifecycle, with Rules anchored on it | A status noun plus prose about order |
| Who may do which operation in which state | `permission` Rules anchored on each operation (section 10a), reading the state with `{ state, in }` or a decision table with a Lifecycle state column | Self-loops on every state of the Lifecycle; an enum noun standing for the operations (superseded, D463) |

**When not to use a Lifecycle.** A Lifecycle is optional (11 §7.1). It governs order; Rules govern conditions (D232). Do not write one for:

- **A data condition.** "An order over 10,000 needs approval" is a `condition` Rule or a decision table. Splitting states into "small order" and "large order" copies data into the model.
- **A permission matrix.** "Viewers can read in every state, editors can edit unless archived" is a decision table whose inputs are the role and a state column. The table is the authority for who may; the Lifecycle stays the authority for order (D235, D262).
- **A subject with one state, or states with no events between them.** That is an empty state machine (`lifecycle.empty_state_machine`): write a Rule or a decision table (D260).
- **A security or integrity guarantee.** "Tokens are never logged" holds everywhere; it has no states.
- **Storage inconsistency and crash recovery.** What the service does when its files disagree or a process dies is a Rule about the failure, not a state a user moves through.
- **A workflow of the people using the product.** Model the subject the product keeps (an order, a change set), not the user's day.
- **A count whose bound is a setting, or any elapsed time.** Use named events (section 15).

Signs you chose a Lifecycle wrongly: every state allows every event; state names are values of a data field; you added events only so that Rules have something to anchor on; a state has one way in and one way out and nothing can be observed in it.

## 13. Where definitions go

- A domain term is a noun `{ key, title, definition }`, its own node, with a camelCase key unique in the Workspace (D321, D340, D341). Define a term once and refer to it with a reference in statements and steps; do not restate the definition in a Rule.
- Give a noun a `type` as soon as a formula, table or example reads it (section 4). A noun used only in prose may stay untyped.
- A formula or Predicate lives on the Rule that is its authority. Another Rule that needs it refers to it by name; it does not copy the expression (section 3).
- A non-functional requirement (performance, availability, accessibility, security posture) is a Rule like any other (D267). Give it a measurable statement with number fragments (section 3). Its evidence is usually "other, accepted by a human" (D264): say in the statement or notes how it is to be verified, and do not attach a decorative Predicate to make it look checked.
- Background, rationale and open questions are not requirements. Rationale goes in notes; discussion and sources go in a topic, linked with `derivedFrom` (section 18).

## 14. Writing a Lifecycle

The tool description of `write_semantic_nodes` has the exact shape; this is the method. You write the key view: machines, members, states, events, signals, observables and assertions keyed by their camelCase `key`, with the element's `id` inside. A write replaces the whole Lifecycle, so read it with `get_semantic_node`, change what you mean to change, and write it back with every `id` kept. Keeping `id` while changing the key is a rename and breaks no reference; dropping the `id` deletes the element and creates another (D323, D342, D352).

```json
{ "op": "create", "kind": "lifecycle", "alias": "tmp:door", "data": {
  "subject": { "title": "Door", "summary": "Opens, closes, can be knocked on" },
  "root": "door",
  "machines": { "door": { "kind": "fsm", "initial": "closed",
    "states": {
      "closed": { "narrative": "The door is closed", "on": { "open": "opened", "knock": "closed" } },
      "opened": { "narrative": "The door is open", "on": { "close": "closed" } } },
    "events": {
      "open": { "title": "Open the door", "initiator": "user", "condition": true },
      "close": { "title": "Close the door", "initiator": "user" },
      "knock": { "title": "Knock", "initiator": "user" } } } } } }
```

Written alone, this example is reported as `lifecycle.condition_event_unanchored` until a Rule has a `condition` anchor on `open` (step 6), or, when an operation triggers `open`, a Rule has a `condition` or `permission` anchor on that operation.

Steps:

1. **Name the subject.** One Lifecycle describes one kind of thing the product keeps. Two subjects that only exchange events are two Lifecycles or two members, not one flat machine with product states.
2. **List the states the subject can stay in.** Each gets a short `title` ("Awaiting payment"), shown on the state diagram, and a one-line `narrative` in the product's language ("The order is waiting for payment"), shown when a reader points at the state and used in derived Scenarios. Neither is in the digest (D437). A step the subject only passes through is `transient`. End states are `final`.
3. **List the public events** on the root: a `title`, an `initiator` (`user`, `service` or `environment`), `condition: true` when data decides whether it can happen, `interrupt: true` when it can cut in at any step. Wording and flags belong only on the root's public events.
4. **Use a composition when parts move independently** (payment and shipping of one order). Each member is a machine; a public event lists every member event it drives, and it is possible only when all of them are. `finalMembers` names the members that decide when the whole is finished.
5. **Write assertions for what must be true of the model**: a state that must be reachable, something that must never happen, an end that must always come. Each needs `necessary: true` (its failure is a known contradiction) or `false` (exploratory); there is no default.
6. **Anchor the Rules** (section 10) and give every conditional event its `condition` Rule. A decision table on that Rule may guard the event (11 §8); the guard's event must be an event the same Rule has a `condition` anchor on.
7. **Read what the model implies.** `get_derived_scenarios` lists the paths the model generates; read them as a user would. A path that reads wrong is a modelling error, not a wording problem. `replay_event_path` shows where a sequence of events ends, and a Scenario's `eventPath` pins a Scenario to such a sequence.

What the checks report, and what to do (D265, D276):

- `lifecycle.model_invalid` refuses the write: the model does not compile. Fix the path it names. `lifecycle.model_unverified` also refuses it: the model could not be compiled within the limits, so make it smaller.
- `lifecycle.define_warning` (for example a dead end, an unreachable state), `lifecycle.state_wording_missing`, `lifecycle.event_wording_missing`, `lifecycle.single_outcome_step`, `lifecycle.interrupt_only_step`: unfinished. Finish the model or the wording.
- `lifecycle.assertion_failed` on a necessary assertion: a known contradiction. Either the model or the assertion is wrong; decide which from the requirement, never by weakening the assertion until it passes.
- `lifecycle.user_cannot_finish` is information, not a defect: from some reachable state, events a user can trigger unconditionally do not reach an end. Many correct models end only through service or conditional events. Read the states it lists and decide whether a user really should be able to leave them alone (for example a missing cancel); if not, leave it (D296).
- `lifecycle.check_incomplete`, `lifecycle.guard_check_incomplete`: the check ran out of budget. The result is "not checked", not "passed". Make the model smaller (section 15) or ask whoever runs the service to raise the limit; do not report the Lifecycle as verified.
- `lifecycle.state_unreachable_under_guards`: with the decision-table guards taken into account, a state cannot be reached, even though the model alone reaches it. The check assumes that conditional events follow their decision-table guards and that the values the guards read stay the same along the whole path; the finding prints this assumption. If an event of this subject changes a value a guard reads, the finding may not hold: judge that before you act on it (D263, D405).

A contradiction that appears only on combinations the guards make unreachable still counts as a known contradiction, and a table gap only on unreachable combinations counts as no gap. Both are current readings of the checks, not confirmed decisions: if one of them decides your case, say so on a review thread.

## 15. Counts and time

**Default: a named event.** "After three failed attempts the account locks" is an event `attemptLimitReached` with an `environment` or `service` initiator, and a Rule that says when it happens. The model then does not count; it only knows the limit can be reached (D243).

**Time is always a named event** (`paymentTimedOut`, `reminderDue`). There are no clocks in the model. Put the duration in the Rule that defines the event, as a number fragment or a typed noun.

**A counter as a member**, when all of these hold (D416):

- the count changes what can happen next (at the bound, retry is no longer possible), and you want the model to check that;
- the bound is a fixed small number written in the requirement, not a noun or a setting;
- the bound is at most 10, and with several counters the product of (bound + 1) over all of them is about 1,000 or less. This is guidance for you; the service does not enforce it.

How to write it (D416, D417; 11 §7.5):

- Add one FSM member with states `c0` … `cN` and a single event (for example `inc`) from each state to the next.
- The public event that consumes an attempt lists two destinations: the working member's event and the counter's `inc`. A public event is possible only when every destination is, so at `cN` it stops being possible with no guard written. Other public events go only to the working member.
- Mark `cN` as `final`. This only avoids a dead-end finding (`lifecycle.define_warning`); other results are the same. Do not list the counter in `finalMembers`: the working member decides when the whole is finished.
- Give every count state a narrative ("Retried 2 times"), or each is reported as `lifecycle.state_wording_missing`. These lines appear in diagrams and derived Scenarios.
- Useful assertions: "at the bound, retry is impossible" (invariant), "the bound can be reached" (reachability), "it always ends" (response within a number of steps).

**A counter that resets** (after a success, a new round starts): add a reset event from every count state back to `c0`; `cN` then needs no `final`. "The whole always ends" is now false, correctly, because rounds can repeat. Assert the bound of one round instead ("each round ends within 2N+1 steps") and say in the Rule that the bound is per round (D417).

**Cost.** One counter is cheap. Several counters multiply when the composition has `finalMembers` (11 §7.5). Past the size guidance the check is likely to end as `lifecycle.check_incomplete`. The limits are deployment settings (D421), not something to work around in the model: if the count does not fit, go back to a named event.

**Not verified yet.** Counters that affect each other (shared events tie members together), counters together with decision-table guards, and counters written through every surface (this tool, the Workbench, the Gherkin export) have not been verified. If you combine a counter with guards, check the result with `validate_change_set` and report anything odd.

**Counting in data** ("at most 5 items per order", "every line has a positive quantity") is not a Lifecycle counter. Write it with a list noun and `forall`, `exists` or `count` as in section 3 (D467).

## 16. Temporary aliases

IDs are assigned by the tool. To create nodes that refer to each other in one batch, give each create an `alias` such as `tmp:checkout` and write that alias wherever the batch writes an ID: `parent`, relation targets, `place`, statement references (`{{ref:tmp:checkout}}`), `lifecycleId` on anchors, decision-table and examples state columns, `eventPath`, a Feature's `keyScenarios` and `chapter` (24 §1, D250). A new chapter in the `chapters` operation takes an `alias` the same way (D460).

- An alias is `tmp:` followed by 1 to 64 letters, digits, `.`, `_` or `-`, starting with a letter or digit.
- It lives for one batch. The response maps each alias to its ID; use the ID afterwards.
- An alias may be used before the operation that defines it when it is a target (a parent, a relation, a `lifecycleId`). Operating on the node itself (update, move, delete) needs the create first, and so does naming it in `place`.
- A duplicate or undefined alias refuses the whole batch (`semantic.alias_duplicate`, `semantic.alias_undefined`, `semantic.alias_used_before_create`).
- Prefer one batch per coherent unit: a Feature with its Rules, the Lifecycle they anchor on, and the Scenarios that demonstrate them. The batch is one transaction, so a half-written unit never exists.

## 17. Check Impact first

A change to a node affects whoever references it, and the author cannot declare "no downstream effect" (D147).

1. Before changing something others use (a noun, a formula, a Rule that others constrain or demonstrate, a Lifecycle), call `get_impact` with `refs` naming it. It answers who references it now, as if it had changed.
2. Decide the scope with that list in hand: change the referrers in the same change set, or leave them to be confirmed.
3. After writing, `get_changes` lists what the change set changed, and `get_impact` without `refs` lists who is affected. For a changed Lifecycle or decision table, `get_impact` also reports the behaviour difference (for a Lifecycle: same, different, incomplete, not comparable, or unavailable). That is extra information: it never shrinks the affected list (D243).
4. Affected nodes that the change set does not change need confirmation by the people who own them: `get_impact_confirmations` shows what is unlisted, pending, confirmed or stale, and `open_impact_thread` opens the confirmation thread for a category (27 §3.1).

Not affected: `derivedFrom`, notes-only changes and order-only changes (D254, D271). Everything else counts. Renaming a noun key or a Lifecycle element key breaks no reference (references are stored as IDs) and a Lifecycle's behaviour difference then reads "same", but the direct referrers are still affected, as they are when only an element's wording changes (21 §5).

## 18. Topics and review threads

**Topics** hold what is not yet a requirement: sources, sketches, discussion, alternatives (10; D63 to D65).

- Read the topics behind the area first: `list_topics`, `get_topic`.
- When a requirement comes from a topic, put the topic's ID in the node's `derivedFrom`. It records origin only: it never makes anything affected and changing only it is no change (D147, D271).
- Create or update a topic (`create_topic`, `update_topic`) for material you gathered that others should see. A topic is not authority: nothing in it binds an implementer until it is a Rule.
- An open question about a topic is a review thread anchored on the topic, not a line in the topic text (D65).
- A topic created in a change set is lost if that change set is abandoned. When a topic will feed several change sets, or you want to keep it whatever happens to the work, put it in a change set that holds only the topic and have that merged first; later change sets then point `derivedFrom` at it (D144).

**Review threads** are where questions, findings and decisions are recorded (27).

- When a requirement leaves one of the questions in section 11 open and you cannot answer it from the sources, write what you can, then `open_review_thread` anchored on the node with the question, the options and the one you would pick. Do not settle it silently in the statement.
- Find who to ask with `list_mention_targets`; see what waits on you with `list_inbox`.
- Answer with `reply_review_thread`. When your side is done, `mark_review_thread_ready`; closing a thread, accepting evidence and recording a waiver are human decisions. An open blocking thread blocks the merge (`review.open_blocking_thread`).
- Do not read a write response as a clean bill: contradictions found by proof or sampling (`formula.result_out_of_range`, `property.counterexample`, `anchor.assume_counterexample`, `effect.conflict`, `effect.result_out_of_range`, `effect.ref_target_missing`, `anchor.effect_breaks_invariant`) may be missing from its `validation` until the claims are done, and so may the findings about values that may be left out (`formula.value_absent`, `effect.value_absent` and the like). Problems the batch causes in other Rules are never listed there. Example rows, decision tables, Lifecycles, references and types are checked before the response. After the last batch of a unit, validate once; there is no need to wait after every write.
- Before you call a change set ready, run `validate_change_set` with `wait: true`. Proofs and samples are computed in the background (D499), and while `checks.complete` is false the report leaves out what they would find: "still checking" is not a pass, so call again until it is true. A claim that stays `unavailable` has no result; simplify it or report it. Then read every finding (section 14 and section 8), and check `list_review_threads` for threads still open on the nodes you changed.
