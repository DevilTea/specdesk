# M9 — Flattening feasibility

**Status:** Experiments, not a shipped transformation API. Based on M8
(`086f764`).

## Requirements

A transformed graph must be a separately validated immutable snapshot, not a
replacement for authoring data. It must have no decision calls or nested
definitions, keep the same declared root domains, preserve legal-input
acceptance and exact output representation, and pass M8 comparison.
Inconclusive comparison is not permission to publish a transformed handle.
Trace identity and performance are not preserved; static provenance should
identify contributing source locations and must not be presented as runtime
execution evidence. Node count, expansion work and candidate serialized size
must be bounded before materializing the candidate.

Nested assertions cannot simply be discarded. Root assertions may use
invocation-local bindings and may be undefined even on legal inputs. Preserve
call-free root assertions (and their required call-free bindings), or return an
explicit unsupported result until a stronger assertion preservation mechanism
exists. This restriction is not a statement that assertion equivalence follows
from output equivalence.

## Symbolic specialization

For a demanded expression, enumerate bounded alternatives of a call-free
expression plus a guard under which it is selected.

- Resolve call targets from the original lexical scope; substitute arguments
  into the callee, then recursively specialize reachable result expressions.
- Inline lazy bindings when demanded. Re-evaluation of pure expressions is
  semantically safe, but changes trace and cost.
- Use ordered branch guards: prior cases false, current case true; for fallback,
  all previous cases false. Preserve short-circuit operators for predicates.
- Specialize predicates into guarded comparisons; preserve exact literal
  representations and input references. No Number coercion in production.
- Original mandatory validation ensures demanded calls succeed. Dropping
  child checks is permitted only under this premise and independent validation
  of the candidate. It does not justify dropping assertion failures.
- Avoid whole-root path enumeration if possible. Preserve the root DAG and
  expand only affected result/expression continuations.

A temporary prototype with an integer input, Boolean short-circuit condition,
lazy child binding and record output produced an independently valid flattening.
The naive expansion was inconclusive under the default M8 comparison budget.
Simplifying literal predicates and redundant Boolean guards made all three
obligations conclusive and equivalent (4 generated nodes, 818 serialized bytes).
14 input observations included alternate tags and spellings such as integer 1,
number 1.00 and negative zero; all output representations matched exactly.
The experimental constant folder used JS Number for tiny literals only; it
must be replaced with existing exact numeric primitives before implementation.

## Finite alternative

For Boolean/enum roots, concretely enumerate every raw assignment under explicit
work/size limits, group exact output records, and generate equality guards.
Only accepted assignments may return outputs. If root constraints are also to
be transformed, preserve the acceptance set exactly. The finite universe
permits exact representation preservation because all root values are canonical
Boolean/enum literals, unlike numeric input spellings.

A temporary prototype on the two pinned SpecDesk match-vector fixture graphs:

| Fixture | Distinct output records | Flat nodes | Original JSON bytes | Flat JSON bytes | Validation ms | Comparison ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| git-failure | 13 | 14 | 11,110 | 11,987 | 143 | 132 |
| project-state-ops | 158 | 159 | 70,958 | 480,388 | 388 | 501 |

Both comparisons were equivalent and complete; exact output comparison across
all 226 raw inputs found no mismatch. Timings were single runs on agent-01,
not performance claims. These fixture graphs had no root rejection constraints
(they returned an infeasibility field), and no assertions; those cases still
need dedicated tests.

## Consequences

- Finite compilation has a practical path for SpecDesk's actual graph sizes,
  but can expand JSON substantially (6.77x on project-state-ops).
- Symbolic inlining can preserve numeric input representations but may exceed
  proof or expansion budgets even for small graphs. Predicate simplification
  and preserving shared DAG structure materially matter.
- Flattening is not optimization. Neither backend should silently fall back to
  an incomplete graph or a sampled proof.
- Implement bounded specialization and independently tested finite fallback,
  explicit unsupported/limit/proof failure outcomes, provenance and assertion
  treatment before introducing a stable public transformation contract.

## Internal finite implementation follow-up

The isolated M9 development branch now contains an internal finite candidate
compiler, not a public export. It groups exact output representations,
reconstructs a restricted root acceptance set when necessary, retains
call-free root assertions and their transitive bindings, and refuses
composition-dependent assertions. It maps each generated node to a pool of
observed original node/result source targets, including invocation paths.
This is contributing-source evidence, not a reconstructed trace. Rejected
assignments do not contribute to node provenance. Limits cover assignment
count, evaluator work, trace length, node count and combined candidate and
provenance serialized size (UTF-16 code units).

Both SpecDesk match-vector fixtures pass the compiler's default budgets and
the comparison gate after deduplicating shared provenance source paths.
All 226 outputs match the original graphs. Additional tests exercise exact
numeric tags and spelling over finite roots, root rejection, preserved
assertions, provenance, unsupported assertions, zero-input graphs, and
resource limits. The symbolic compiler, unified API, full workspace and new
mutation gate remain pending.
