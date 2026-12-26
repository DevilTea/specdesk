import type { satisfiableWith } from '../core/linear-integer'
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './index'
import type { Encoding } from './linear'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FALSE, lessOrEqual, negate, variableLinear } from '../core/linear-integer'
import { proveWithinSize } from './bounded-proof'
import { getCompiled } from './definition'
import { analyzeExpressionBranches, checkExpression, defineExpression, proveExpression } from './index'
import { encodeExpression } from './linear'
import { DEFAULT_EXPRESSION_PROOF_LIMITS, goalOf, solveGoal } from './proof'
import { AUDIT_FAILED, auditProof, auditSizes } from './proof-audit'
import { analyzeRanges } from './ranges'

// 證明的核對：故意把線性編碼或區間分析改錯，證出來的主張不能當成證明。這裡的定義本身都沒有錯，沒有改壞時證得出來。

const spoiled = vi.hoisted((): { encoding?: (encoding: Encoding, size?: number, predicates?: readonly string[]) => Encoding, solved?: (...args: Parameters<typeof satisfiableWith>) => ReturnType<typeof satisfiableWith> | undefined, truths?: boolean } => ({}))
vi.mock('./linear', async (importOriginal) => {
	const original = await importOriginal<typeof import('./linear')>()
	return { ...original, encodeExpression: vi.fn((...args: Parameters<typeof encodeExpression>) => {
		const encoding = original.encodeExpression(...args)
		return spoiled.encoding ? spoiled.encoding(encoding, args[5], args[2].predicates) : encoding
	}) }
})
vi.mock('../core/linear-integer', async (importOriginal) => {
	const original = await importOriginal<typeof import('../core/linear-integer')>()
	return { ...original, satisfiableWith: (...args: Parameters<typeof satisfiableWith>) => spoiled.solved?.(...args) ?? original.satisfiableWith(...args) }
})

