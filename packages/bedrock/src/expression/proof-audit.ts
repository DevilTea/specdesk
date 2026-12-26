import type { UsedBudget } from '../core/linear-integer'
// 證明的核對：主張證出來之後，拿幾組合法的輸入回頭檢查。
//
// 線性編碼的輔助變數有上下界和定義。寫錯時（界放不下它的值、佔位的值不在值域裡），限制會排除一部分甚至全部的合法輸入，剩下的裡面找不到反例，什麼主張都會
// 「證得出來」。只確認限制有解不夠：只排除一部分輸入時還是有解。所以每一組輸入檢查兩件事：
// 1. 名詞的變數定成這組輸入，編碼的限制（不含前提和主張的否定）要有解。
// 2. 用求值器跑，這組輸入不能是主張的反例。這一項不看編碼，區間分析證出來的也檢查。
// 任何一項不過都是這個套件的錯，不是定義或主張的錯；呼叫端不能把它當成證明。
//
// 這是抽查，不是證明編碼正確：沒抽到的輸入被排除時看不出來。輸入照定義的內容產生，同樣的定義和主張每次都一樣。
import type { CompiledExpression } from './definition'
import type { Encoding } from './linear'
import type { Goal } from './proof'
import type { ExpressionInputs } from './types'
import { conjunction, satisfiableWith } from '../core/linear-integer'
import { evaluateCompiled } from './evaluation'
import { groupedByOwner, listType, OWNER } from './lists'
import { spend } from './pattern'
import { generator, inputsOf, repairedSamples, samplesOf, spaceOf, stable } from './samples'

/** 對不上時的說明：不是定義的錯。 */
export const AUDIT_FAILED = 'The proof contradicts an input that the evaluator accepts; this is a defect in the proof layer, not in the definition'

/** 核對幾組輸入：角落（兩端、空的和取滿的 list、可以沒有值的全部沒有值，最多 7 組）和隨機的。 */
const AUDITED_INPUTS = 10
/** 一組輸入代進限制之後剩下的問題最多解多久；名詞都定下來之後幾乎沒有東西要拆，用完時這一組不算數，至少要有一組確定有解。 */
const AUDIT_BUDGET = { nodes: 1_000, cases: 1_000, work: 200_000 }
/** 照位置比兩份清單的，每一組位置都有自己的限制，`collect` 每一層排序都有；名詞定下來之後要推的也多：一組最多用這麼多工作量，每一組合起來也有上限，而且算進主張的預算。 */
const PAIRED_AUDIT_WORK = { input: 1_000_000, total: 2_000_000 }
/** 這些主張（{@link Encoding} 的 `costly`）的每一組都用完預算時的說明：沒有核對到，不是對不上。 */
export const AUDIT_UNFINISHED = 'The proof could not be checked against the inputs that the evaluator accepts within its budget'
/** 用求值器核對一個主張時最多比對幾步樣式。 */
const AUDIT_STEPS = 1_000_000

const drawn = new WeakMap<CompiledExpression, Map<string, readonly ExpressionInputs[]>>()

/** 這些名詞的幾組合法輸入；同一份定義的主張共用。 */
function auditInputs(compiled: CompiledExpression, nouns: readonly string[]): readonly ExpressionInputs[] {
	const known = drawn.get(compiled) ?? new Map<string, readonly ExpressionInputs[]>()
	drawn.set(compiled, known)
	const key = JSON.stringify(nouns)
	let found = known.get(key)
	if (!found) {
		const space = spaceOf(compiled, nouns, [])
		const samples = repairedSamples(space, samplesOf(space, generator(stable(compiled.definition)), 0))
		found = Array.from({ length: AUDITED_INPUTS }, () => inputsOf(space, samples.next().value!))
		known.set(key, found)
	}
	return found
}

/** 主張和前提用到的名詞。 */
function nounsOf({ compiled, formula, predicate, assume, require }: Goal): readonly string[] {
	const { formulas, predicates } = compiled.dependencies
	return [...new Set([
		...[...require, ...(formula === undefined ? [] : [formula])].flatMap(name => formulas[name]!.transitiveNouns),
		...[...assume, ...(predicate === undefined ? [] : [predicate])].flatMap(name => predicates[name]!.transitiveNouns),
	])].sort()
}

