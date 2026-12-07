# M8 — Behavioral comparison

Compare two trusted, immutable snapshots using `compareDefinitions(before, after)`.
The API is synchronous and does not modify either snapshot or the wire format.

## Contract

Both definitions must have identical declared input names/domains and output
shape/domains. Enum member ordering and record field ordering are irrelevant.
Different declared domains (including integer vs number) are incompatible, not
silently projected onto an intersection. Constraints may differ.

The report contains three independently decided obligations, in this order:

| Kind | A witnessing input is... |
| --- | --- |
| `input-removed` | Accepted by before, rejected by after |
| `input-added` | Rejected by before, accepted by after |
| `output-changed` | Accepted by both, producing unequal semantic outputs |

Each result is `present` (with concrete inputs and both evaluation results),
`absent` (proved no such input), or `unknown` (with diagnostic).

| Status | Meaning |
| --- | --- |
| `equivalent` | All three obligations absent |
| `different` | At least one obligation present |
| `unknown` | No known difference, at least one undecided obligation |
| `incompatible` | Input/output domain declaration mismatch |
| `invalid` | An argument is not a trusted validated definition |

`complete` means all three questions were decided. A different report can be
incomplete; invalid and incompatible reports have no obligations and are
incomplete. Numeric equality is exact mathematical equality, not spelling,
tag, or JSON identity. Assertions, trace, terminal/source identities and
performance are outside the equivalence contract.

```ts
const first = createDefinition(beforeDraft)
const second = createDefinition(afterDraft)
if (first.valid && second.valid) {
	const report = compareDefinitions(first.data, second.data)
	for (const check of report.results) {
		if (check.verdict === 'present') {
			// Display concrete inputs and both evaluations.
			console.log(check.kind, check.witness)
		}
	}
	// Only report.status === 'equivalent' proves all three absent.
}
```

## Reasoning and limits

The symbolic backend shares root variables by input name, independently renames
auxiliary variables, conjoins both lowerings, and solves each obligation. Every
satisfiable result is independently replayed with the concrete evaluator.
Unsatisfiability is a proof in the existing R0 symbolic model.

On resource exhaustion only, the finite backend exhaustively enumerates the
shared Boolean/enum root product (up to 10,000 assignments, 20 million shared
evaluation work units). It does not sample numeric domains. It retains known
witnesses on exhaustion but cannot prove absence without completing enumeration.
A replay mismatch is not masked by fallback. No public solver configuration or
external solver dependency is introduced.

## Verification

- Independent 100-case property-based comparison of symbolic, finite and public
  results against a finite decision oracle.
- Numeric thresholds, representation equality, record fields, reordered root
  declarations and enums, lexical composition, contradictory acceptance
  contracts, forged handles, incompatible domains, incomplete and mismatched
  solver results.
- Pinned SpecDesk fixture graphs: reversed input declaration order is equivalent;
  edited first match field agrees with an independent finite oracle.
- Packed consumer exercises the public comparator with separately validated
  copies rather than only the same-handle shortcut.

Transformation callers must additionally preserve required assertion and
representation behavior; a semantic comparison alone does not establish those
properties.
