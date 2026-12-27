# Lists

Use this when a Rule compares, counts, chooses or joins the items of a list. If it judges each item on its own, write it over one generic item with scalar nouns instead: that can be proved. The `json batch` blocks of this file, together, are one `operations` list that a test writes and validates.

## 1. Every, some, how many

| Requirement | Write |
| --- | --- |
| Every item … | `forall` with `holds` (true for an empty list) |
| At least one item … | `exists` with `holds` |
| How many … | `count` with `where` |
| The total of … | `sum` with `of` |
| The items are in order | `position` on a list with `"ordered": true` |
| No duplicates | the list's `identity`; otherwise: for every `a`, the `count` of items `b` equal to `a` is 1 |
| The values of all items together | `unionOver` |

- Give each item a name from the domain with `as`, and say whose field you read with `of`. With only one item in reach both may be left out. Names in reach of each other must differ in more than letter case.
- Do not write "every" or "some" as a count compared with 0.
- One item with no answer (an optional field used directly) leaves the whole result without one. Leave such items out with `where`.
- Read along a reference with `follow`: `{ "field": "view", "of": "w", "follow": ["app"] }`. A row must then give every list it reaches.
- A Predicate used by name cannot read the item. A noun with `definedBy` can be used inside, because its value does not depend on the item.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "files", "title": "Files", "definition": "Files changed by the request.",
    "type": { "type": "list", "identity": "path", "fields": [{ "key": "path", "type": { "type": "text" } }, { "key": "lines", "type": { "type": "integer", "min": "0" } }] } } },
  { "op": "create", "kind": "noun", "data": { "key": "owners", "title": "Code owners", "definition": "Who owns which file.",
    "type": { "type": "list", "fields": [{ "key": "file", "type": { "type": "ref", "list": "files" } }, { "key": "user", "type": { "type": "text" } }] } } },
  { "op": "create", "kind": "noun", "data": { "key": "approvals", "title": "Approvals", "definition": "Who approved the request.",
    "type": { "type": "list", "identity": "user", "fields": [{ "key": "user", "type": { "type": "text" } }] } } },
  { "op": "create", "kind": "noun", "data": { "key": "steps", "title": "Steps", "definition": "Steps of a guide, in reading order.",
    "type": { "type": "list", "ordered": true, "fields": [{ "key": "number", "type": { "type": "integer", "min": "1" } }] } } },
  { "op": "create", "kind": "feature", "alias": "tmp:f", "data": { "title": "Lists", "summary": "Rules that compare, count, choose and join items." } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "Every changed file that has code owners is approved by one of them.",
    "expression": { "predicates": { "everyOwnedFileIsApproved": { "predicate":
      { "op": "forall", "list": "files", "as": "file", "holds": { "op": "any", "args": [
        { "op": "not", "args": [{ "op": "exists", "list": "owners", "as": "o", "holds":
          { "op": "eq", "args": [{ "field": "file", "of": "o" }, { "field": "path", "of": "file" }] } }] },
        { "op": "exists", "list": "owners", "as": "o", "holds": { "op": "all", "args": [
          { "op": "eq", "args": [{ "field": "file", "of": "o" }, { "field": "path", "of": "file" }] },
          { "op": "exists", "list": "approvals", "as": "a", "holds": { "op": "eq", "args": [{ "field": "user", "of": "a" }, { "field": "user", "of": "o" }] } } ] } } ] } } } } } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "A request is large when more than {{number:3}} files change over {{number:100}} lines each.",
    "expression": { "formulas": { "largeFiles": { "type": { "type": "integer", "min": "0" }, "expression": { "op": "count", "list": "files", "where": { "op": "gt", "args": [{ "field": "lines" }, { "literal": { "type": "integer", "value": "100" } }] } } } },
      "predicates": { "requestIsLarge": { "predicate": { "op": "gt", "args": [{ "formula": "largeFiles" }, { "literal": { "type": "integer", "value": "3" } }] } } } } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "The steps are numbered in order, starting from {{number:1}}.",
    "expression": { "predicates": { "stepsAreNumbered": { "predicate": { "op": "forall", "list": "steps", "as": "s", "holds": { "op": "eq", "args": [{ "field": "number", "of": "s" }, { "position": "s" }] } } } } } } }
]
```

The usual mistake is the wrong pairing: "some owner approved something" instead of "each file is approved by one of its own owners". Give a row where one file is approved and another is not.

## 2. The first item

`collect` with `first: true` filters with `where`, sorts with `orderBy`, and gives `of` for the first item.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "hosts", "title": "Hosts", "definition": "People who can take a booking.",
    "type": { "type": "list", "identity": "name", "fields": [
      { "key": "name", "type": { "type": "text" } }, { "key": "available", "type": { "type": "boolean" } },
      { "key": "priority", "type": { "type": "integer", "min": "1", "max": "3" } }, { "key": "lastBookedAt", "type": { "type": "instant", "optional": true } } ] } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "The available host with the highest priority takes the booking; among equals, the one not booked for longest, then the first by name.",
    "expression": { "formulas": { "chosenHost": { "type": { "type": "text", "optional": true }, "expression": {
      "op": "collect", "list": "hosts", "as": "h", "first": true,
      "where": { "op": "eq", "args": [{ "field": "available", "of": "h" }, { "literal": { "type": "boolean", "value": true } }] },
      "orderBy": [
        { "by": { "field": "priority", "of": "h" }, "direction": "desc" },
        { "by": { "op": "coalesce", "args": [{ "field": "lastBookedAt", "of": "h" }, { "literal": { "type": "instant", "value": "1970-01-01T00:00:00Z" } }] } },
        { "by": { "field": "name", "of": "h" } } ],
      "of": { "field": "name", "of": "h" } } } } } } }
]
```

