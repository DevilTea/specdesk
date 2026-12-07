import type { DecisionAnalysisTarget } from './evaluation-types'
import type { LoweredDefinition } from './lowering'
import type { Formula } from './solver-types'
import type { DecisionDefinition, DecisionExpression, DecisionLiteral, DecisionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { evaluateInternal, replayAssertion, traceInternal } from './evaluation'
import { and, lowerDefinition, not, or, targetKey } from './lowering'
import { solve } from './solver'
import { resolveStructure } from './structure'

const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const e = (value: string): DecisionLiteral => ({ type: 'enum', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const eq = (left: DecisionExpression, right: DecisionExpression): DecisionPredicate => ({ op: 'eq', args: [left, right] })
const input = (name: string): DecisionExpression => ({ input: name })
function resolved(definition: DecisionDefinition) {
	const result = resolveStructure(definition)
	if ('diagnostic' in result || result.structure.diagnostics.length)
		throw new Error('Invalid fixture')
	return result.structure
}
function decision(value: DecisionExpression, extras: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return { inputs: {}, output: { type: 'boolean' }, entry: 'end', nodes: { end: { kind: 'result', value } }, ...extras }
}
function satisfiable(lowered: LoweredDefinition, inputs: Record<string, DecisionLiteral>, formula: Formula, output = false): boolean {
	const fix = lowered.inputNames.map((name, variable): Formula => ({ op: 'eq', left: { variable }, right: inputs[name]! }))
	const result = solve({ variables: lowered.variables, formula: and(lowered.auxiliary, ...fix, formula, output ? lowered.outputRelation : true) })
	expect(result.status).not.toBe('unknown')
	return result.status === 'sat'
}

describe('symbolic lowering contracts', () => {
	it('retains the Boolean identity, annihilator, idempotence and double-negation simplifications', () => {
		const atom: Formula = { op: 'eq', left: { variable: 0 }, right: b(true) }
		expect(and())
			.toBe(true)
		expect(or())
			.toBe(false)
		expect(and(atom, true, atom))
			.toBe(atom)
		expect(or(atom, false, atom))
			.toBe(atom)
		expect(and(atom, not(atom)))
			.toBe(false)
		expect(or(atom, not(atom)))
			.toBe(true)
		expect(not(not(atom)))
			.toBe(atom)
		expect(not(true))
			.toBe(false)
		expect(and(atom, false))
			.toBe(false)
		expect(or(atom, true))
			.toBe(true)
	})
	it('distinguishes true, false and undefined input contracts including ordered short-circuiting', () => {
		const fail = decision(b(true), { constraints: [{ op: 'any', args: [] }] })
		const bad = eq({ op: 'call', decision: 'fail', args: {} }, b(true))
		const x = eq(input('x'), b(true))
		const contracts: [DecisionPredicate, [string, string]][] = [
			[{ op: 'all', args: [x, bad] }, ['false', 'undefined']],
			[{ op: 'any', args: [x, bad] }, ['undefined', 'true']],
			[{ op: 'in', args: [input('x'), [b(true), { op: 'call', decision: 'fail', args: {} }]] }, ['undefined', 'true']],
			[{ op: 'not', args: [{ op: 'all', args: [x, bad] }] }, ['true', 'undefined']],
			[{ op: 'any', args: [bad, x] }, ['undefined', 'undefined']],
		]
		for (const [predicate, expected] of contracts) {
			const structure = resolved(decision(b(true), { inputs: { x: { type: 'boolean' } }, constraints: [predicate], defs: { fail } }))
			const lowered = lowerDefinition(structure)
			for (const [index, value] of [false, true].entries()) {
				const inputs = { x: b(value) }
				const actual = [
					satisfiable(lowered, inputs, lowered.contract.yes),
					satisfiable(lowered, inputs, lowered.contract.no),
					satisfiable(lowered, inputs, not(or(lowered.contract.yes, lowered.contract.no))),
				]
				expect(actual)
					.toEqual(['true', 'false', 'undefined'].map(state => state === expected[index]))
				expect(evaluateInternal(structure, inputs).success)
					.toBe(expected[index] === 'true')
			}
		}
	})
	it('constrains each record output uniquely and observes only actual predicate and call occurrences', () => {
		const child = decision({ record: { category: input('tag'), amount: input('amount') } }, {
			inputs: { tag: { type: 'enum', values: ['a', 'b'] }, amount: { type: 'number' } },
			output: { type: 'record', fields: { category: { type: 'enum', values: ['a', 'b'] }, amount: { type: 'number' } } },
		})
		const structure = resolved(decision(b(true), {
			inputs: { choose: { type: 'boolean' }, tag: { type: 'enum', values: ['a', 'b'] }, amount: { type: 'number' } },
			defs: { child },
			bindings: { chosen: { op: 'call', decision: 'child', args: { tag: input('tag'), amount: input('amount') } } },
			output: { type: 'record', fields: { category: { type: 'enum', values: ['a', 'b', 'fallback'] }, amount: { type: 'number' } } },
			entry: 'start',
			nodes: {
				start: { kind: 'branch', cases: [{ condition: eq(input('choose'), b(true)), then: 'yes' }], fallback: 'no' },
				yes: { kind: 'result', value: { record: { category: { field: 'category', of: { binding: 'chosen' } }, amount: { field: 'amount', of: { binding: 'chosen' } } } } },
				no: { kind: 'result', value: { record: { category: e('fallback'), amount: n('0') } } },
			},
		}))
		const lowered = lowerDefinition(structure, undefined, { observe: true })
		const plain = lowerDefinition(structure)
		expect(plain.reach.size)
			.toBe(0)
		expect(plain.shadow)
			.toBe(false)
		expect(plain.assertion)
			.toBeUndefined()
		for (const choose of [false, true]) {
			for (const tag of ['a', 'b']) {
				const inputs = { choose: b(choose), tag: e(tag), amount: n('1.5') }
				const result = traceInternal(structure, inputs)
				expect(result.result.success)
					.toBe(true)
				const wanted = { category: choose ? e(tag) : e('fallback'), amount: n(choose ? '1.5' : '0') }
				for (const model of [plain, lowered]) {
					expect(satisfiable(model, inputs, model.body.defined))
						.toBe(true)
					const value = model.body.value
					if (!('fields' in value))
						throw new Error('Expected symbolic record')
					for (const [name, literal] of Object.entries(wanted)) {
						const equality: Formula = { op: 'eq', left: value.fields.get(name)!, right: literal }
						expect(satisfiable(model, inputs, equality, true))
							.toBe(true)
						expect(satisfiable(model, inputs, not(equality), true))
							.toBe(false)
					}
				}
				const targets: DecisionAnalysisTarget[] = [
					{ path: ['nodes', 'start', 'cases', 0, 'condition'], invocationPath: [] },
					{ path: ['nodes', 'start', 'cases', 0, 'then'], invocationPath: [] },
					{ path: ['nodes', 'start', 'fallback'], invocationPath: [] },
					{ path: ['bindings', 'chosen'], invocationPath: [] },
					{ path: ['defs', 'child'], invocationPath: [['bindings', 'chosen']] },
					{ path: ['defs', 'child', 'nodes', 'end'], invocationPath: [['bindings', 'chosen']] },
				]
				for (const target of targets) {
					const observed = result.events.some(event => targetKey({ path: event.kind === 'binding-evaluated' || event.kind === 'binding-reused' ? event.binding : event.path, invocationPath: event.invocationPath }) === targetKey(target))
					expect(satisfiable(lowered, inputs, lowered.reach.get(targetKey(target)) ?? false))
						.toBe(observed)
				}
			}
		}
	})
	it('partitions applicable, satisfied, violated and invalid assertion formulas by concrete replay', () => {
		const fail = decision(b(true), { constraints: [{ op: 'any', args: [] }] })
		const bad = eq({ op: 'call', decision: 'fail', args: {} }, b(true))
		const x = eq(input('x'), b(true))
		const structure = resolved(decision(input('x'), {
			inputs: { x: { type: 'boolean' } },
			defs: { fail },
			assertions: {
				guard: { kind: 'forall', when: { op: 'any', args: [x, bad] }, assert: x },
				property: { kind: 'forall', when: x, assert: bad },
				result: { kind: 'forall', assert: eq({ result: true }, b(true)) },
			},
		}))
		for (const name of ['guard', 'property', 'result']) {
			const target = { path: ['assertions', name], invocationPath: [] }
			const lowered = lowerDefinition(structure, undefined, { assertion: target })
			expect(lowered.assertion)
				.toBeDefined()
			for (const x of [true, false]) {
				const inputs = { x: b(x) }
				const replay = replayAssertion(structure, inputs, target).assertion!
				const applicable = replay.status === 'invalid' ? replay.applicable === true : replay.status !== 'not-applicable'
				const expected = { applicable, satisfied: replay.status === 'satisfied', violated: replay.status === 'violated', invalid: replay.status === 'invalid' }
				for (const key of ['applicable', 'satisfied', 'violated', 'invalid'] as const) {
					expect(satisfiable(lowered, inputs, lowered.assertion![key], true))
						.toBe(expected[key])
				}
			}
		}
	})
})

describe('symbolic fault and demand propagation', () => {
	it('does not mistake a faulting selected branch predicate for its false fallback', () => {
		const fail = decision(b(true), { constraints: [{ op: 'any', args: [] }] })
		const condition: DecisionPredicate = { op: 'any', args: [eq(input('x'), b(true)), eq({ op: 'call', decision: 'fail', args: {} }, b(true))] }
		const structure = resolved(decision(b(true), {
			inputs: { x: { type: 'boolean' } },
			defs: { fail },
			entry: 'start',
			nodes: {
				start: { kind: 'branch', cases: [{ condition, then: 'yes' }], fallback: 'fallback' },
				yes: { kind: 'result', value: b(true) },
				fallback: { kind: 'result', value: b(false) },
			},
		}))
		const lowered = lowerDefinition(structure, undefined, { observe: true })
		for (const x of [true, false]) {
			const inputs = { x: b(x) }
			expect(satisfiable(lowered, inputs, lowered.body.defined))
				.toBe(x)
			expect(satisfiable(lowered, inputs, not(lowered.body.defined)))
				.toBe(!x)
			expect(satisfiable(lowered, inputs, lowered.reach.get(targetKey({ path: ['nodes', 'start', 'fallback'], invocationPath: [] })) ?? false))
				.toBe(false)
			expect(evaluateInternal(structure, inputs).success)
				.toBe(x)
		}
	})
	it('preserves nested call demand identity inside constraints, arguments, predicates and field projection', () => {
		const identity = decision(input('x'), { inputs: { x: { type: 'boolean' } } })
		const asCall = (x: DecisionExpression): DecisionExpression => ({ op: 'call', decision: 'identity', args: { x } })
		const makeRecord = decision({ record: { x: input('x') } }, {
			inputs: { x: { type: 'boolean' } },
			output: { type: 'record', fields: { x: { type: 'boolean' } } },
		})
		const structure = resolved(decision({ field: 'x', of: { op: 'call', decision: 'makeRecord', args: { x: asCall(input('x')) } } }, {
			inputs: { x: { type: 'boolean' } },
			defs: { identity, makeRecord },
			constraints: [{ op: 'all', args: [
				{ op: 'not', args: [eq(asCall(b(false)), b(true))] },
				{ op: 'in', args: [asCall(input('x')), [asCall(b(true)), asCall(b(false))]] },
			] }],
		}))
		const lowered = lowerDefinition(structure, undefined, { observe: true })
		for (const x of [true, false]) {
			const inputs = { x: b(x) }
			const replay = traceInternal(structure, inputs)
			expect(replay.result.success)
				.toBe(true)
			const paths = [
				['constraints', 0, 'args', 0, 'args', 0, 'args', 0],
				['constraints', 0, 'args', 1, 'args', 0],
				['constraints', 0, 'args', 1, 'args', 1, 0],
				['constraints', 0, 'args', 1, 'args', 1, 1],
				['nodes', 'end', 'value', 'of', 'args', 'x'],
			]
			for (const path of paths) {
				const target = { path: ['defs', 'identity'], invocationPath: [path] }
				const actual = replay.events.some(event => event.kind === 'invocation-start' && targetKey(event) === targetKey(target))
				expect(satisfiable(lowered, inputs, lowered.reach.get(targetKey(target)) ?? false))
					.toBe(actual)
			}
			const target = { path: ['defs', 'makeRecord'], invocationPath: [['nodes', 'end', 'value', 'of']] }
			expect(satisfiable(lowered, inputs, lowered.reach.get(targetKey(target)) ?? false))
				.toBe(true)
		}
	})
	it('does not discard a literal narrowing failure or globally constrain invalid call output', () => {
		const narrow = decision(b(true), { inputs: { x: { type: 'integer' } } })
		const structure = resolved(decision({ op: 'call', decision: 'narrow', args: { x: n('0.5') } }, { defs: { narrow } }))
		const lowered = lowerDefinition(structure)
		expect(satisfiable(lowered, {}, lowered.contract.yes))
			.toBe(true)
		expect(satisfiable(lowered, {}, lowered.body.defined))
			.toBe(false)
		expect(satisfiable(lowered, {}, not(lowered.body.defined)))
			.toBe(true)
		expect(evaluateInternal(structure, {}).success)
			.toBe(false)
	})
})

describe('symbolic simplification and enum output boundaries', () => {
	it('preserves unrelated negated atoms and recognizes repeated input terms', () => {
		const a: Formula = { op: 'eq', left: { variable: 0 }, right: b(true) }
		const c: Formula = { op: 'eq', left: { variable: 1 }, right: b(true) }
		const vars = [{ type: 'boolean' }, { type: 'boolean' }] as const
		expect(solve({ variables: vars, formula: and(a, not(c)) }))
			.toEqual({ status: 'sat', witness: [b(true), b(false)] })
		expect(solve({ variables: vars, formula: and(not(or(a, not(c))), not(a), c) }))
			.toEqual({ status: 'sat', witness: [b(false), b(true)] })
		const structure = resolved(decision(b(true), {
			inputs: { x: { type: 'boolean' } },
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [{ condition: eq(input('x'), input('x')), then: 'yes' }], fallback: 'no' },
				yes: { kind: 'result', value: b(true) },
				no: { kind: 'result', value: b(false) },
			},
		}))
		const lowered = lowerDefinition(structure, undefined, { observe: true })
		for (const x of [false, true]) {
			const inputs = { x: b(x) }
			expect(satisfiable(lowered, inputs, lowered.reach.get(targetKey({ path: ['nodes', 'yes'], invocationPath: [] })) ?? false))
				.toBe(true)
			expect(satisfiable(lowered, inputs, lowered.reach.get(targetKey({ path: ['nodes', 'no'], invocationPath: [] })) ?? false))
				.toBe(false)
		}
	})
	it('keeps an enum output narrowing failure satisfiable within the raw input contract', () => {
		const wide = decision(input('tag'), {
			inputs: { tag: { type: 'enum', values: ['ok', 'bad'] } },
			output: { type: 'enum', values: ['ok'] },
		})
		const structure = resolved(decision({ op: 'call', decision: 'wide', args: { tag: input('tag') } }, {
			inputs: { tag: { type: 'enum', values: ['ok', 'bad'] } },
			output: { type: 'enum', values: ['ok'] },
			defs: { wide },
		}))
		const lowered = lowerDefinition(structure)
		for (const tag of ['ok', 'bad']) {
			const inputs = { tag: e(tag) }
			expect(satisfiable(lowered, inputs, lowered.contract.yes))
				.toBe(true)
			expect(satisfiable(lowered, inputs, lowered.body.defined))
				.toBe(tag === 'ok')
			expect(satisfiable(lowered, inputs, not(lowered.body.defined)))
				.toBe(tag === 'bad')
			expect(evaluateInternal(structure, inputs).success)
				.toBe(tag === 'ok')
		}
	})
})

describe('ordered symbolic demand boundaries', () => {
	it('does not demand a later record field or argument after an earlier call has failed', () => {
		const fail = decision(b(true), {
			inputs: { x: { type: 'boolean' } },
			constraints: [eq(input('x'), b(true))],
		})
		const pass = decision(b(true))
		const combine = decision(input('second'), { inputs: { first: { type: 'boolean' }, second: { type: 'boolean' } } })
		const first: DecisionExpression = { op: 'call', decision: 'fail', args: { x: input('x') } }
		const second: DecisionExpression = { op: 'call', decision: 'pass', args: {} }
		const values: { expression: DecisionExpression, output: DecisionDefinition['output'], secondPath: (string | number)[] }[] = [
			{
				expression: { record: { first, second } },
				output: { type: 'record', fields: { first: { type: 'boolean' }, second: { type: 'boolean' } } },
				secondPath: ['nodes', 'end', 'value', 'record', 'second'],
			},
			{
				expression: { op: 'call', decision: 'combine', args: { first, second } },
				output: { type: 'boolean' },
				secondPath: ['nodes', 'end', 'value', 'args', 'second'],
			},
		]
		for (const { expression, output, secondPath } of values) {
			const structure = resolved(decision(expression, { inputs: { x: { type: 'boolean' } }, defs: { fail, pass, combine }, output }))
			const lowered = lowerDefinition(structure, undefined, { observe: true })
			const target = { path: ['defs', 'pass'], invocationPath: [secondPath] }
			for (const x of [false, true]) {
				const inputs = { x: b(x) }
				const replay = traceInternal(structure, inputs)
				expect(replay.result.success)
					.toBe(x)
				expect(replay.events.some(event => event.kind === 'invocation-start' && targetKey(event) === targetKey(target)))
					.toBe(x)
				expect(satisfiable(lowered, inputs, lowered.body.defined))
					.toBe(x)
				expect(satisfiable(lowered, inputs, lowered.reach.get(targetKey(target)) ?? false))
					.toBe(x)
			}
		}
	})
	it('distinguishes the selected nested assertion occurrence from an identical call elsewhere', () => {
		const leaf = decision(input('x'), {
			inputs: { x: { type: 'boolean' } },
			assertions: { must: { kind: 'forall', assert: eq({ result: true }, b(true)) } },
		})
		const asCall = (x: DecisionExpression): DecisionExpression => ({ op: 'call', decision: 'leaf', args: { x } })
		const structure = resolved(decision(b(true), {
			inputs: { select: { type: 'boolean' }, x: { type: 'boolean' } },
			defs: { leaf },
			entry: 'choose',
			nodes: {
				choose: { kind: 'branch', cases: [{ condition: eq(input('select'), b(true)), then: 'yes' }], fallback: 'no' },
				yes: { kind: 'result', value: asCall(input('x')) },
				no: { kind: 'result', value: asCall(b(true)) },
			},
		}))
		const target = { path: ['defs', 'leaf', 'assertions', 'must'], invocationPath: [['nodes', 'yes', 'value']] }
		const lowered = lowerDefinition(structure, undefined, { assertion: target })
		expect(lowered.assertion)
			.toBeDefined()
		for (const select of [false, true]) {
			for (const x of [false, true]) {
				const inputs = { select: b(select), x: b(x) }
				const expected = { applicable: select, satisfied: select && x, violated: select && !x, invalid: false }
				for (const key of ['applicable', 'satisfied', 'violated', 'invalid'] as const) {
					expect(satisfiable(lowered, inputs, lowered.assertion![key], true))
						.toBe(expected[key])
				}
			}
		}
	})
})

it('retains counterfactual shadow formulas for branches behind a constant-true predecessor', () => {
	const child = decision(b(true), {
		inputs: { x: { type: 'boolean' } },
		entry: 'choose',
		nodes: {
			choose: { kind: 'branch', cases: [
				{ condition: eq(input('x'), input('x')), then: 'yes' },
				{ condition: eq(input('x'), b(true)), then: 'shadow' },
			], fallback: 'no' },
			yes: { kind: 'result', value: b(true) },
			shadow: { kind: 'result', value: b(false) },
			no: { kind: 'result', value: b(false) },
		},
	})
	const structure = resolved(decision(b(false), {
		inputs: { select: { type: 'boolean' }, x: { type: 'boolean' } },
		defs: { child },
		entry: 'choose',
		nodes: {
			choose: { kind: 'branch', cases: [{ condition: eq(input('select'), b(true)), then: 'yes' }], fallback: 'no' },
			yes: { kind: 'result', value: { op: 'call', decision: 'child', args: { x: input('x') } } },
			no: { kind: 'result', value: b(false) },
		},
	}))
	const target = { path: ['defs', 'child', 'nodes', 'choose', 'cases', 1, 'then'], invocationPath: [['nodes', 'yes', 'value']] }
	const lowered = lowerDefinition(structure, undefined, { shadow: target, observe: true })
	for (const select of [false, true]) {
		for (const x of [false, true]) {
			const inputs = { select: b(select), x: b(x) }
			expect(satisfiable(lowered, inputs, lowered.shadow))
				.toBe(select && x)
			expect(satisfiable(lowered, inputs, lowered.reach.get(targetKey(target)) ?? false))
				.toBe(false)
		}
	}
})
