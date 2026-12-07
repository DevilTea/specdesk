# M4 — Synchronous solver

The internal solver accepts a typed scalar formula and returns a concrete SAT
witness, UNSAT, or UNKNOWN (work budget). It is deliberately independent of
the graph evaluator. It is not a public API.

The Boolean search expands signed formula goals lazily. Numeric disequality
splits into two strict order alternatives. Numeric conjunctions collapse
strongly connected components of the order graph; a strict edge within a
component contradicts equality. After condensation, a topological lower-bound
pass is sufficient for the order-only theory. Integer components round incoming
bounds up (strictness at an integer requires the next integer); number components
propagate exact decimal bounds with symbolic positive infinitesimals. A finite
decimal epsilon small enough to preserve all distinct bounds materializes the
witness. Finite-domain conjunctions use equality classes, membership
intersection and disequality coloring with bounded search.

No floating-point approximation or external solver is used in production.
Budget exhaustion cannot imply UNSAT.

## Independent validation

Unit tests include 2,000 comparisons against independent exhaustive finite
models. An optional development oracle also compares randomly generated mixed
theory formulas against Z3, including exact witness substitution. From the
repository root:

```sh
python3 -m venv /tmp/verdifold-z3-oracle
/tmp/verdifold-z3-oracle/bin/pip install z3-solver
pnpm exec tsx packages/verdifold/tests/oracles/generate.ts \
  | /tmp/verdifold-z3-oracle/bin/python packages/verdifold/tests/oracles/z3_oracle.py
```

The initial 1,500-query seed yielded 162 SAT and 1,338 UNSAT from Z3, with
zero unknown results or disagreements and all 162 witnesses replayed.
This is empirical cross-validation, not a formal proof of the solver.

Graph lowering and validated public execution are documented in [mandatory verification](m4-verification.md). M6 adds branch-local signed formula memoization; see [validation](m6-validation.md).
