# The shape of data

Use this for nouns and their types: fields, required or not, formats, limits, units, times. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

## 1. Choose the type

| The value is | Type |
| --- | --- |
| Yes or no; one of fixed values | `boolean`; `enum` with `values` |
| A number | `integer`, `decimal` with `scale`; an optional `unit` |
| Money | `money` with `currency` and `scale` |
| How long; a point in time | `duration`; `instant` |
| One line of text | `text`, with `maxLength` and `pattern` when the requirement gives them |
| Several values without order or repeats | `set` |
| One thing with several fields | `record` |
| Many things | `list` with `fields` |
| The same shape as another noun | On a field or a formula: `{ "noun": "<name>" }`. Not on a noun: the write is refused (`semantic.noun_type_invalid`). Use the other noun itself, write the type out, or `loosen` it (section 8) |

- Declare `min`, `max`, `maxLength` and `maxItems` when the requirement gives a limit. They are what proofs work from. Do not invent one to raise a level, and do not remove one to silence a finding.
- Values are strings: `"20000"`, `"PT30M"`. A value in a row, a table cell or example data has no unit or currency; it is in the unit of its noun.
- Decision table columns take only `boolean`, `integer`, `decimal`, `money` and `enum`. For anything else, name a formula or Predicate and use that as the column.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "parcelWeight", "title": "Parcel weight", "definition": "Weight of the packed parcel.",
    "type": { "type": "decimal", "scale": 3, "min": "0", "max": "30", "unit": "kg" } } },
  { "op": "create", "kind": "noun", "data": { "key": "now", "title": "Current time", "definition": "The time of the request, in UTC.", "type": { "type": "instant" } } },
  { "op": "create", "kind": "noun", "data": { "key": "couponExpiresAt", "title": "Coupon expiry", "definition": "When the coupon stops being valid. Left out when it never expires.",
    "type": { "type": "instant", "optional": true } } },
  { "op": "create", "kind": "noun", "data": { "key": "newKey", "title": "Requested key", "definition": "The key a user asks for. It may be malformed.",
    "type": { "type": "text", "maxLength": 64 } } },
  { "op": "create", "kind": "noun", "data": { "key": "permission", "title": "Permission", "definition": "One thing a token may do.",
    "type": { "type": "enum", "values": ["READ", "WRITE", "APPROVE"] } } },
  { "op": "create", "kind": "noun", "data": { "key": "requestedPermissions", "title": "Requested permissions", "definition": "What the token asks for.",
    "type": { "type": "set", "of": "permission" } } },
  { "op": "create", "kind": "noun", "data": { "key": "heldPermissions", "title": "Held permissions", "definition": "What the owner may do.",
    "type": { "type": "set", "of": "permission" } } }
]
```

## 2. Units and money

- Write `"kg"`, `"1/kg"`, `"kg*m/s^2"` or `{ "kg": -1 }`. One `/` at most, and everything after it is the denominator: `"J/kg*K"` is J/(kg·K).
- Names are your own (`kg`, `箱`), case-sensitive, and each is independent: there is no conversion from `g` to `kg`. Convert with a literal (calculations.md).
- Currency goes in `currency`, never in `unit`. A fee per kilogram is `{ "type": "money", "currency": "TWD", "scale": 0, "unit": "1/kg" }`.

## 3. Time

- `duration`: days, hours, minutes, seconds (`P1DT2H`, `PT0.5S` with `scale` 1, `-P1D`). No months or years.
- `instant`: UTC, whole seconds (`2026-03-01T00:00:00Z`). There are no calendar dates or time zones yet.
- **A time plus a duration can pass the last time allowed**, which is the `max` of the noun, or else the end of the year 9999 (`effect.result_out_of_range`). When the start is a param, such as the current time, declare a `max` on it. When the start is stored ("30 days after the old due date"), a `max` on that field does not help: the result has to fit it too. Refuse the call when the stored time is later than the last time minus the duration, or cap the result with `min`. The requirement says which; ask when it does not.
- `instant - instant` is a duration. `instant + duration` needs a duration of whole seconds: `round` it first when it has a `scale`.
- "Now" is a noun like any other, so that a row can say what time it is.

## 4. Text

- A `pattern` on a type says what every value looks like, so a bad value cannot appear in a row. When the requirement says what happens to a bad value, leave the pattern off the noun and test it with `matches` in a Predicate.
- `matches` compares the whole text; leave out `^` and `$`. Lookahead, back references, `\b` and `\p{…}` are refused: write two Predicates instead.
- "Ignoring case" is `foldCase` on both sides: `ascii` for keys and codes, `unicode` for names people type. Ask when the requirement does not say which.
- A claim that relates two different patterns is at most sampled. Comparing patterns with sample texts has a fixed limit of steps, which grow with the length of the text and of the pattern written out (`{1,200}` counts 200 times). At the limit the check has not finished (`*.sampling_incomplete`), whatever the machine. Use `maxLength` for the length and keep the repeats short.

## 5. Values that may be left out

- `"optional": true` goes on a scalar or record noun, a field, or a formula type. A list is empty instead. Do not invent a stand-in such as `0` or an empty text.
- No value is not `false`, `0` or empty. Using it directly has no answer, and validate reports `*.value_absent` with an input that shows it. Decide from the requirement what no value means: ask `isPresent` first, or give a default with `coalesce`.
- `all`, `any` and `if` stop at the first answer, in the order written, so ask before you use: `any(not isPresent(x), now < x)`.
- `{ "absent": true }` is no value in an expression and in a table cell. In a row it is `null` for a whole column; inside a list item, a record or example data, leave the field out.

## 6. Sets

- `of` is an enum noun, or the type of each value: `text`, `integer`, or `{ "type": "ref", "list": "<list noun>" }` when each value names an item of a list.
- Compare with `contains`, `subset` and `isEmpty`, never `eq`. Combine with `union`, `intersect`, `difference`. `count` gives the size. Two sets of enum values need at least one possible value in common, except a `union` of two literals written directly; to combine values you know, write one literal.
- A literal is `{ "literal": { "type": "set", "values": ["READ"] } }`; one of text or integers also names it: `"of": "text"`.
- Identities of different lists do not go together: neither two sets of them, nor `contains` with an identity of the other list. A list noun made with `loosen` counts as the list it comes from, so "every skill sent is one we have" can be written. To compare them as plain text, read one set through a formula of type `{ "type": "set", "of": { "type": "text" } }`, or declare one of the fields that way.
- `unionOver` joins the sets of the items of a list. For "in the set of every item", write `forall` with `contains`.
- Use a list when a value has more than one part, repeats, or has an order.

## 7. Records, lists and references

- Fields that belong to one value are one `record`, not one noun per field. Read a field with `{ "noun": "job", "follow": ["site", "city"] }`. When a record on the way may be left out, ask `isPresent` on it first.
- Two nouns that each write out the same fields have different types and do not compare. Share the shape by giving both fields the type `{ "noun": "<name>" }`.
- When one field has no answer, the whole record has none. Fix the field that the finding names (`response.body.code`).
- `eq` compares every field. Compare one field when the requirement is about one field.
- A list may name an `identity` field, whose values are unique in it. That field is `text`, `integer` or `enum`, never a `ref` (`noun.identity_type`): when each item belongs to one item of another list, give it its own identity, or a text field, and add the `ref` as a second field. A `ref` field holds the identity of an item of another list.
- One-to-many: when the child is read on its own or others point at it, make it its own list with a `ref` to its parent. When it exists only inside one value (the lines of an order), put a list in the record.
- A list inside a record is read with `"list": { "noun": "order", "follow": ["lines"] }`, and inside the items of another list with `"list": { "field": "lines", "of": "<item name>" }`. The record must be an input, not computed by its `definedBy`. An effect cannot change the items of a list inside a record: keep that list as a noun of its own.
- `"ordered": true` only when the order of the items means something.
- Records and lists nest at most 16 deep, counting the outermost one.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "skills", "title": "Skills", "definition": "Skills the product knows.",
    "type": { "type": "list", "identity": "id", "fields": [{ "key": "id", "type": { "type": "text", "maxLength": 20 } }] } } },
  { "op": "create", "kind": "noun", "data": { "key": "job", "title": "Job", "definition": "A job with the skills it needs and where it is done.",
    "type": { "type": "record", "fields": [
      { "key": "needs", "type": { "type": "set", "of": { "type": "ref", "list": "skills" }, "maxItems": 5 } },
      { "key": "site", "type": { "type": "record", "optional": true, "fields": [{ "key": "city", "type": { "type": "text" } }] } } ] } } }
]
```

