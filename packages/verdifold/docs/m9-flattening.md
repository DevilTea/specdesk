# M9 — Verified flattening

`flattenDefinition(definition: ValidatedDefinition): FlattenReport` produces a
separately validated, immutable snapshot containing no decision calls or nested
definitions. It does not modify the source graph or wire schema.

## Result

- `complete`: `data` is the new validated handle, `method` is `finite` or
  `symbolic`, and `provenance` contains a deduplicated source table and a
  generated-node-to-source-index map.
- `unsupported`: assertions require composition; no candidate is exposed.
- `incomplete`: resource limits, failed-to-complete validation or an
  inconclusive comparison; no candidate is exposed.
- `proof-failed`: candidate validation or behavioral equivalence failed,
  or exact finite replay disagreed; no candidate is exposed.
- `invalid`: the argument is not a trusted validated handle.

The finite compiler enumerates an exhaustible boolean/enum root product.
It groups exact output representations into result nodes, reconstructs the
acceptance set, and independently replays every assignment after candidate
validation and semantic comparison. Numeric literal tags and spellings are
preserved; equal mathematical values are not interchangeable output records.
Its provenance is the union of original node occurrences observed on accepted
assignments. The symbolic compiler specializes expressions and ordered guards
without numeric coercion, resolves original lexical call targets, preserves
the root DAG, and creates local branches for multi-alternative results. Its
provenance is a conservative static set of contributing source occurrences
(including invocation paths), not a proof of execution. Both methods map
generated nodes, not rewritten input constraints or assertions.

Both methods keep the same declared domains and call-free root assertions and
their transitive call-free bindings. Nested assertions or root assertions
depending on calls are explicitly unsupported. Assertions are not covered by
semantic comparison; preservation follows from retaining these expressions and
their bindings unchanged with the same exact output and acceptance. No
transformation claims to preserve original trace identity or cost.

Finite compilation is preferred when the root product is exhaustible under the
10,000-assignment limit. Resource exhaustion can fall back to symbolic
specialization, but a known proof failure is never masked. Symbolic work is
bounded (2 million charged units); finite evaluation uses the shared 20 million
work budget. Both enforce node and candidate/provenance size limits (10,000
nodes, 2 million UTF-16 code units); finite provenance additionally caps the
per-assignment trace. Structural snapshot and solver limits still apply.
Size and work limits are conservative, not time or memory guarantees.

## Example

```ts
const created = createDefinition(source)
if (created.valid) {
	const report = flattenDefinition(created.data)
	if (report.status === 'complete') {
		evaluate(report.data, inputs)
		// Source node occurrences for any generated node:
		const origins = report.provenance.nodes[report.data.definition.entry]
			?.map(index => report.provenance.sources[index])
	}
}
```

Flattening can increase graph size substantially; it is not optimization.
See [exploration](m9-flattening-exploration.md) for the SpecDesk fixture
experiments and the distinction between finite and symbolic specialization.
