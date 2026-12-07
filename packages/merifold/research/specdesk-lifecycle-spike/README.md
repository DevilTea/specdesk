# SpecDesk Lifecycle spike evidence (2026-12-02)

Frozen evidence from the SpecDesk Lifecycle spike that motivated [#112](https://github.com/DevilTea/deviltea-labs/issues/112). It was produced in the DevilTea/specdesk session against `@deviltea/merifold@0.1.0` and copied here unchanged, except that `node_modules/`, `package-lock.json` and the nine generated `test-plan.global.json` files (about 4 MB) were omitted. The notes are in Traditional Chinese, as written. This folder is excluded from lint and is not part of any package.

## Layout

- `slice-a/`: change-set lifecycle (abstract, refined and final models, comparison with the final RFC, generated Gherkin). Start with `06-comparison.md` and `07-final.model.json`.
- `slice-b/`: project state. `slice-c/`: control group over RFC 20 storage and identity (trivial lifecycles). `cross/`: the project × change-set composition.
- `sync-cost/`: cost of four representative edits (`C1`–`C4`), with `results.json` recording the merifold 0.1.0 `compareBehavior` and `analyzeTestPlanImpact` outcomes.
- `lib/`: integration-layer prototype checks (`check`, `lint`, `escape`, `fold`, `anchors`, `gherkin`, `sync-cost`, …). `out/` holds their recorded output.

## Re-running

```bash
cd research/specdesk-lifecycle-spike
npm install --no-save --no-package-lock @deviltea/merifold@0.1.0
node lib/check.mjs slice-a/07-final.model.json
node lib/gherkin.mjs slice-a/08-lifecycle.resource.json slice-a/08-rules.json slice-a/09-generated
node lib/sync-cost.mjs
```

`gherkin.mjs` and `sync-cost.mjs` regenerate the removed `test-plan.global.json` files.

## Outcome: what merifold owns

The spike asked for every missing analysis to go into merifold. The owner instead approved a narrower boundary on 2026-12-02, following the #99 tool-responsibility isolation rule. An analysis belongs in merifold only if it meets one of these conditions:

- it needs merifold internals (shared budgets, factorization, plan provenance, the genuine definition registry);
- it depends on merifold-owned Config reference grammar;
- it fixes a general defect in an existing merifold contract.

Merifold 0.2.0 therefore adds:

- atomic lexical renaming (`renameConfig`);
- projected alignment so that behavior diff and test-plan impact still work when members are added;
- an event-effect test-plan coverage criterion.

SpecDesk keeps the following, built on the public graph API (see `lib/fold.mjs` and `lib/escape.mjs`):

- folding (projection plus state merge), refinement-consistency checks and event hiding;
- event-initiator classification and escape reachability;
- external anchor keys;
- guard authoring conventions;
- unbounded-cardinality subjects.

Reconsider moving folding and controllability into merifold if a second consumer appears, or if lifecycles grow too large to enumerate at the root.