## 8. Fields that exist only in some cases

- "A percentage discount has a rate, a fixed one has an amount" is `onlyIf`, not two optional fields. The field is required when the enum field has one of the values and may not be given otherwise. The condition names one enum field of the same record or item; anything more is a Predicate.
- Ask the condition before you read the field: `if kind eq PERCENT then percent …`. A formula or effect that changes the kind changes the fields with it.
- Data that comes in and may be refused is `{ "noun": "<strict noun>", "loosen": ["<field path>"] }`: the listed fields may be left out or break their limits. The Rule that refuses bad data reads the loose noun. This is for modelling input, not for getting rid of a finding on the strict noun.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "discount", "title": "Discount", "definition": "A percentage discount has a rate, a fixed discount has an amount.",
    "type": { "type": "record", "fields": [
      { "key": "kind", "type": { "type": "enum", "values": ["PERCENT", "FIXED"] } },
      { "key": "percent", "type": { "type": "integer", "min": "1", "max": "100", "onlyIf": { "kind": ["PERCENT"] } } },
      { "key": "amount", "type": { "type": "money", "currency": "TWD", "scale": 0, "min": "1", "onlyIf": { "kind": ["FIXED"] } } } ] } } },
  { "op": "create", "kind": "noun", "data": { "key": "submittedDiscount", "title": "Submitted discount", "definition": "A discount as it arrives, before it is accepted.",
    "type": { "noun": "discount", "loosen": ["percent"] } } }
]
```

## 9. A Rule about the shape itself

Anchor it on the fields with `kind: "shape"`, one anchor per noun with every field it is about; nested keys are joined with dots (`"infeasible.why"`). The type does the checking: required means not `optional`. The anchor is evidence that the fields are declared (`structure`), and `examples` once rows or example data give every one of them.

```json batch
[
  { "op": "create", "kind": "feature", "alias": "tmp:f", "data": { "title": "Discounts and tokens", "summary": "Shapes of data and conditions on them." } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f",
    "statement": "Every {{ref:discount}} says its kind; a percentage discount has a rate and a fixed discount has an amount.",
    "anchors": [{ "nounId": "discount", "kind": "shape", "fields": ["kind", "percent", "amount"] }] } }
]
```

## 10. Conditions on these types

```json batch
[
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "A coupon without an expiry is always valid; otherwise it is valid before it expires.",
    "expression": { "predicates": { "couponIsValid": { "predicate": { "op": "any", "args": [
      { "op": "not", "args": [{ "op": "isPresent", "args": [{ "noun": "couponExpiresAt" }] }] },
      { "op": "lt", "args": [{ "noun": "now" }, { "noun": "couponExpiresAt" }] } ] } } } } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "A key starts with a lowercase letter and has only letters and digits. The key ROOT is reserved in any letter case.",
    "expression": { "predicates": { "keyIsAllowed": { "predicate": { "op": "all", "args": [
      { "op": "matches", "args": [{ "noun": "newKey" }], "pattern": "[a-z][A-Za-z0-9]*" },
      { "op": "neq", "args": [{ "op": "foldCase", "arg": { "noun": "newKey" }, "letters": "ascii" }, { "literal": { "type": "text", "value": "root" } }] } ] } } } } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "A token asks only for permissions its owner holds, and never for APPROVE.",
    "expression": { "predicates": { "permissionsAreAllowed": { "predicate": { "op": "all", "args": [
      { "op": "subset", "args": [{ "noun": "requestedPermissions" }, { "noun": "heldPermissions" }] },
      { "op": "not", "args": [{ "op": "contains", "args": [{ "noun": "requestedPermissions" }, { "literal": { "type": "enum", "value": "APPROVE" } }] }] } ] } } } } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "A job is remote when it names no site or its site has the city Remote.",
    "expression": { "predicates": { "jobIsRemote": { "predicate": { "op": "any", "args": [
      { "op": "not", "args": [{ "op": "isPresent", "args": [{ "noun": "job", "follow": ["site"] }] }] },
      { "op": "eq", "args": [{ "noun": "job", "follow": ["site", "city"] }, { "literal": { "type": "text", "value": "Remote" } }] } ] } } } } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "A submitted percentage discount without a rate is refused.",
    "expression": { "predicates": { "submittedDiscountIsComplete": { "predicate": { "op": "any", "args": [
      { "op": "neq", "args": [{ "noun": "submittedDiscount", "follow": ["kind"] }, { "literal": { "type": "enum", "value": "PERCENT" } }] },
      { "op": "isPresent", "args": [{ "noun": "submittedDiscount", "follow": ["percent"] }] } ] } } } } } }
]
```

These Predicates have no evidence yet: each needs a Scenario with rows (examples.md), on both sides of every condition, with one row where each optional value is left out and one for each kind.
