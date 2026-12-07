# Merifold: explicit lexical renames

Contract: [#112](https://github.com/DevilTea/deviltea-labs/issues/112), item 1, as narrowed on 2026-12-02 (see `research/specdesk-lifecycle-spike/README.md`). Merifold owns this because the reference sites are merifold's Config grammar. A copy in a consumer would silently miss new reference kinds when the grammar grows. Behavior comparison needs no new option: rename the old Config, then compare.

## Contract

`renameConfig(input, renames, options?)` is a pure transform. It does not create a Definition, verify behavior, or change any Config, schema, scheduler, runtime or diff semantics.

1. Compile the input with the shared `validation` limits (`maxWork`, `maxDataNodes`, `maxDepth`). Compiler diagnostics are returned unchanged.
2. Snapshot the renames with the compiler's data snapshot. Only own, enumerable, plain JSON is accepted; it is charged per node and bounded by `maxDataNodes`. Accessors and inherited fields are rejected before any field is read. Each declaration's name set is materialized and charged once. A rename is rejected (`INVALID_RENAME`) when:
   - it is malformed;
   - `path` names no declared model (the root is `[]`; nested models are `["defs", key, …]`);
   - its kind does not exist for that model kind (`state` needs an FSM, `member` needs a composition);
   - `from` is unknown or renamed twice;
   - two names of the same declaration and kind become equal. Every colliding entry is reported once.
3. Apply all renames simultaneously from the original names, so swaps are valid.
4. Rewrite in one linear pass, charged as the compiled data-node count. The pass covers the renamed declaration and every composition whose direct members resolve lexically to it. Compiled member resolution is reused, so shadowed declarations with the same key are unaffected. Each namespace is separate: renaming a child's event never renames the parent's public event of the same name.
5. Recompile the result as the frozen snapshot. Recompilation can fail only by exhausting the shared budget.

| Renamed name | Rewritten references |
| --- | --- |
| FSM state | state keys, `initial`, `on` targets, emits `source`/`target`, predicates `is` (own, or via `member` in parents) |
| event | FSM `on` keys, emits `event`, composition `events` keys, transition assertion `event`, predicate `event`; parent `events`/`routes` destinations |
| signal | `emits` keys, transition predicate `signal`; parent `routes.from` and `emits` selectors |
| observable | `observables` keys, predicate `name` (own assertions, or via `member` in parents) |
| member | `members` keys, `events`/`routes`/`emits` member fields, `finalMembers`, predicate `member` (including `unchanged`, `final`, `deadEnd`) |

Unknown metadata fields (for example `title`, `transient`) and assertion keys are copied verbatim. `changes` lists each rewritten key or value at its path in the returned Config, in traversal order. JavaScript orders integer-like keys first, so key position is preserved only among other keys.

## Verification

- 14 new tests in `model-rename.unit.test.ts`. They cover:
  - exact full output and `changes` for FSM and nested-composition renames of every kind, including `implies`/`not` predicates and the member-field forms;
  - namespace separation, lexical shadowing, simultaneous swaps, and `__proto__` as an own key;
  - no-op renames and every rejection path with exact code, path and message;
  - accessor, inherited and oversized rename data;
  - three-way collisions;
  - compiler errors taking precedence;
  - input immutability and frozen output;
  - every work cap below the measured minimum returning `incomplete` with no partial result, and per-entry charging.
- Independent completeness oracle. It enumerates every declared name of every kind in each declaration from raw Config, renames all of them to unique names, and checks that the result defines validly and that the inverse rename restores the original exactly. It runs on the four SpecDesk fixtures and on a nested Config with outer-scope member resolution, a shadowing local declaration, nested public names referenced by the parent, routes, final signals, and own `observable`/`final`/`deadEnd` predicates.
- fast-check property (seed 20261202, 300 runs) over random FSMs with special keys, comparing against an independently generated edge list. It covers arbitrary injective state renames (fresh names and permutations) and checks that every edge and `initial` map correctly and that the inverse rename restores the content.
- SpecDesk acceptance on the C2 fixture (`fixtures/specdesk-lifecycle/rename-*.json`). The baseline `compareBehavior` returns `different`, and test-plan impact has 22 of 160 cases changed. After `renameConfig` with one state rename, the result is `same`, and impact has 160 unchanged, 0 changed and 0 not analyzed.
- Merifold suite: 349/349. Stryker on `model-rename.ts`: 97.86% (320 killed, 7 survived). The survivors are all equivalent, for example:
  - a redundant array guard;
  - the up-front data-node charge, which the minimum-work search absorbs;
  - the `{ final: true }` selector branch, where both paths return it unchanged;
  - the rethrow of non-budget errors, which do not occur.
