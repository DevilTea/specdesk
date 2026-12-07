# M6 — Integration and quality validation

Status: M6 local implementation and validation complete; no release
authorization. The package remains private at 0.0.0. All R0 APIs are
implemented and the configured full-source mutation gate has passed.

## Commands

From the repository root:

```sh
pnpm check
pnpm --filter @deviltea/verdifold build
pnpm --filter @deviltea/verdifold test:package
pnpm --filter @deviltea/verdifold benchmark
pnpm --filter @deviltea/verdifold test:mutation
```

Set `VERDIFOLD_NODE22` to an alternate Node 22 executable and
`VERDIFOLD_CHROMIUM` to a Chromium executable to additionally test both
runtimes against the same packed artifact. The package smoke command extracts
the actual local tarball into an isolated consumer, verifies exports,
runtime behavior, positive and negative TypeScript 6 contracts, publint,
browser bundling and tree-shaking. It does not publish or contact npm.
Chromium execution is explicitly skipped when an executable is not supplied.

Stryker uses a separate package configuration, all runtime source files,
per-test coverage, and the existing 90% break threshold. Reports are written
under `reports/mutation/` in the package directory. Do not lower the threshold
or exclude source files to mask surviving behavioral mutants.

## Evidence collected on 2026-12-06

- Original M5 workspace check: 651 tests in 47 files, zero type errors,
  94.52% workspace branch coverage, and all existing packed-consumer checks
  passed.
- Added mixed numeric/enum differential examples: 64 generated graphs with
  eight exhaustive raw input combinations per graph. Verification and
  invalid witnesses are compared against a finite independent oracle;
  valid instances also check evaluation, trace equivalence, paths and
  quantified assertions.
- Shared signed formula memoization avoids exponential re-expansion of
  repeated formula DAG nodes. It is branch-local; a failed alternative
  cannot contaminate its siblings. Every skipped duplicate is logically
  implied by the already selected signed goal. Opposite polarity is an
  immediate contradiction. Work budgets still apply to the copies.
- This resolves an actual regression fixture where a four-value numeric
  input domain with a two-value enum input and a narrow child call caused
  an existential assertion to exhaust the default solver budget. The same
  budget now gives a conclusive answer for all 64 generated examples.
- Independent Z3 recheck after this change: 1,500 queries, 162 SAT witnesses
  replayed, 1,338 UNSAT, zero disagreement and zero unknown.
- Final workspace check: 658 tests in 48 files, zero type errors, 94.59%
  workspace branch coverage, and all existing packed-consumer checks
  passed. Vitest excludes temporary Stryker sandboxes from discovery and
  coverage, without excluding production code.
- Package-local tests: 138 passed in 11 files; typecheck and scoped lint
  passed. The typed validated snapshot is now deeply readonly as well as
  runtime frozen. Invalid JavaScript path options are explicitly rejected.
- Exact tarball passed Node 24.20.0 and Node 22.22.1, TypeScript 6, publint and
  headless Chromium 153.0.8010.12. The Vite ES2022 full API consumer emitted
  48,988 bytes / 16,159 bytes gzip; schema-only import 2,630 / 1,242 bytes.
  Solver and analysis diagnostic sentinels are absent from schema-only output.
  These are bundled consumer sizes, not raw npm tarball sizes.

## Performance and resource checks

Measured on the development VM (Ryzen 5 3600, 10 virtual CPUs, Node 24.20.0),
one warmup then five timed samples (three for the largest decimal case).
Mutation testing was running concurrently; times describe the observed
workloads, not isolated production guarantees or a controlled speedup
comparison.

| Workload | Median ms | Result |
| --- | ---: | --- |
| Create 10-branch reconverging chain | 1.285 | valid |
| Create 100-branch reconverging chain | 8.781 | valid |
| Create 1,000-branch reconverging chain | 57.578 | valid |
| Evaluate 1,000-branch chain | 3.415 | successful |
| Trace 1,000-branch chain | 3.048 | complete, 3,005 events |
| Reachability of last node | 15.230 | reachable |
| Enumerate chain paths (limit 100) | 12.019 | incomplete, 99 returned (work limit) |
| Create 500 sibling definitions in a call chain | 36.380 | valid |
| Evaluate 500-call chain | 3.951 | successful |
| Create dense decimal interval, scale 10,000 | 212.030 | valid |
| Assert positivity in same interval | 267.253 | satisfied |
| Create dense interval, scale 500,000 | 3.096 | unverified |

All timings are workload-specific. Reconverging chains have exponentially
many structural paths but checking totality does not enumerate them.
Default solver and lowering limits are work budgets, not wall-clock
deadlines. Snapshot nesting beyond 256 returns unverified; path enumeration
returns partial results; trace truncation does not change evaluation.

## Mutation gate history