- **No item matches**: there is no value. Make the type `optional`, or use `coalesce`.
- **Every `by` needs a value**: `coalesce` says where an item without one goes. Here a host never booked comes first.
- **Finding one item by its ID** and reading a field of it is the same `collect`, with the identity compared in `where`. On a list without `ordered` it needs `orderBy` too: use the identity field. Only one item can match, so this decides nothing about the product.
- **Ties**: when several items come first with different results, there is no answer: `*.order_tied`. The requirement has to say what decides; ask. Adding the identity to `orderBy`, or `ordered` to the list, is a decision about the product, not a repair.
- State what the order is for as a property: "no available host has a higher priority than the chosen one". It catches entries of `orderBy` in the wrong order.
- Take several fields with `"of": { "record": { … } }`.

## 3. The newest N, and joining lists

A formula whose type is a list has one `collect` without `first` as its whole expression, or a `concat` of several.

```json batch
[
  { "op": "create", "kind": "noun", "data": { "key": "versions", "title": "Versions", "definition": "Saved versions of a document.",
    "type": { "type": "list", "identity": "number", "fields": [
      { "key": "number", "type": { "type": "integer", "min": "1" } }, { "key": "kind", "type": { "type": "enum", "values": ["AUTO", "NAMED"] } }, { "key": "savedAt", "type": { "type": "instant" } } ] } } },
  { "op": "create", "kind": "noun", "data": { "key": "keptAutoVersions", "title": "Kept automatic versions", "definition": "How many automatic versions are kept; a setting.", "type": { "type": "integer", "min": "1", "max": "50" } } },
  { "op": "create", "kind": "rule", "data": { "parent": "tmp:f", "statement": "Of the automatic versions only the newest {{ref:keptAutoVersions}} are kept; every named version is kept.",
    "expression": { "formulas": { "keptVersions": { "type": { "noun": "versions" }, "expression": { "op": "concat", "args": [
      { "op": "collect", "list": "versions", "as": "v", "where": { "op": "eq", "args": [{ "field": "kind", "of": "v" }, { "literal": { "type": "enum", "value": "NAMED" } }] } },
      { "op": "collect", "list": "versions", "as": "v", "where": { "op": "eq", "args": [{ "field": "kind", "of": "v" }, { "literal": { "type": "enum", "value": "AUTO" } }] },
        "orderBy": [{ "by": { "field": "savedAt", "of": "v" }, "direction": "desc" }, { "by": { "field": "number", "of": "v" }, "direction": "desc" }],
        "limit": { "noun": "keptAutoVersions" } } ] } } },
      "properties": { "namedVersionsAreKept": { "holds": { "op": "forall", "list": "versions", "as": "v", "holds": { "op": "any", "args": [
        { "op": "eq", "args": [{ "field": "kind", "of": "v" }, { "literal": { "type": "enum", "value": "AUTO" } }] },
        { "op": "exists", "list": { "formula": "keptVersions" }, "as": "k", "holds": { "op": "eq", "args": [{ "field": "number", "of": "k" }, { "field": "number", "of": "v" }] } } ] } } } } } } }
]
```

- `limit` needs `orderBy`, unless the list is `ordered`. A tie at the cut is `*.order_tied` as well: two versions saved in the same second are the usual case.
- Do not write "the newest N" as "fewer than N items are newer": equal values break it (`formula.rank_tied`, `effect.rank_tied`).
- `concat` removes no duplicates. When the type has an `identity`, exclude from one part what the other gives.
- Leave out `of` to keep whole items; then the type is `{ "noun": "<that list>" }`. A list formula is never `optional`: it may be empty.
- Read the result with `"list": { "formula": "keptVersions" }`. A list noun cannot be `definedBy` a list formula, but an effect can set one to it.

## 4. Comparing lists

`eq` compares two lists of the same list noun. With `ordered` they are compared place by place; without it, by their items and how often each occurs. A row that differs only in the order of a list without `ordered` still matches, with the information `example.list_order`.

## 5. How far a list is checked

- With a small `maxItems`, a claim can be **proved**. Write it only when the business really limits the list, never to raise the level.
- Without one, or with a large one, the check goes up from 0 items per list as far as its budget goes: often 3 to 20 items, fewer when several lists are nested or read along references. The result is **bounded**, and holds only up to that size. It is not a proof. For a claim that compares items in pairs ("no two bookings overlap"), on a list without a limit, this is the expected result even when the spec is right: accept it, keep the Rule as it is and report the size. Inside a larger claim, such as an invariant after an operation, it can also stay **sampled**: add rows, report it as sampled, and stop.
- **A count compared with a limit** ("at most 5 tokens") can stay **sampled**, also when the limit is small and the spec is right. Add a row on each side of the limit, report it as sampled, and stop there: rewriting does not raise the level.
- When that size cannot reach what the claim compares with (a limit of 60 seats, but lists of at most 17 items), the result is only **sampled**: nothing was learned about the limit, and a missing condition goes unnoticed. When the limit is a setting, make it a noun, as `keptAutoVersions` above; small values are then tried too. When it is fixed, add rows at the limit.
