# Merifold: projected behavior alignment

Contract: [#112](https://github.com/DevilTea/deviltea-labs/issues/112), item 2, as narrowed on 2026-12-02 (see `research/specdesk-lifecycle-spike/README.md`). This is a general defect of the existing R3 diff contract: adding a member is the most common composition change, and before this change it always produced `unaligned snapshot-shape`. Folding, event hiding inside paths and refinement checks stay in the integration layer.

## Contract

`compareBehavior` and `analyzeTestPlanImpact` accept `alignment: 'exact' | 'project'` (default `exact`, unchanged behavior and cost). Both results now carry `alignment`. With `project`:

- **Alignment.** The root ID and kind must match, and the before snapshot shape must be contained in the after shape: every before key exists, with the same string-leaf or object kind, at any depth. Dropped or reshaped paths are `snapshot-shape`. This applies to both projections, so witness snapshots are always well formed. With `projection: 'observables'`, the before root needs at least one export. Unlike exact alignment, the export sets may differ: added exports are hidden and removed ones are differences.
- **Projection.** Each after observation is mapped into the before vocabulary:
  - the snapshot is restricted to the before shape;
  - enabled events and public signals are filtered to the before root's declared names, keeping order and multiplicity;
  - observables are the before exports that still exist after;
  - a dead end means no before-declared event is available.

  Removed events, signals and exports therefore appear as differences, while added ones are hidden. `interfaces` still lists the added ones.
- **Exploration.** Pair BFS over full before/after snapshots uses the before public events. There is no function from before to after snapshots, so both are tracked, and partition scoping is not used. Behavior reachable only through added events is outside the projection. That is the conservative-extension question, not weak bisimulation or refinement.
- **Impact.** The prior plan is replayed with full after snapshots and compared against projected actual observations. Plan expectations are unchanged. Removed declared events still report `event-removed`.
- **Bounds.** Projection work is charged to the shared ledger. Every limit returns `incomplete` with the usual partial counts.

## Verification

- 13 new tests in `model-diff-projection.unit.test.ts`. They cover:
  - exact remains the default;
  - an independent added member, including an existing event that also drives it and its new signal, compares `same`;
  - the exact shortest projected witness when an added member gates an existing event;
  - hidden after states behind one before snapshot: a counter member that blocks the third `open`, which a BFS keyed only by before snapshots would miss;
  - removed events, signals and exports reported as differences, with projected dead ends;
  - nested added members, dropped paths, leaf/composition reshaping and root-ID mismatch;
  - equality with exact results when the shapes are identical;
  - composition with `projection: 'observables'`: shape containment is enforced, added exports are hidden, removed exports are differences, and before exports must be non-empty;
  - unknown alignment rejected;
  - plan impact with exact projected `actual` and `event-removed`;
  - every smaller work cap returning `incomplete`, with exact replay at the full cap, plus snapshot and transition caps.
- fast-check property (seed 20261203, 150 runs): for any random FSM core and any independent extra member with fresh events, projection is `same` and impact leaves every case of an `includeDisabled` plan unchanged.
- SpecDesk acceptance on the C3 fixture (`fixtures/specdesk-lifecycle/member-*.json`):

  | Query | Baseline | `alignment: 'project'` |
  | --- | --- | --- |
  | `compareBehavior` | `unaligned snapshot-shape` | `same` |
  | Impact | 68 not analyzed | `complete`, 68 unchanged |

  The added claim member only blocks merge after its new events fire, so the old-alphabet behavior is unchanged.
- Merifold suite 348/348; workspace unit tests 470 passed (the macOS-only `scripts/release-ci` path test excluded locally); `model-diff.ts` coverage 98.87% statements, 96.03% branches; packed consumer contracts pass.
- Stryker on `model-diff.ts`: 84.62% on this branch against 84.56% on main. There are 79 more killed mutants and 14 new survivors, which are budget charges, the identity-view shortcut, and the conservative choice not to use partition scoping in projected mode.
- Independent review fuzzing (PR #115) compared this implementation with a brute-force pair-BFS oracle built only on the public graph API. The random corpus covered nested additions, gating, routes in both directions, final contracts, signal clashes, and removed or added names. Over 4,577 pairs, status, witness events, fields and impact counts all agreed. Exact-mode output, including statistics, was line-for-line identical to main.