The first complete-source mutation run was started using the M5 source and
131 tests before the additional M6 regressions. It found 3,713 mutants.
It finished in 15m43s with a **76.86%** mutation score (78.45% covered):
2,806 killed, 37 timed out, 781 survived, 75 uncovered, 14 runtime errors.
The 90% gate failed. The largest groups of survivors/uncovered mutants
are structure (172), analysis (163), lowering (100), shape (97), and
evaluation (70). These are triage priorities, not necessarily distinct bugs.
The baseline JSON report is preserved in the development VM at
`/tmp/verdifold-m5-mutation-baseline.json`; the latest run writes its own
report under `reports/mutation/`. The 90% threshold remains unchanged. See the final result below.

No publish, push, release tag or merge has been performed.

### First targeted follow-up

Five additional tests cover exact graph vertices/edges and qualified paths,
diagnostic source paths and related declarations, malformed analysis query
and target shapes, fallback versus predicate/branch/assertion selectors,
and mixed unknown/query-error diagnostics. All 143 package tests and the
package typecheck pass. These tests address findings in the baseline's
structure and analysis groups; the impact on mutation score requires a
new run.

Four further shape-reader tests cover shared-object copying, JSON primitive
preservation, array accessors and nonenumerable properties, the exact depth
limit, oversized sparse arrays, and unambiguous schema-diagnostic paths.
All 147 package tests plus typecheck and scoped lint pass. The shape-reader
tests were added after the first focused mutation run started.

The first focused run (143 tests, exactly 1,114 mutants across structure and
analysis) completed in 2m37s. Structure improved from 72.91% to 82.83%;
analysis from 65.97% to 76.41%; combined 80.07%, still below 90%. The
report is preserved at `/tmp/verdifold-m6-structure-analysis.json`.
A workspace lint run identified the generated mutation JSON report as
a lint input; only that report directory is excluded.

Two additional fault-injection tests mock the internal solver dependency
to supply non-replayable and inadmissible witnesses. They confirm mandatory
verification returns unverified with VERIFICATION_MISMATCH rather than
minting a trusted definition. There is no new public solver API.
All 149 package tests, package typecheck and scoped lint pass.

### Second targeted follow-up

The shape/definition focused run (509 mutants, 149 tests) completed in
3m13s: definition 82.76% (baseline 66.09%), shape 79.70% (baseline
71.04%); combined 80.75%. The report is preserved at
`/tmp/verdifold-m6-shape-definition.json`. The corrected full workspace
check at commit 5a66d95 passed: 669 tests in 48 files and 94.89% branch
coverage.

Added direct runtime domain membership and record validation matrices,
exact trace event contracts, isolated assertion and counterfactual replay
tests, and direct symbolic lowering checks. Lowering tests distinguish
true, false and undefined input contracts; prove unique record field
values for fixed inputs; compare reachability against actual invocation
events; and partition assertion outcomes by concrete replay.
The focused runtime/evaluation/lowering run (982 mutants, 160 tests)
completed in 2m09s: runtime-values 96.03%, evaluation 87.46%, lowering
80.65%, combined 85.34%. Report:
`/tmp/verdifold-m6-runtime-lowering.json`.

Further tests cover structural domain compatibility in both directions
for all comparison operators, exact cycle witnesses (excluding acyclic
prefixes), qualified diagnostic paths, non-replayable analysis witnesses,
predicate demand paths, and exponential path enumeration work limits.
All 170 package tests, typecheck, and scoped lint pass. A new full
mutation run is necessary to measure the combined suite: the focused
runs are not interchangeable with a full-source gate.

### Third targeted follow-up

The full workspace check at adc359f passed: 690 tests in 50 files,
95.16% branch coverage, and existing packed-consumer checks.

A regression test reproduced a TypeError for sparse JavaScript invocation
paths. Dense own-index validation now rejects malformed paths and preserves
results for the remaining queries in the batch (dec4068). This does not
change the public path contract. Additional symbolic tests cover faults
in branch predicates, nested calls and projected record fields, and
literal narrowing. Direct theory tests cover canonical exact decimal
anchors, integer/noninteger constraints, mixed finite values, and budget
exhaustion. Two seeded differential properties each generate 500 cases:
a four-variable finite-domain oracle and a bounded three-variable numeric
order oracle over a complete representative grid for those constraints.
All 182 package tests, package typecheck and scoped lint pass.

The full-source mutation rerun begun at adc359f includes 170 tests and
3,748 mutants; it predates the sparse-path fix and these additional tests.
It cannot serve as the final quality gate.

The workspace and packed-consumer checks at 95bf458 both completed with
exit code 0: 702 tests in 51 files, 95.17% workspace branch coverage,
Node 24.20.0 and 22.22.1, TypeScript 6 positive and negative contracts,
and headless Chromium 153.0.8010.12. The bundled full API consumer is
49,138 bytes / 16,210 bytes gzip; the schema-only result remains
2,630 bytes / 1,242 bytes gzip.

### Fourth targeted follow-up

The complete mutation rerun against adc359f completed in 20m27s:
**86.07%** (87.01% covered), 3,748 mutants, 3,188 killed, 26 timed
out, 480 survived, 40 uncovered and 14 runtime errors. Compared to the
M5 baseline (76.86%), the increase is 9.21 percentage points; the 90%
break threshold is still unmet. Analysis (89 surviving, 10 uncovered),
lowering (90 surviving, 5 uncovered), shape (55 surviving, 8 uncovered)
and numeric theory (44 surviving, 1 uncovered) are major remaining
groups. The full report is /tmp/verdifold-m6-full-adc359f.json.

