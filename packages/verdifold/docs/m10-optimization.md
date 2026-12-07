# M10 — Conservative optimization

`optimizeDefinition(definition: ValidatedDefinition): OptimizationReport`
operates on a call-free definition. Composition is explicitly unsupported:
call `flattenDefinition` first when appropriate. This avoids changing
invocation-local assertion or analysis identities without a separate contract.

The optimizer retains all declared root input/output domains, constraints,
bindings and assertions. It never normalizes or merges mathematically equal
but representationally distinct result expressions.

Supported rewrites:

- prune structurally unreachable nodes before and after rewriting;
- fold exact literal predicates, including Boolean junctions and membership;
- remove known-false cases and truncate after the first known-true case;
- remove trailing cases targeting the fallback (not earlier shadowing cases);
- collapse a branch with no remaining cases;
- merge structurally identical result nodes and branch subgraphs.

It processes the DAG in dependencies-first order and preserves sharing.
Rewrites preserve exact output representation by construction: original result
expressions are reused, and merge keys use their exact serialized form.
Retained constraints and assertions are not rewritten. All candidate graphs
must be separately validated and independently proved equivalent by M8.
Failure or incomplete proof never exposes a candidate handle.

A complete result contains `data`, `provenance` (the same pooled source
format as M9), and `stats.beforeNodes`, `stats.afterNodes`. Other statuses
match M9. The source map includes aliases and collapsing branches but not
discarded unreachable nodes. The optimizer does not preserve trace identity
nor promise execution-time improvements or a globally minimal graph. No
transformation modifies the original validated snapshot.

## Example

```ts
const result = optimizeDefinition(validated)
if (result.status === 'complete') {
	console.log(result.stats)
	evaluate(result.data, inputs)
}
```

A 100-case property test constructs Boolean DAGs and compares each of four
assignments against an independent oracle; it also checks nonincreasing node
counts. Regression tests cover ordered shadowing, exact numeric literals,
recorded source aliases, duplicate subgraphs, assertions and invalid handles.
