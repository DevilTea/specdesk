import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { expressionWorkspace, validate, write } from './support/expressions'

// 作者寫的性質有輸入求不出值時不是「已證明」（D539；依據是 D495 (1)、D523，抽樣通過照 D360）。
// 預期值照求值的規則手算：`count` 是 0..2，`less` 是 `count` 減 1、宣告 0..1，所以只有 `count` 是 0 時求不出值。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

type Json = Readonly<Record<string, unknown>>
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const range = (min: number, max: number, more: Json = {}) => ({ type: 'integer', min: String(min), max: String(max), ...more })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const COUNT = { noun: 'count' }
const LESS = { formula: 'less' }
const some = op('gte', COUNT, int(1))
/** 求得出值時一定成立。 */
const low = op('lte', LESS, int(1))
const sixOver = (node: unknown) => ({ op: 'div', args: [int(6), node], scale: 0, rounding: 'floor' })
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } } as SemanticOperation)
const rule = (key: string, expression: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, expression } } as SemanticOperation)

async function checked(property: Json, extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '分組', summary: '分組。' } } as SemanticOperation,
		noun('count', range(0, 2)), noun('other', range(0, 2)),
		rule('defs', { formulas: { less: { type: range(0, 1), expression: op('sub', COUNT, int(1)) } } }),
		...extra, rule('p', { properties: { p: property } }),
	])
	const view = (await readSemanticNodeById(engine, aliases['tmp:p']!)).view!
	const [check] = view.properties![0]!.checks!
	const findings = (await validate(engine)).filter(item => item.node === aliases['tmp:p'])
	return { status: check!.status, text: check!.text, findings, codes: findings.map(item => item.code), count: aliases['tmp:count']! }
}

describe('a property without a value for some inputs', () => {
	it.each([
		['the claim itself', { holds: low }],
		['a negated claim', { holds: op('not', op('gt', LESS, int(1))) }],
		['a claim negated twice', { holds: op('not', op('not', low)) }],
		['an implication that reads the value before its condition', { holds: op('any', low, op('not', some)) }],
		['a claim on the second inputs', { followUp: { count: { noun: 'other' } }, holds: op('lte', { formula: 'less', run: 'followUp' }, int(1)) }],
		['a claim that compares both', { followUp: { count: op('min', op('add', COUNT, int(1)), int(2)) }, holds: op('gte', { formula: 'less', run: 'followUp' }, LESS) }],
	])('is not proved: %s', async (_, property) => {
		const { status, text, findings } = await checked(property)
		expect(status).toBe('incomplete')
		expect(text).toContain('for some valid inputs it has none (the formula less is outside its declared range)')
		expect(findings.map(item => [item.code, item.kind, item.level])).toEqual([['property.sampling_incomplete', 'checkIncomplete', 'advisory']])
		// 公式自己報了，這裡只說沒有查完。
		expect(findings[0]!.message).toContain('the formula less is outside its declared range, which is reported on its own')
		expect(findings[0]!.sampling).toMatchObject({ claim: 'property', settled: true })
	})

	it('names the inputs, the calculation and what to change when nothing else reports it', async () => {
		const { findings, count } = await checked({ holds: op('lte', sixOver(COUNT), int(6)) })
		expect(findings.map(item => item.code)).toEqual(['property.sampling_incomplete'])
		expect(findings[0]!.message).toContain('its holds divides by zero. So the check did not finish. Leave such inputs out with assume')
		expect(findings[0]!.sampling).toMatchObject({ inputs: { [count]: '0' } })
		const followed = await checked({ followUp: { other: op('min', sixOver(COUNT), int(2)) }, holds: op('lte', { noun: 'other', run: 'followUp' }, int(2)) })
		expect(followed.status).toBe('incomplete')
		expect(followed.findings[0]!.message).toContain('the followUp of other divides by zero')
	})

	it('still reports a counterexample first', async () => {
		expect(await checked({ holds: op('lte', LESS, int(0)) })).toMatchObject({ status: 'counterexample', codes: ['property.counterexample'] })
	})

	it('reports a missing value once', async () => {
		const optional = await checked({ holds: op('lte', { noun: 'limit' }, int(2)) }, [noun('limit', range(0, 2, { optional: true }))])
		expect(optional).toMatchObject({ status: 'incomplete', codes: ['property.value_absent'] })
	})
})

describe('a property that has a value wherever it says something', () => {
	it.each([
		['assume leaves those inputs out', { assume: some, holds: low }],
		['an implication asks for its condition first', { holds: op('any', op('not', some), low) }],
		['only the assume has no value there', { assume: low, holds: op('lte', COUNT, int(2)) }],
		['the second inputs always have one', { followUp: { count: int(1) }, holds: op('lte', { formula: 'less', run: 'followUp' }, int(1)) }],
	])('is proved: %s', async (_, property) => {
		expect(await checked(property)).toMatchObject({ status: 'proved', codes: [] })
	})

	it('asks for no change once assume leaves the zero of a division out', async () => {
		// 除數是變數，證明層解不出來，所以是抽樣通過，不是證明（D360）。
		const guarded = await checked({ assume: some, holds: op('lte', sixOver(COUNT), int(6)) })
		expect({ codes: guarded.codes, status: guarded.status }).toEqual({ codes: [], status: 'sampled' })
	})

	it('is only sampled when neither a proof nor an input without a value is found (D360)', async () => {
		// `(w - 1)²` 永遠在範圍裡，但不是線性的，證不出來。
		const square = rule('square', { formulas: { square: { type: { type: 'integer', min: '0' }, expression: op('add', op('sub', op('mul', { noun: 'w' }, { noun: 'w' }), op('mul', int(2), { noun: 'w' })), int(1)) } } })
		expect(await checked({ holds: op('gte', { formula: 'square' }, int(0)) }, [noun('w', range(0, 5000)), square])).toMatchObject({ status: 'sampled', codes: [] })
	})

	it('checks nothing when trying every input shows that the assume never holds', async () => {
		const three = op('eq', op('mul', COUNT, { noun: 'other' }), int(3))
		const { status, text, codes, findings } = await checked({ assume: three, holds: low })
		expect({ status, codes }).toEqual({ status: 'vacuous', codes: ['property.vacuous'] })
		expect(text).toContain('every legal input was checked')
		expect(findings[0]!.kind).toBe('unfinished')
	})
})