After this run, the following additional changes were made:
- Selected schema variants now take precedence for error paths. A result
  node missing its value previously reported the unrelated branch cases
  property. Validation success/failure still agrees with the Ajv oracle.
- Nested occurrence and selector tests cover every predicate operator,
  malformed qualified call paths, unknown counterfactual/quantified
  evidence, and incorrectly claimed assertion faults.
- Direct symbolic tests cover unrelated negated atoms, repeated input
  terms, and enum output narrowing failures.

All 191 package tests (14 files), scoped ESLint and typecheck passed.
The full mutation run against 8f38bf7 includes these changes and the
numeric/finite oracle and sparse path tests added after adc359f.

Workspace and packed-consumer verification against 8f38bf7 completed
with exit code 0: 711 tests in 51 files, 95.45% workspace branch
coverage, Node 24.20.0 and 22.22.1, TypeScript 6 positive/negative
contracts and headless Chromium 153.0.8010.12. Full browser consumer:
49,405 bytes / 16,297 bytes gzip; schema-only: 2,630 / 1,242.
The new complete mutation run contains 3,804 mutants and passed its
191-test initial run; its final score is recorded in the fifth follow-up.

### Fifth targeted follow-up

The full mutation rerun against 8f38bf7 completed in 19m29s:
**88.26%** (88.96% covered), 3,804 mutants, 3,320 killed, 25 timed
out, 415 survived, 30 uncovered and 14 runtime errors. The increase
over adc359f is 2.19 percentage points. The unchanged 90% threshold
still requires at least 66 additional detected mutants at the same
denominator. Report: /tmp/verdifold-m6-full-8f38bf7.json.

Commit 5096c97 adds 18 regression tests across six existing test files:
- Independent replay rejects malformed/raw-domain witnesses and keeps
  nonemptiness separate from totality. Unexpected solver faults propagate.
- Structural paths preserve declaration-site predicate identity across
  successive decisions; malformed and sparse paths are rejected.
- Assertion and counterfactual replay select the intended invocation
  even when the same declaration is called twice with different inputs.
- Root input rejection traces and snapshot resource failures retain
  precise diagnostic origin.
- Invalid solver sorts and resource limits are tested directly, together
  with record type and schema failure diagnostics.

Package typecheck, scoped ESLint and all 209 tests passed.
The full-source rerun against 5096c97 instrumented 3,804 mutants and
passed the 209-test initial run; the final result is recorded below.

The workspace and packed-consumer checks against 5096c97 both completed
with exit code 0: 729 tests in 51 files, no type errors, and 95.69%
workspace branch coverage. The exact tarball again passed Node 24.20.0
and 22.22.1, TypeScript 6 positive/negative contracts and headless
Chromium 153.0.8010.12. Browser bundle sizes remained unchanged
(49,405 / 16,297 gzip full, 2,630 / 1,242 gzip schema-only).

The 14 excluded runtime-error mutants in the 8f38bf7 report arise from
malformed schema initialization or Ajv rejecting invalid schemas during
test discovery. They are not ordinary surviving mutants; the reported
score is Stryker's configured score, excluding these runtime errors.
No changes to mutation configuration or score calculation were made.

## Final M6 validation

The full-source mutation run against 5096c97 completed with exit code 0
in 18m38s. The **90.16%** score (90.78% covered) passes the unchanged
90% break threshold. The 3,804 mutants comprise 3,392 killed, 25 timed
out, 347 survived, 26 uncovered and 14 runtime errors (the latter
excluded by Stryker's score calculation). No runtime source files or
mutators were excluded to attain this score. The archived report is
/tmp/verdifold-m6-full-5096c97.json.

| Full-source run | Mutation score |
| --- | ---: |
| M5 baseline | 76.86% |
| adc359f | 86.07% |
| 8f38bf7 | 88.26% |
| 5096c97 | 90.16% |

The final source, tests and mutation configuration are identical to
5096c97; subsequent commits modify documentation only. All 209 Verdifold
tests and 729 workspace tests passed, with no type errors, 95.69%
workspace branch coverage, and the Node/TypeScript/Chromium packed
consumer checks reported above. The README branching example was also
typechecked and executed against the built package.

Residual risk: 347 surviving mutants and 26 uncovered mutants are
not eliminated by this gate, and the score includes timeout detections.
In particular analysis (83.88%), lowering (84.88%), finite theory
(83.56%), numeric theory (88.59%) and shape (89.30%) have lower
individual scores than the aggregate. The gate is aggregate, not a
mathematical correctness proof or a per-file threshold. These are
priorities for future evidence-driven improvements, not a basis for
claiming zero defects.

M6 passed before the feature PR. See the [release procedure](../../../docs/migration/release-cutover.md)
for the checks required after merge and before the first npm publish.
