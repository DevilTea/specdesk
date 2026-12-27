// 編譯過的求值器（compiled.ts）和原本的求值器逐一比對：同一份隨機的定義和輸入（evaluations.ts），結果的 JSON 要一字不差，包括求不出值的原因和位置。三值的求值把不知道的值換成型別裡的幾個可能值，用原本的求值器
// 逐一代入當預期值。
import type { OnFallback } from '../../../src/expression/compiled'
import type { Built } from './evaluations'
import type { Random } from './optional-values'
import { evaluateExpression, evaluateExpressionProperty, UNKNOWN_VALUE } from '../../../src/expression/index'
import { compileEvaluationWith, compilePropertyWith } from '../../../src/expression/recorded'
import { broken, countParts, nounTypes, randomCase, randomInputs, randomValue } from './evaluations'

type Written = any

export interface Tally { readonly counts: Map<string, number>, readonly problems: string[] }
export function createTally(): Tally {
	return { counts: new Map(), problems: [] }
}
function add({ counts }: Tally, key: string): void {
	counts.set(key, (counts.get(key) ?? 0) + 1)
}
function differs(tally: Tally, about: string, inputs: unknown, got: unknown, want: unknown): void {
	const [left, right] = [JSON.stringify(got), JSON.stringify(want)]
	if (left !== right)
		tally.problems.push(`${about}\n  inputs ${JSON.stringify(inputs)}\n  got    ${left}\n  want   ${right}`)
}
function outcomes(tally: Tally, result: Written): void {
	if (!result.success)
		return add(tally, `result ${result.diagnostics[0].code}`)
	if (result.outcome)
		return add(tally, `property ${result.outcome}${result.diagnostic ? ` ${result.diagnostic.code}` : ''}`)
	for (const item of [...Object.values<Written>(result.formulas), ...Object.values<Written>(result.predicates)])
		add(tally, item.status === 'failed' ? `item ${item.diagnostic.code}` : `item ${item.status}`)
}

interface Prepared { readonly name: string, readonly original: (inputs: unknown) => Written, readonly compile: (onFallback: OnFallback, unknowns: boolean) => (inputs: unknown) => Written }
function prepared({ handle, formulas, predicates, properties, random }: Built): readonly Prepared[] {
	const some = (names: readonly string[]): readonly string[] => names.filter(() => random.chance(50))
	const requests = [{}, { formulas: some(formulas), predicates: some(predicates), sourceOnly: random.pick([['people'], ['people', 'picks']]) }]
	return [
		...requests.map((request, index): Prepared => ({
			name: `request ${index}`,
			original: inputs => evaluateExpression(handle, inputs, request),
			compile: (onFallback, unknowns) => compileEvaluationWith(handle, request, onFallback, unknowns),
		})),
		...properties.map((name): Prepared => ({
			name,
			original: inputs => evaluateExpressionProperty(handle, name, inputs),
			compile: (onFallback, unknowns) => compilePropertyWith(handle, name, onFallback, unknowns),
		})),
	]
}

/** 一份定義和 `count` 組輸入：編譯過的、三值的（沒有不知道的值）都和原本的相同。每一組求兩次，記下來的東西不能改變結果。 */
export function compareExact(tally: Tally, seed: number, count: number): void {
	const built = randomCase(seed)
	const { definition, random } = built
	for (const kind of ['formulas', 'predicates', 'properties'] as const)
		countParts(definition[kind], tally.counts)
	add(tally, 'definitions')
	const all = prepared(built)
		.map(item => ({ ...item, exact: item.compile(reason => add(tally, `fallback ${reason}`), false), uncertain: item.compile(() => {}, true) }))
	for (let index = 0; index < count; index++) {
		const legal = randomInputs(random)
		const inputs = random.chance(15) ? broken(random, legal) : legal
		for (const { name, original, exact, uncertain } of all) {
			const about = `seed ${seed}, inputs ${index}, ${name}`
			const want = original(inputs)
			outcomes(tally, want)
			add(tally, 'comparisons')
			differs(tally, about, inputs, exact(inputs), want)
			differs(tally, `${about}, again`, inputs, exact(inputs), want)
			differs(tally, `${about}, three values`, inputs, uncertain(inputs), want)
		}
	}
}

/** 一個不知道的地方：在哪裡，和它的型別。 */
interface Hole { readonly path: readonly (string | number)[], readonly type: Written }
function holesOf(type: Written, value: Written, path: readonly (string | number)[]): readonly Hole[] {
	const own = [{ path, type }]
	if (value === null || value === undefined)
		return own
	const fields = (row: Written, at: readonly (string | number)[]): readonly Hole[] => Object.entries<Written>(type.fields)
		.filter(([key]) => Object.hasOwn(row, key))
		.flatMap(([key, field]) => holesOf(field, row[key], [...at, key]))
	if (type.type === 'record')
		return [...own, ...fields(value, path)]
	return type.type === 'list' ? [...own, ...value.flatMap((row: Written, index: number) => fields(row, [...path, index]))] : own
}
/** `value` 是 undefined 時是沒有值：名詞寫 null，欄位省略。 */
function replaced(target: Written, [key, ...rest]: readonly (string | number)[], value: unknown, top = true): Written {
	if (Array.isArray(target))
		return target.map((item, index) => index === key ? replaced(item, rest, value, false) : item)
	if (rest.length > 0)
		return { ...target, [key!]: replaced(target[key!], rest, value, false) }
	const { [key!]: _, ...others } = target
	return value === undefined && !top ? others : { ...target, [key!]: value === undefined ? null : value }
}

