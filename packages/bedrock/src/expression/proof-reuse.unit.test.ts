// 同一份定義上找過和核對過的會沿用（proof.ts 的 `Known`）：沿用的結果、回報的預算都要和在新編譯的定義上從頭做相同，問的順序也不影響。
import type { UsedBudget } from '../core/linear-integer'
import type { ExpressionClaim, ExpressionProofLimits } from './proof'
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineExpression, getCompiled } from './definition'
import { checkExpression } from './index'
import { encodeExpression } from './linear'
import { DEFAULT_EXPRESSION_PROOF_LIMITS, goalsOf, proveExpression, readClaim, solveGoal } from './proof'
import { auditProof } from './proof-audit'

/** 只看呼叫：翻了幾次編碼、核對了幾次。 */
vi.mock('./linear', async (importOriginal) => {
	const original = await importOriginal<typeof import('./linear')>()
	return { ...original, encodeExpression: vi.fn(original.encodeExpression) }
})
vi.mock('./proof-audit', async (importOriginal) => {
	const original = await importOriginal<typeof import('./proof-audit')>()
	return { ...original, auditProof: vi.fn(original.auditProof) }
})

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const is = (op: 'eq' | 'lt' | 'lte' | 'gt' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const highest = (direction: 'asc' | 'desc'): ExpressionNode => ({ op: 'coalesce', args: [{ op: 'collect', list: 'rows', as: 'r', first: true, orderBy: [{ by: { field: 'v', of: 'r' }, direction }], of: { field: 'v', of: 'r' } }, int('0')] })
const over = (limit: string): ExpressionNode => ({ op: 'count', list: 'rows', where: is('gt', { field: 'v' }, int(limit)) })

const amount = { type: { type: 'integer' as const, min: '0', max: '9' } }
const DEFINITION: ExpressionDefinition = {
	nouns: {
		x: amount,
		y: amount,
		z: { type: { ...amount.type, optional: true } },
		rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '9' }, w: { type: 'integer', min: '0', max: '9', optional: true } } } },
		few: { type: { type: 'list', maxItems: 3, fields: { v: { type: 'integer', min: '0', max: '9' } } } },
	},
	formulas: {
		share: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('x'), noun('y')], scale: 0, rounding: 'floor' } },
		larger: { type: { type: 'integer', max: '9' }, expression: { op: 'max', args: [noun('x'), noun('y')] } },
	},
	predicates: {
		// 求值會失敗的原因各不相同：除以 0、沒有給的值、並列；最後兩個不會失敗。
		divides: { predicate: is('gte', { formula: 'share' }, int('0')) },
		absent: { predicate: is('gte', noun('z'), int('0')) },
		both: { predicate: { op: 'any', args: [is('gte', noun('z'), int('5')), is('gte', { formula: 'share' }, int('1'))] } },
		tied: { predicate: is('gte', { op: 'coalesce', args: [{ op: 'collect', list: 'few', as: 'r', first: true, orderBy: [{ by: { op: 'min', args: [{ field: 'v', of: 'r' }, int('4')] }, direction: 'asc' }], of: { field: 'v', of: 'r' } }, int('0')] }, int('0')) },
		sure: { predicate: is('gte', { formula: 'larger' }, noun('x')) },
		fewer: { predicate: is('lte', over('5'), over('2')) },
		most: { predicate: is('lt', over('5'), int('3')) },
		sorted: { predicate: is('gte', highest('desc'), highest('asc')) },
		given: { predicate: { op: 'forall', list: 'rows', holds: is('gte', { field: 'w' }, int('0')) } },
	},
	properties: {
		grows: { followUp: { x: { op: 'min', args: [{ op: 'add', args: [noun('x'), int('1')] }, int('9')] } }, holds: is('gte', { formula: 'larger', run: 'followUp' }, { formula: 'larger' }) },
	},
}
function define() {
	const result = defineExpression(DEFINITION)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

/** 由大到小：第一次問小的時候，已經有大的可以沿用（倒過來的順序由倒著問的那一輪涵蓋）。 */
const LIMITS: readonly Partial<ExpressionProofLimits>[] = [{}, { maxSize: 20 }, { maxVariables: 3 }, { maxNodes: 2 }, { maxWork: 20_000 }, { maxWork: 300 }, { maxWork: 0 }, { maxCases: 40 }, { maxCases: 3 }, { maxCases: 0 }]
const limitsOf = (limits: Partial<ExpressionProofLimits>): ExpressionProofLimits => ({ ...DEFAULT_EXPRESSION_PROOF_LIMITS, ...limits })

describe('what one definition reuses', () => {
	afterEach(() => {
		vi.mocked(encodeExpression)
			.mockClear()
		vi.mocked(auditProof)
			.mockClear()
	})

	it('gives the same answer and reports the same budget as starting over, whatever was asked before', () => {
		const claims: readonly ExpressionClaim[] = [
			...['divides', 'absent', 'sure', 'fewer', 'most', 'sorted'].flatMap((predicate): ExpressionClaim[] => [{ kind: 'always', predicate }, { kind: 'defined', predicate }]),
			{ kind: 'range', formula: 'larger' },
			{ kind: 'property', property: 'grows' },
			{ kind: 'vacuous', property: 'grows' },
		]
		const seen = new Set<string>()
		const ask = (handle: ReturnType<typeof define>, claim: ExpressionClaim, limits: Partial<ExpressionProofLimits>, size: number | undefined, later: boolean) => {
			const compiled = getCompiled(handle)!
			const target = readClaim(compiled, claim)
			if ('code' in target)
				throw new Error(target.message)
			return goalsOf(compiled, target)
				.map((goal) => {
					const used: UsedBudget[] = []
					const audits: (() => boolean)[] = []
					const result = solveGoal(goal, limitsOf(limits), size, budget => void used.push(budget), later ? audit => void audits.push(audit) : undefined)
					seen.add(result.status === 'incomplete' ? result.reason : result.status)
					return { result, used, audits: audits.map(audit => audit()) }
				})
		}
		// 一份定義照順序問（預算由大到小），另一份倒過來問（由小到大）；同一份再倒著問一次，全部都已經問過。
		const questions = claims.flatMap(claim => LIMITS.flatMap(limits => ([[undefined, false], [2, false], [2, true]] as const)
			.map(([size, later]) => [claim, limits, size, later] as const)))
		const answers = new Map(questions.map(question => [question, ask(define(), ...question)]))
		const backwards = [...questions].reverse()
		for (const order of [[...questions, ...backwards], backwards]) {
			const shared = define()
			for (const question of order) {
				expect(ask(shared, ...question), JSON.stringify(question))
					.toEqual(answers.get(question))
			}
		}
		expect(seen)
			.toEqual(new Set(['proved', 'candidate', 'budget', 'unbounded-list', 'nonlinear']))
	}, 60_000)

	it('gives every kind of question about failures its own answer on a shared definition', () => {
		const shared = define()
		const kinds = ['defined', 'given', 'settled'] as const
		const answers = new Set<string>()
		for (const predicate of Object.keys(DEFINITION.predicates!)) {
			for (const kind of [...kinds, ...[...kinds].reverse()]) {
				const claim = { kind, predicate } as ExpressionClaim
				const result = checkExpression(shared, claim, { limits: { maxWork: 200_000 } })
				expect(result, `${kind} ${predicate}`)
					.toEqual(checkExpression(define(), claim, { limits: { maxWork: 200_000 } }))
				answers.add(`${kind} ${result.status}`)
			}
		}
		// 同一個問題找到的輸入，對不同的主張不一定都是反例。
		expect(answers)
			.toEqual(new Set(kinds.flatMap(kind => [`${kind} proved`, `${kind} counterexample`, ...(kind === 'defined' ? [] : [`${kind} sampled`])])))
	}, 60_000)

	it('keeps the wider ways of asking about texts apart from the first one', () => {
		// text 公式可能放不進宣告的型別，預算又用完時，另外用幾種比較寬的寫法找（只看主張、只看前提、不寫長度的限制），每一種各記各的。
		const text = (value: string): ExpressionNode => ({ literal: { type: 'text', value } })
		const label = { type: { type: 'text' as const, maxLength: 40 } }
		const short = { type: 'text' as const, maxLength: 3 }
		const texts = () => {
			const result = defineExpression({
				nouns: { a: label, b: label, x: amount, y: amount },
				formulas: {
					first: { type: short, expression: { op: 'if', condition: is('gt', noun('x'), noun('y')), then: noun('a'), else: text('no') } },
					second: { type: short, expression: { op: 'if', condition: is('lt', noun('x'), int('4')), then: noun('b'), else: { formula: 'first' } } },
				},
				predicates: {
					same: { predicate: is('eq', { formula: 'first' }, { formula: 'second' }) },
					// 沒有前提也成立。
					plain: { predicate: { op: 'any', args: [is('gte', { op: 'max', args: [noun('x'), noun('y')] }, noun('x')), is('eq', { formula: 'second' }, text('no'))] } },
					never: { predicate: { op: 'all', args: [is('eq', { formula: 'first' }, text('no')), is('gt', noun('x'), noun('y')), is('eq', noun('a'), text('yes'))] } },
				},
			})
			if (!result.valid)
				throw new Error(JSON.stringify(result.diagnostics))
			return result.data
		}
		const names = ['same', 'plain', 'never']
		const claims = names.flatMap(predicate => (['always', 'never', 'defined'] as const).flatMap(kind => [undefined, ...names].map(assume => ({ kind, predicate, ...(assume ? { assume } : {}) }) as ExpressionClaim)))
		const works = [20_000, 3_000, 1_000, 600, 400, 250, 150, 100, 60, 30, 0]
		const questions = claims.flatMap(claim => works.map(maxWork => [claim, { limits: { maxWork } }] as const))
		const searches = new Set<number>()
		const answers = new Map(questions.map((question) => {
			vi.mocked(encodeExpression)
				.mockClear()
			const answer = proveExpression(texts(), ...question)
			searches.add(vi.mocked(encodeExpression).mock.calls.length)
			return [question, answer]
		}))
		for (const order of [questions, [...questions].reverse()]) {
			const shared = texts()
			for (const question of order) {
				expect(proveExpression(shared, ...question), JSON.stringify(question))
					.toEqual(answers.get(question))
			}
		}
		// 四種寫法都找過：原本的、不寫長度的、只看主張、只看前提。
		expect(Math.max(...searches))
			.toBe(4)
	}, 60_000)

	it('gives out copies, so changing an answer does not change the next one', () => {
		const result = defineExpression({
			nouns: { x: amount, y: amount, few: DEFINITION.nouns.few! },
			predicates: {
				low: { predicate: is('lt', noun('x'), int('5')) },
				short: { predicate: is('lt', { op: 'count', list: 'few' }, int('2')) },
				product: { predicate: is('lt', { op: 'mul', args: [noun('x'), noun('y')] }, int('50')) },
			},
		})
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		const ask = (predicate: string) => proveExpression(result.data, { kind: 'always', predicate })
		const changed = (predicate: string, status: string, change: (answer: any) => void) => {
			const answer = ask(predicate)
			const before = structuredClone(answer)
			expect(before.status)
				.toBe(status)
			change(answer)
			expect(ask(predicate))
				.toEqual(before)
		}
		changed('low', 'counterexample', answer => void (answer.inputs.x = '1'))
		changed('short', 'counterexample', answer => void (answer.inputs.few.length = 0))
		changed('product', 'incomplete', answer => void answer.diagnostics[0].path.push('changed'))
	})

	it('does not search or audit again for the same question', () => {
		const handle = define()
		const claim: ExpressionClaim = { kind: 'property', property: 'grows' }
		const asked = () => [vi.mocked(encodeExpression).mock.calls.length, vi.mocked(auditProof).mock.calls.length]
		expect(proveExpression(handle, claim).status)
			.toBe('proved')
		const before = asked()
		expect(proveExpression(handle, claim).status)
			.toBe('proved')
		// 用掉的預算放得下時，換一份預算也一樣。
		expect(proveExpression(handle, claim, { limits: { maxWork: 1_000_000 } }).status)
			.toBe('proved')
		expect(asked())
			.toEqual(before)
		// 放不下的時候不能沿用。
		expect(proveExpression(handle, claim, { limits: { maxWork: 0 } }))
			.toMatchObject({ status: 'incomplete', reason: 'budget' })
		expect(asked()[0])
			.toBe(before[0]! + 1)
	})
})