const noun = (name: string): ExpressionNode => ({ noun: name })
const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const compared = (op: 'eq' | 'lt' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const amount = (min: number, max: number) => ({ type: { type: 'integer', min: String(min), max: String(max) } as const })

const DEFINITION: ExpressionDefinition = {
	nouns: { x: amount(0, 9), y: amount(0, 9), names: { type: { type: 'list', maxItems: 2, identity: 'id', fields: { id: { type: 'text' }, n: { type: 'integer', min: '0', max: '9', optional: true }, up: { type: 'ref', list: 'names', optional: true }, tags: { type: 'set', values: ['a', 'b'] } } } }, serial: { type: { type: 'list', maxItems: 3, identity: 'n', fields: { n: { type: 'integer', max: '9' } } } } },
	formulas: {
		larger: { type: { type: 'integer' }, expression: { op: 'max', args: [noun('x'), noun('y')] } },
		halved: { type: { type: 'integer', optional: true }, expression: { op: 'if', condition: compared('lt', { op: 'add', args: [noun('x'), noun('y')] }, noun('x')), then: noun('x'), else: noun('y') } },
	},
	predicates: {
		// 線性編碼證得出來；區間分析看不出來。
		sure: { predicate: compared('gte', { formula: 'larger' }, noun('x')) },
		// x 是 0 時不成立。
		open: { predicate: compared('gte', { formula: 'larger' }, integer(1)) },
		named: { predicate: { op: 'forall', list: 'names', holds: { op: 'any', args: [compared('eq', { field: 'id' }, { literal: { type: 'text', value: 'me' } }), { op: 'not', args: [compared('eq', { field: 'id' }, { literal: { type: 'text', value: 'me' } })] }, compared('eq', { field: 'n' }, { field: 'up', follow: ['n'] }), { op: 'contains', args: [{ field: 'tags' }, { literal: { type: 'enum', value: 'a' } }] }] } } },
		numbered: { predicate: { op: 'forall', list: 'serial', holds: { op: 'any', args: [compared('lt', { field: 'n' }, noun('x')), compared('gte', { field: 'n' }, noun('x'))] } } },
	},
}

function define() {
	const result = defineExpression(DEFINITION)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

describe('the audit of a proof', () => {
	afterEach(() => {
		delete spoiled.encoding
		delete spoiled.solved
		vi.mocked(encodeExpression)
			.mockClear()
	})

	it('confirms the proofs of a sound encoding', () => {
		for (const predicate of ['sure', 'named', 'numbered']) {
			expect(proveExpression(define(), predicate), predicate)
				.toEqual({ status: 'proved', method: 'linear' })
		}
		expect(encodeExpression)
			.toHaveBeenCalled()
	})

	it('does not accept a proof from constraints without any solution', () => {
		spoiled.encoding = encoding => ({ ...encoding, constraints: [...encoding.constraints, FALSE] })
		for (const kind of ['always', 'never'] as const) {
			expect(proveExpression(define(), { kind, predicate: 'open' }))
				.toMatchObject({ status: 'incomplete', reason: 'unconfirmed', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', message: AUDIT_FAILED }] })
		}
		// 先證明、證不出再抽樣：抽樣照樣找到反例。
		expect(checkExpression(define(), 'open'))
			.toMatchObject({ status: 'counterexample', found: 'sample' })
		// 走不走得到分支也不能照它說走不到。
		expect(analyzeExpressionBranches(define(), { samples: 1 }))
			.toMatchObject({ success: true, branches: [{ branch: 'then', status: 'unknown', reason: 'unconfirmed' }, { branch: 'else', status: 'reached' }] })
	})

	it('does not accept a proof from constraints that leave out only some inputs', () => {
		// 第一個變數是名詞 x：限制只剩 x 大於 0 的輸入，還是有解，但反例都不見了。
		spoiled.encoding = encoding => ({ ...encoding, constraints: [...encoding.constraints, negate(lessOrEqual(variableLinear(0), { terms: new Map(), constant: 0n }))] })
		expect(proveExpression(define(), 'open'))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed' })
		// 主張本身是對的也一樣：編碼排除了合法的輸入，就不能信它的證明。
		expect(proveExpression(define(), 'sure'))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed' })
	})

	it('does not accept a proof that an evaluated input refutes, although the constraints allow it', () => {
		spoiled.encoding = encoding => ({ ...encoding, predicates: new Map([...encoding.predicates].map(([name, value]) => [name, { ...value, ok: FALSE }])) })
		expect(proveExpression(define(), 'open'))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed', diagnostics: [{ message: AUDIT_FAILED }] })
	})

	// 照位置比兩份清單的，核對有合計的上限：大的清單做不完每一組時，仍然要看得出編碼排除了合法的輸入。
	it('does not accept a proof about long ordered lists from constraints that leave out some inputs', () => {
		const number = { type: 'integer' } as const
		const same = (maxItems: number) => {
			const type = { type: 'list', ordered: true, maxItems, fields: { n: number, name: { type: 'text' }, m: number, note: { ...number, optional: true } } } as const
			const result = defineExpression({ nouns: { a: { type }, b: { type } }, predicates: { p: { predicate: { op: 'any', args: [{ op: 'neq', args: [noun('a'), noun('b')] }, compared('eq', { op: 'count', list: 'a' }, { op: 'count', list: 'b' })] } } } })
			if (!result.valid)
				throw new Error(JSON.stringify(result.diagnostics))
			return proveExpression(result.data, { kind: 'always', predicate: 'p' }, { limits: { maxCases: 4_096, maxWork: 8_000_000, maxNodes: 40_000 } })
		}
		for (const maxItems of [3, 60]) {
			delete spoiled.encoding
			expect(same(maxItems), String(maxItems))
				.toMatchObject({ status: 'proved' })
			// 第一筆的可省略欄位一定要有值：還是有解，但沒有給它的輸入都不見了。
			spoiled.encoding = (encoding) => {
				const known = (a: readonly Readonly<Record<string, string>>[]) => encoding.known({ a, b: [] } as never)
				const [none, bare, full] = [known([]), known([{ n: '0', name: '', m: '0' }]), known([{ n: '0', name: '', m: '0', note: '0' }])]
				const raised = (from: ReadonlyMap<number, bigint>, to: ReadonlyMap<number, bigint>) => [...to].flatMap(([variable, value]) => value === 1n && from.get(variable) === 0n ? [variable] : [])
				const [[present], [given]] = [raised(none, bare), raised(bare, full)]
				return { ...encoding, constraints: [...encoding.constraints, lessOrEqual(variableLinear(present!), variableLinear(given!))] }
			}
			expect(same(maxItems), String(maxItems))
				.toMatchObject({ status: 'incomplete', reason: 'unconfirmed', diagnostics: [{ message: AUDIT_FAILED }] })
		}
	}, 60_000)

	describe('of a proof up to a size', () => {
		/** 沒有 `maxItems` 的清單；`collects` 的核對要不少工作量，有自己的上限。 */
		const rows = (collects: boolean) => {
			const highest: ExpressionNode = { op: 'coalesce', args: [{ op: 'collect', list: 'rows', as: 'r', first: true, orderBy: [{ by: { field: 'v', of: 'r' }, direction: 'desc' }], of: { field: 'v', of: 'r' } }, integer(0)] } as never
			const result = defineExpression({
				nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '9' } } } } },
				predicates: { p: { predicate: collects ? { op: 'forall', list: 'rows', as: 'a', holds: compared('gte', highest, { field: 'v', of: 'a' } as never) } : compared('gte', { op: 'count', list: 'rows' }, { op: 'count', list: 'rows', where: compared('gte', { field: 'v' }, integer(5)) }) } },
			})
			if (!result.valid)
				throw new Error(JSON.stringify(result.diagnostics))
			return result.data
		}
		const limits = { maxCases: 200, maxWork: 400_000 }
		const sizeOf = (result: ReturnType<typeof proveWithinSize>) => result.status === 'bounded' ? result.bounded.size : result.status

		it('does not take a proof that it could not check for one that passed', () => {
			const last = sizeOf(proveWithinSize(rows(true), 'p', { limits })) as number
			// 只有最後的大小，每一組輸入都用完預算：沒有核對到。
			let asking = 0
			spoiled.encoding = (encoding, size) => ({ ...encoding, known: (inputs) => {
				asking = size!
				return encoding.known(inputs)
			} })
			spoiled.solved = () => asking >= last ? 'unknown' : undefined
			expect(sizeOf(proveWithinSize(rows(true), 'p', { limits })))
				.toBe(last - 1)
		})

		it('counts the check against the budget of the claim, unless it is left for later, and has a limit of its own then', () => {
			const compiled = getCompiled(rows(true))!
			const goal = goalOf(compiled, { kind: 'always', predicate: 'p' })
			const spent = (later?: (audit: () => boolean) => void) => {
				let work = 0
				expect(solveGoal(goal, DEFAULT_EXPRESSION_PROOF_LIMITS, 6, used => void (work += used.work), later).status)
					.toBe('proved')
				return work
			}
			// 每一組都用掉它最多能用的，兩組就到合計的上限。
			let checks = 0
			spoiled.solved = (_variables, _formula, _known, budget, used) => {
				checks++
				used?.({ nodes: 0, cases: 0, work: budget.work, capped: true })
				return 'unknown'
			}
			let encoded: Encoding | undefined
			spoiled.encoding = encoding => encoded = encoding
			const search = spent(() => {})
			expect(checks)
				.toBe(0)
			expect(auditProof(goal, encoded, 6))
				.toBe('unfinished')
			expect(checks)
				.toBe(2)
			// 當場核對時算進主張的預算。
			spoiled.solved = (_variables, _formula, _known, _budget, used) => {
				used?.({ nodes: 0, cases: 0, work: 1_000, capped: false })
				return 'sat'
			}
			expect(spent())
				.toBeGreaterThan(search)
		})

		it.each([false, true])('checks every input at the size it just fits, and all of them at the size of the conclusion (collect: %s)', (collects) => {
			const audited = new Map<number, number[]>()
			spoiled.encoding = (encoding, size) => ({ ...encoding, known: (inputs) => {
				audited.set(size!, [...audited.get(size!) ?? [], (inputs.rows as readonly unknown[]).length])
				return encoding.known(inputs)
			} })
			const last = sizeOf(proveWithinSize(rows(collects), 'p', { limits })) as number
			const lengths = [...audited.get(last)!].sort()
			expect(last)
				.toBeGreaterThan(Math.max(...lengths))
			expect(new Set(audited.keys()))
				.toEqual(new Set([...lengths, last]))
			for (const length of lengths) {
				expect(audited.get(length))
					.toContain(length)
			}
		})

		it.each([false, true])('stops before the size whose proof does not pass (collect: %s)', (collects) => {
			const last = sizeOf(proveWithinSize(rows(collects), 'p', { limits })) as number
			// 從最後一個大小開始錯、和從一組輸入剛好取滿的大小開始錯。
			for (const wrong of [last, 1]) {
				spoiled.encoding = (encoding, size) => size! >= wrong ? { ...encoding, constraints: [...encoding.constraints, FALSE] } : encoding
				expect(sizeOf(proveWithinSize(rows(collects), 'p', { limits })), String(wrong))
					.toBe(wrong === 1 ? 'none' : wrong - 1)
			}
		})
	})

	describe('of a proof up to a size, in every part of the claim', () => {
		/** 「讀得到值」問兩個問題：先問 `holds`，再問前提。前提只讀 `b`，`holds` 兩份都讀。 */
		const both = () => {
			const list = { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '9', optional: true } } } } as const
			const guarded = (name: string): ExpressionPredicate => ({ op: 'forall', list: name, as: 'r', holds: { op: 'any', args: [{ op: 'not', args: [{ op: 'isPresent', args: [{ field: 'v', of: 'r' }] }] }, compared('gte', { field: 'v', of: 'r' } as never, noun('x'))] } } as never)
			const result = defineExpression({
				nouns: { a: list, b: list, x: amount(0, 9) },
				properties: { q: { assume: guarded('b'), holds: { op: 'all', args: [guarded('a'), guarded('b')] } } },
			})
			if (!result.valid)
				throw new Error(JSON.stringify(result.diagnostics))
			return result.data
		}

		it('checks each of them at the sizes its own inputs just fit', () => {
			const audited = new Map<string, Map<number, number[]>>()
			spoiled.encoding = (encoding, size, predicates) => ({ ...encoding, known: (inputs) => {
				const key = predicates!.join()
				const sizes = audited.get(key) ?? new Map<number, number[]>()
				audited.set(key, sizes)
				sizes.set(size!, [...sizes.get(size!) ?? [], Math.max(...Object.values(inputs)
					.map(value => Array.isArray(value) ? value.length : 0))])
				return encoding.known(inputs)
			} })
			const result = proveWithinSize(both(), { kind: 'given', property: 'q' }, { limits: { maxCases: 2_000 } })
			const last = result.status === 'bounded' ? result.bounded.size : 0
			expect([...audited.keys()])
				.toEqual(['q#holds,q#assume', 'q#assume'])
			for (const [part, sizes] of audited) {
				const lengths = sizes.get(last)!
				expect(last, part)
					.toBeGreaterThan(Math.max(...lengths))
				for (const length of lengths) {
					expect(sizes.get(length), `${part} at ${length}`)
						.toContain(length)
				}
			}
			// 只有後面的問題碰得到的大小也要核對。
			expect(new Set(audited.get('q#assume')!.get(last)))
				.not.toEqual(new Set(audited.get('q#holds,q#assume')!.get(last)))
		})
	})

	it('counts the items of an inner list for each item that holds it', () => {
		const inner = { type: 'list', maxItems: 2, fields: { v: { type: 'integer', min: '0', max: '9' } } }
		const result = defineExpression({
			nouns: { orders: { type: { type: 'list', maxItems: 2, fields: { lines: inner } } } },
			predicates: { p: { predicate: { op: 'forall', list: 'orders', as: 'o', holds: compared('gte', { op: 'count', list: { field: 'lines', of: 'o' } } as never, integer(0)) } } },
		} as never)
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		// 兩張訂單各兩筆：看到 2 筆就放得下，不是 4 筆。
		expect([...auditSizes(goalOf(getCompiled(result.data)!.lowered!.compiled, { kind: 'always', predicate: 'p' }))].sort())
			.toEqual([0, 1, 2])
	})

	it('audits interval proofs by evaluation', async () => {
		const ranges = await import('./ranges')
		const spy = vi.spyOn(ranges, 'rangesOf')
		try {
			spy.mockImplementation((compiled, mode) => {
				const analysis = analyzeRanges(compiled, mode)
				return { ...analysis, predicates: new Map([...analysis.predicates].map(([name, value]) => [name, { ...value, range: { kind: 'boolean', mayBeTrue: true, mayBeFalse: false } }])) }
			})
			expect(proveExpression(define(), 'open'))
				.toMatchObject({ status: 'incomplete', reason: 'unconfirmed', method: 'interval', diagnostics: [{ message: AUDIT_FAILED }] })
		}
		finally {
			spy.mockRestore()
		}
	})
})