/** 已知的每個地方都和 `full` 相同。 */
function agrees(known: Written, full: Written): boolean {
	if (known === UNKNOWN_VALUE)
		return true
	if (typeof known !== 'object' || known === null || typeof full !== 'object' || full === null)
		return known === full
	if (Array.isArray(known))
		return Array.isArray(full) && known.length === full.length && known.every((item, index) => agrees(item, full[index]))
	return [...new Set([...Object.keys(known), ...Object.keys(full)])].every(key => known[key] === UNKNOWN_VALUE || (Object.hasOwn(known, key) && Object.hasOwn(full, key) && agrees(known[key], full[key])))
}

/** 最多代入幾組。代入之後超過求值上限的不比：那是筆數多了，不是語意。 */
const SUBSTITUTIONS = 24

/** 一份定義和 `count` 組有不知道的值的輸入：說得出結果時，代入哪一種可能值都要是同樣的結果；說不知道但代入都相同的只計數。 */
export function compareUncertain(tally: Tally, seed: number, count: number): void {
	const built = randomCase(seed)
	const { random } = built
	const types = nounTypes()
	add(tally, 'definitions')
	const all = prepared(built)
		.map(item => ({ ...item, uncertain: item.compile(() => {}, true) }))
	for (let index = 0; index < count; index++) {
		const legal = randomInputs(random)
		const holes: Hole[] = []
		for (let left = 1 + random.int(3); left > 0; left--) {
			const open = Object.entries(types)
				.flatMap(([name, type]) => holesOf(type, legal[name], [name]))
				.filter(({ path }) => !holes.some(hole => path.every((key, at) => at >= hole.path.length || hole.path[at] === key) || hole.path.every((key, at) => at >= path.length || path[at] === key)))
			holes.push(random.pick(open))
		}
		const inputs = holes.reduce((known, { path }) => replaced(known, path, UNKNOWN_VALUE), legal)
		const candidates = [legal, ...substitutions(random, legal, holes)]
		for (const { name, original, uncertain } of all) {
			const about = `seed ${seed}, inputs ${index}, ${name}, holes ${JSON.stringify(holes.map(({ path }) => path))}`
			const results = candidates.map(original)
				.filter(result => result.success && result.diagnostic?.code !== 'EVALUATION_LIMIT')
			const got = uncertain(inputs)
			if (!got.success) {
				// 超過上限時照實說；其他的一定要有結果。
				if (results.length > 0 && got.diagnostics[0].code !== 'EVALUATION_LIMIT')
					tally.problems.push(`${about}: ${JSON.stringify(got)}`)
				add(tally, `uncertain ${got.diagnostics[0].code}`)
				continue
			}
			if (got.outcome) {
				if (got.followUp && results.some(result => result.followUp && !agrees(got.followUp, result.followUp)))
					tally.problems.push(`${about}, followUp\n  got ${JSON.stringify(got)}\n  one of ${JSON.stringify(results[0])}`)
				// 不合參照完整性的有好幾處時，先報哪一處看得到的才知道。
				const known = ({ outcome, diagnostic }: Written): unknown => outcome === 'discarded' && diagnostic.code === 'INPUT_INVALID' ? { outcome } : { outcome, diagnostic }
				settle(tally, about, got.outcome === 'unknown' ? undefined : known(got), results.map(known), inputs)
				continue
			}
			for (const kind of ['formulas', 'predicates']) {
				for (const [key, item] of Object.entries<Written>(got[kind])) {
					settle(tally, `${about}, ${key}`, item.status === 'unknown' ? undefined : item, results.map(result => result[kind][key])
						.filter(want => want.diagnostic?.code !== 'EVALUATION_LIMIT'), inputs)
				}
			}
		}
	}
}
function* substitutions(random: Random, legal: Written, holes: readonly Hole[]): Generator<Written> {
	const ids = { people: legal.people.map(({ id }: Written) => id), teams: legal.teams.map(({ code }: Written) => code) }
	for (let left = SUBSTITUTIONS; left > 0; left--)
		yield holes.reduce((known, { path, type }) => replaced(known, path, randomValue(random, type, ids)), legal)
}
function settle(tally: Tally, about: string, got: unknown, wanted: readonly unknown[], inputs: unknown): void {
	const kinds = new Set(wanted.map(item => JSON.stringify(item)))
	if (got === undefined)
		return add(tally, kinds.size > 1 ? 'unknown, and it depends' : 'unknown, but every substitution agrees')
	add(tally, 'known')
	const own = JSON.stringify(got)
	for (const want of kinds) {
		if (want !== own)
			tally.problems.push(`${about}\n  inputs ${JSON.stringify(inputs)}\n  got    ${own}\n  want   ${want}`)
	}
}
