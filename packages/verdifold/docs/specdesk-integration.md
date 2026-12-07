# SpecDesk integration guide

This is an integration recipe, not a change to SpecDesk's existing RFC or
persistence contract. Verdifold is a synchronous, framework-independent
decision graph library; keep application policy and authoring UI in SpecDesk.

## Model a draft without assuming that it is consistent

Persist plain JSON matching the wire format, not validated handles or internal
lowering output. Run `inspectDefinition` while editing, then `createDefinition`
when a candidate is ready for verification. A structurally valid draft may
remain invalid or unverified. Neither outcome grants an execution handle.
A business gap or conflict can instead be represented as a valid result value;
mandatory verification is about the decision's totality, not business policy.

Example: two rules, each returning its own Boolean match. Evaluate all rules
independently rather than using an ordered branch to hide overlaps.

```ts
import type { Definition, Predicate } from '@deviltea/verdifold'
import { analyze, createDefinition, evaluate } from '@deviltea/verdifold'

const inputs = { eligible: { type: 'boolean' } } as const
function match(condition: Predicate): Definition {
	return {
		inputs,
		output: { type: 'boolean' },
		entry: 'check',
		nodes: {
			check: {
				kind: 'branch',
				cases: [{ condition, then: 'yes' }],
				fallback: 'no',
			},
			yes: { kind: 'result', value: { type: 'boolean', value: true } },
			no: { kind: 'result', value: { type: 'boolean', value: false } },
		},
	}
}

const definition: Definition = {
	inputs,
	output: {
		type: 'record',
		fields: {
			ruleA: { type: 'boolean' },
			ruleB: { type: 'boolean' },
		},
	},
	defs: {
		ruleA: match({
			op: 'eq',
			args: [{ input: 'eligible' }, { type: 'boolean', value: true }],
		}),
		ruleB: match({ op: 'all', args: [] }),
	},
	entry: 'end',
	nodes: {
		end: {
			kind: 'result',
			value: {
				record: {
					ruleA: { op: 'call', decision: 'ruleA', args: { eligible: { input: 'eligible' } } },
					ruleB: { op: 'call', decision: 'ruleB', args: { eligible: { input: 'eligible' } } },
				},
			},
		},
	},
	assertions: {
		overlap: {
			kind: 'exists',
			assert: {
				op: 'all',
				args: [
					{ op: 'eq', args: [{ field: 'ruleA', of: { result: true } }, { type: 'boolean', value: true }] },
					{ op: 'eq', args: [{ field: 'ruleB', of: { result: true } }, { type: 'boolean', value: true }] },
				],
			},
		},
	},
}

const checked = createDefinition(definition)
if (checked.valid) {
	const execution = evaluate(checked.data, {
		eligible: { type: 'boolean', value: true },
	})
	const overlap = analyze(checked.data, {
		kind: 'assertion',
		targets: [{ path: ['assertions', 'overlap'], invocationPath: [] }],
	})
	// execution: both rule fields are true.
	// overlap: satisfied (a witness exists). This is a business conflict
	// only when the application's hit policy and rule outputs say so.
}
```

A rule identifier should map to a stable authored ID; never use generated
node identities as persisted UI row identities. Resolve Lifecycle references
before construction. For infeasible combinations either retain an independent
marker field (for draft exploration) or use root constraints (for a restricted
admitted domain). If all inputs are infeasible, creation rejects the empty
contract; handle that explicitly as an application outcome.

Use Boolean match predicates and existential assertions for gap, pair-overlap
and pair-conflict detection. An existential witness is not the complete list of
affected combinations; enumerate a bounded finite product in the consumer if
a full table-shaped report is required. Keep first/unique/deny-overrides,
grouped overlap classification, output signatures and cross-model reachability
in the consumer. Do not treat `unknown` as absence or `invalid` as a proof
that a business assertion is false.

## Revision comparison and transformation

Compare two separately validated handles with `compareDefinitions`. Declared
domains must match (enum order and field order do not matter). Each direction
has a separate verdict. A confirmed difference remains meaningful even if
another obligation is unknown. The comparison uses mathematical numeric
equality, not serialized literal spelling or trace identity.

Use `flattenDefinition` only for a derived call-free artifact, and
`optimizeDefinition` only for validated call-free graphs. Both return a new
handle only on complete independent semantic verification. Preserve the
authored graph and provenance. Optimization is optional and a larger flattened
graph may be slower. Reports can be unsupported or incomplete without
indicating an error in the authored definition.

## Operational boundaries

- All current APIs are synchronous; no solver or runtime dependency is loaded
  asynchronously. In an interactive app, run expensive verification and analysis
  in a Worker and transport serialized definitions/results, not branded handles.
  Re-create the handle in the realm that evaluates it.
- The exact finite backend is bounded by combinations and evaluator work;
  the symbolic backend has separate resource limits. A limit is not a proof
  and must remain visible in the UI.
- Numeric literals are exact decimal strings. Do not round-trip them through
  JavaScript Number when fidelity matters.
- Assertions are optional analysis queries; successful creation does not
  certify all assertions. Source paths identify declaration occurrences;
  invocation paths distinguish nested calls.
- The fixture tests pin consumer data from SpecDesk 66cb012d, not a live
  integration with the latest application. See [readiness](specdesk-readiness.md)
  for the baseline and acceptance criteria.
