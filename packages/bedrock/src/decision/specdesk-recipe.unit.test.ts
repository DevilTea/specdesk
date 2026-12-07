import type { DecisionDefinition, DecisionPredicate } from './index'
import { describe, expect, it } from 'vitest'
import { analyzeDecision, defineDecision, evaluateDecision } from './index'

const inputs = { eligible: { type: 'boolean' } } as const
function match(condition: DecisionPredicate): DecisionDefinition {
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

const definition: DecisionDefinition = {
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
		const checked = defineDecision(definition)
		expect(checked.valid)
			.toBe(true)
		if (checked.valid) {
			const execution = evaluateDecision(checked.data, {
				eligible: { type: 'boolean', value: true },
			})
			const overlap = analyzeDecision(checked.data, {
				kind: 'assertion',
				targets: [{ path: ['assertions', 'overlap'], invocationPath: [] }],
			})
			expect(execution)
				.toMatchObject({ success: true, output: { type: 'record', fields: { ruleA: { type: 'boolean', value: true }, ruleB: { type: 'boolean', value: true } } } })
			expect(overlap.results[0])
				.toMatchObject({ verdict: 'satisfied' })
			// overlap：satisfied（存在 witness）。只有應用程式的 hit policy 和
			// 規則輸出這麼認定時，這才是業務衝突。
		}
	})
})
