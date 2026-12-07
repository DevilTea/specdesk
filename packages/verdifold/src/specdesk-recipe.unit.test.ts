import type { Definition, Predicate } from './index'
import { describe, expect, it } from 'vitest'
import { analyze, createDefinition, evaluate } from './index'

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

describe('documented SpecDesk recipe', () => {
	it('reports overlap', () => {
		const checked = createDefinition(definition)
		expect(checked.valid)
			.toBe(true)
		if (checked.valid) {
			const execution = evaluate(checked.data, {
				eligible: { type: 'boolean', value: true },
			})
			const overlap = analyze(checked.data, {
				kind: 'assertion',
				targets: [{ path: ['assertions', 'overlap'], invocationPath: [] }],
			})
			expect(execution)
				.toMatchObject({ success: true, output: { type: 'record', fields: { ruleA: { type: 'boolean', value: true }, ruleB: { type: 'boolean', value: true } } } })
			expect(overlap.results[0])
				.toMatchObject({ verdict: 'satisfied' })
			// overlap: satisfied (a witness exists). This is a business conflict
			// only when the application's hit policy and rule outputs say so.
		}
	})
})