/** 求值器說這組輸入是反例。超過求值上限的不算。第二次求值沿著指不到任何一筆的 ref 讀的主張（求值時那組輸入不算）在解之前就是 `unsupported`，不會走到 `defined`。 */
function refutes(goal: Goal, inputs: ExpressionInputs): boolean {
	const result = evaluateCompiled(goal.compiled, inputs, {
		formulas: [...goal.require, ...(goal.formula === undefined ? [] : [goal.formula])],
		predicates: [...goal.assume, ...(goal.predicate === undefined ? [] : [goal.predicate])],
	})
	if (!result.success)
		return false
	if (goal.require.some(name => result.formulas[name]!.status === 'failed'))
		return false
	if (goal.assume.some((name) => {
		const item = result.predicates[name]!
		return item.status === 'failed' || !item.value
	})) {
		return false
	}
	const item = goal.formula === undefined ? result.predicates[goal.predicate!]! : result.formulas[goal.formula]!
	if (item.status === 'value')
		return (goal.kind === 'always' && item.value === false) || (goal.kind === 'never' && item.value === true)
	const { code, path } = item.diagnostic
	return goal.kind === 'range'
		? code === 'RESULT_OUT_OF_RANGE' && path.length === 2 && path[1] === goal.formula
		: goal.kind === 'defined' && code !== 'EVALUATION_LIMIT'
}

/**
 * 預算不夠每一組都核對時的順序：最小的一定做得完，再來是最大的（取滿時才看得出來的錯），其他的由小到大，做得完的組數最多。最大的一組最多用掉合計的一半，後面的還有得用。
 */
function smallestFirst(samples: readonly ExpressionInputs[]): readonly ExpressionInputs[] {
	const [first, ...others] = samples.map(inputs => ({ inputs, size: JSON.stringify(inputs).length }))
		.sort((a, b) => a.size - b.size)
		.map(item => item.inputs)
	const last = others.pop()
	return [...(first ? [first] : []), ...(last ? [last] : []), ...others]
}

/** 限定大小時，這組輸入要看到幾筆才放得下：每一份 list（接成一份的清單照每一份分開算）裡最多的筆數。 */
function sizeOf({ compiled }: Goal, inputs: ExpressionInputs): number {
	return Math.max(0, ...Object.entries(inputs)
		.map(([name, value]) => {
			const type = listType(compiled.definition, name)
			if (!type)
				return 0
			const items = value as readonly Readonly<Record<string, unknown>>[]
			return type.inside
				? Math.max(0, ...[...groupedByOwner(items, item => Number(item[OWNER]))
						.values()].map(own => own.length))
				: items.length
		}))
}

/** 核對的每一組輸入剛好放得下的大小：在這個大小，那組輸入有一份 list 是取滿的，取滿時才看得出來的錯要在這裡核對。 */
export function auditSizes(goal: Goal): ReadonlySet<number> {
	return new Set(auditInputs(goal.compiled, nounsOf(goal))
		.map(inputs => sizeOf(goal, inputs)))
}

/** 證出來的主張過不過得了核對。`encoding` 是證它用的編碼，用區間分析證出來的沒有；`size` 是限定大小的證明看到幾筆。`shared` 是主張剩下的工作量和記下用掉多少的地方，`costly` 的才用。 */
export function auditProof(goal: Goal, encoding?: Encoding, size?: number, shared?: { readonly work: number, readonly used?: (budget: UsedBudget) => void }): boolean | 'unfinished' {
	// 限定大小的證明只看筆數在範圍裡的輸入；空的 list 一定有，所以不會一組都沒有。
	const samples = auditInputs(goal.compiled, nounsOf(goal))
		.filter(inputs => size === undefined || sizeOf(goal, inputs) <= size)
	const steps = { left: AUDIT_STEPS }
	if (samples.some(inputs => spend(steps, () => refutes(goal, inputs)) === true))
		return false
	if (!encoding)
		return true
	const constraints = conjunction(encoding.constraints)
	if (encoding.costly) {
		let left = Math.min(PAIRED_AUDIT_WORK.total, shared?.work ?? PAIRED_AUDIT_WORK.total)
		let solved = false
		for (const inputs of smallestFirst(samples)) {
			if (left <= 0)
				break
			const status = satisfiableWith(encoding.variables, constraints, encoding.known(inputs), { ...AUDIT_BUDGET, work: Math.min(PAIRED_AUDIT_WORK.input, left) }, (budget) => {
				left -= budget.work
				shared?.used?.(budget)
			})
			if (status === 'unsat')
				return false
			solved ||= status === 'sat'
		}
		return solved || 'unfinished'
	}
	// 不同的輸入換成變數的值之後可能一樣，問一次就好。
	const asked = new Map(samples.map((inputs) => {
		const known = encoding.known(inputs)
		return [[...known].map(([variable, value]) => `${variable}:${value}`)
			.join(), known]
	}))
	const statuses = [...asked.values()].map(known => satisfiableWith(encoding.variables, constraints, known, AUDIT_BUDGET))
	return !statuses.includes('unsat') && statuses.includes('sat')
}
