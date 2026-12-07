# Verdifold

Composable, verifiable decision graphs.

**R0.5 development preview.** The R0 wire schema is accepted. Structural inspection does not grant a validated runtime handle. Synchronous semantic verification is required before public evaluation and trace. Graph projection, path enumeration, reachability, shadowing and assertions are available, along with behavioral comparison and verified transformations.

See [R0 baseline](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/r0-spec.md), [R0 wire format](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/wire-format.md), [M2 structural inspection](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/m2-inspection.md), [M3 evaluation](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/m3-evaluation.md), [M4 verification](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/m4-verification.md), and [M5 analysis](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/m5-analysis.md).

## Quick start

```ts
import type { Definition } from '@deviltea/verdifold'
import { analyze, createDefinition, evaluate } from '@deviltea/verdifold'

const definition = {
	inputs: { eligible: { type: 'boolean' } },
	output: { type: 'boolean' },
	entry: 'result',
	nodes: {
		result: { kind: 'result', value: { input: 'eligible' } },
	},
	assertions: {
		identity: {
			kind: 'forall',
			assert: { op: 'eq', args: [{ result: true }, { input: 'eligible' }] },
		},
	},
} satisfies Definition

const checked = createDefinition(definition)
if (checked.valid) {
	evaluate(checked.data, { eligible: { type: 'boolean', value: true } })
	analyze(checked.data, {
		kind: 'assertion',
		targets: [{ path: ['assertions', 'identity'], invocationPath: [] }],
	})
}
```

Creation can return `invalid` or `unverified`; neither grants an execution
handle. All public APIs are synchronous. Numeric literals use exact decimal
strings, not JavaScript floating-point values. For draft inspection use
`inspectDefinition`. See [M6 validation](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/m6-validation.md) for verification
evidence, resource limits, and quality-gate results.

## Branching and analysis

A decision is a directed acyclic graph. Cases are evaluated in order; the
first true condition wins. The fallback is taken only if all cases are
false. Returning a negative business decision is not an execution failure.

```ts
import type { Definition } from '@deviltea/verdifold'
import { analyze, createDefinition, getGraph, getPaths, trace } from '@deviltea/verdifold'

const discount = {
	inputs: { total: { type: 'number' } },
	constraints: [
		{ op: 'gte', args: [{ input: 'total' }, { type: 'integer', value: '0' }] },
	],
	output: { type: 'number' },
	entry: 'choose',
	nodes: {
		choose: {
			kind: 'branch',
			cases: [
				{ condition: { op: 'gte', args: [{ input: 'total' }, { type: 'integer', value: '1000' }] }, then: 'preferred' },
			],
			fallback: 'regular',
		},
		preferred: { kind: 'result', value: { type: 'number', value: '0.1' } },
		regular: { kind: 'result', value: { type: 'integer', value: '0' } },
	},
	assertions: {
		nonNegative: {
			kind: 'forall',
			assert: { op: 'gte', args: [{ result: true }, { type: 'integer', value: '0' }] },
		},
	},
} satisfies Definition

const checked = createDefinition(discount)
if (checked.valid) {
	const { data } = checked
	const execution = trace(data, { total: { type: 'number', value: '1000' } })
	// execution.result: successful, output { type: 'number', value: '0.1' }
	// execution.events: invocation, input check, branch and result events

	const graph = getGraph(data, 'control-flow')
	const paths = getPaths(data, { maxPaths: 10 })
	// Two structural paths; each has an effective condition and terminal.

	const reachability = analyze(data, {
		kind: 'reachability',
		targets: [
			{ path: ['nodes', 'preferred'], invocationPath: [] },
			{ path: ['nodes', 'regular'], invocationPath: [] },
		],
	})
	// Both nodes are reachable, with independently replayed witnesses.

	const assertions = analyze(data, {
		kind: 'assertion',
		targets: [{ path: ['assertions', 'nonNegative'], invocationPath: [] }],
	})
	// The universal assertion is satisfied, not vacuous.
}
```

Structural paths and proven reachability answer different questions: a
declared path can exist even when no legal input takes it. For composed
decisions, an analysis target includes both its absolute declaration path
and the call-expression paths identifying the actual invocation. See the
[composed order-discount fixture](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/fixtures/order-discount.ts) and
[analysis guide](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/m5-analysis.md).

## Public API

| API | Purpose |
| --- | --- |
| `definitionSchema` | JSON Schema for serialized definitions |
| `inspectDefinition` | Structural diagnostics and graph projections for drafts |
| `createDefinition` | Verify mandatory contracts and obtain an immutable trusted handle |
| `evaluate` | Execute a validated definition |
| `trace` | Evaluate with deterministic execution events |
| `getGraph` | Inspect control-flow, data and decision dependencies |
| `getPaths` | Enumerate structural paths and effective conditions |
| `analyze` | Check reachability, shadowing and quantified assertions |
| `compareDefinitions` | Prove equivalent acceptance and output behavior, or return directional differences with witnesses |
| `flattenDefinition` | Produce a separately validated call-free definition with contributing-source provenance |
| `optimizeDefinition` | Conservatively rewrite a call-free graph, returning verified snapshot and node counts |

Creation distinguishes invalid definitions from unverified definitions
(e.g. resource exhaustion). Neither can be evaluated through the public API.
A valid definition means mandatory verification confirmed a nonempty legal
input domain and total execution on those legal inputs; ordinary assertions
are analyzed separately. Runtime values are immutable JSON-compatible
snapshots; do not assume they inherit from Object.prototype.

Analysis can return unknown verdicts, and path/trace reports can be incomplete
when their resource limits are reached. Do not interpret an incomplete proof
as an unreachable target, a satisfied assertion, or a failed decision.

## Behavioral comparison

Compare separately validated definitions with identical declared input and output
domains. The report distinguishes removed legal inputs, added legal inputs and
changed outputs. A difference may be known even when another obligation is
inconclusive. Only an equivalent report proves all three absence obligations.
See [M8 comparison](docs/m8-comparison.md) for the contract and proof boundaries.

## Integration

See the [SpecDesk integration guide](https://github.com/DevilTea/deviltea-labs/blob/main/packages/verdifold/docs/specdesk-integration.md) for modeling draft rules, detecting overlaps, handling incomplete verification, and preserving authored identities.
