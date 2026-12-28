// 編譯過的求值器（compiled.ts）和原本的求值器逐一比對：同一份隨機的定義和輸入（evaluations.ts），結果的 JSON 要一字不差，包括求不出值的原因和位置。三值的求值把不知道的值換成型別裡的幾個可能值，用原本的求值器
// 逐一代入當預期值。
import type { OnFallback } from '../../../src/expression/compiled'
import type { Built } from './evaluations'
import type { Random } from './optional-values'
import { compileUncertainExpressionFollowUp, defineExpression, evaluateExpression, evaluateExpressionProperty, UNKNOWN_VALUE } from '../../../src/expression/index'
import { compileEvaluationWith, compilePropertyWith } from '../../../src/expression/recorded'
import { workProbe } from '../../../src/expression/work-probe'
import { broken, countParts, nounTypes, randomCase, randomInputs, randomValue } from './evaluations'
import * as followed from './followed-records'
import { randomOf } from './optional-values'

type Written = any

/** 比對用的定義和輸入從哪裡來。 */
export interface Source {
	readonly built: (seed: number) => Built
	readonly inputs: (built: Built) => Written
	/** 弄壞一組輸入；沒有時只給合法的。 */
	readonly broken?: (random: Random, inputs: Written) => Written
	/** 另外要求的 `sourceOnly`。 */
	readonly sourceOnly: readonly (readonly string[])[]
	/** 一個型別的隨機的值；`legal` 是那一組輸入，ref 從裡面的識別值挑。 */
	readonly value: (random: Random, type: Written, legal: Written) => Written
	readonly types: (built: Built) => Readonly<Record<string, Written>>
}
/** 每一種運算和型別都有的（evaluations.ts）。 */
export const EVERY_KIND: Source = {
	built: seed => randomCase(seed),
	inputs: ({ random }) => randomInputs(random),
	broken,
	sourceOnly: [['people'], ['people', 'picks']],
	value: (random, type, { people, teams }) => randomValue(random, type, { people: people.map(({ id }: Written) => id), teams: teams.map(({ code }: Written) => code) }),
	types: nounTypes,
}
/** 裡面有集合的 `record`：沿 ref 讀、好幾層量詞、裡面有可以不給的一層（followed-records.ts）。 */
export const FOLLOWED_RECORDS: Source = {
	built: (seed) => {
		const random = randomOf(seed)
		const definition = followed.randomDefinition(seed % 2 === 0 ? 'small' : 'wide', random)
		const defined = defineExpression(definition)
		// 展開成太多節點的，換下一個種子的。
		if (!defined.valid && defined.diagnostics[0]!.code === 'DEFINITION_LIMIT')
			return FOLLOWED_RECORDS.built(seed + 1_000_000)
		if (!defined.valid)
			throw new Error(`${seed} ${JSON.stringify(defined.diagnostics)}`)
		return { definition, handle: defined.data, formulas: Object.keys(definition.formulas!), predicates: Object.keys(definition.predicates!), properties: Object.keys(definition.properties!), rejected: 0, random }
	},
	inputs: ({ definition, random }) => followed.randomInputs(definition.nouns, random),
	sourceOnly: [['links']],
	value: (random, type, { nodes }) => followed.randomValue(random, type, nodes.map(({ id }: Written) => id)),
	types: ({ definition }) => Object.fromEntries(Object.entries(definition.nouns)
		.map(([name, { type }]) => [name, type])),
}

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

interface Prepared { readonly name: string, readonly original: (inputs: unknown) => Written, readonly compile: (onFallback: OnFallback, unknowns: boolean, remember?: boolean) => (inputs: unknown) => Written }
function prepared({ handle, formulas, predicates, properties, random }: Built, source: Source): readonly Prepared[] {
	const some = (names: readonly string[]): readonly string[] => names.filter(() => random.chance(50))
	const requests = [{}, { formulas: some(formulas), predicates: some(predicates), sourceOnly: random.pick(source.sourceOnly) }]
	return [
		...requests.map((request, index): Prepared => ({
			name: `request ${index}`,
			original: inputs => evaluateExpression(handle, inputs, request),
			compile: (onFallback, unknowns, remember = false) => compileEvaluationWith(handle, { ...request, remember }, onFallback, unknowns),
		})),
		...properties.map((name): Prepared => ({
			name,
			original: inputs => evaluateExpressionProperty(handle, name, inputs),
			compile: (onFallback, unknowns, remember = false) => compilePropertyWith(handle, name, { remember }, onFallback, unknowns),
		})),
	]
}

/** 求一次，連同用掉的工作量：來源輸入的，和第二組輸入的。 */
function measured<T>(run: () => T): { readonly result: T, readonly work: readonly [number, number] } {
	const states: { readonly work: number }[] = []
	workProbe.current = { started: state => void states.push(state) }
	try {
		const result = run()
		// 原本的求值器求 `holds` 之前把狀態抄一份接著算，第二組輸入的在最後；編譯過的不抄。
		const [source = 0, ...rest] = states.map(({ work }) => work)
		return { result, work: rest.length === 2 ? [Math.max(source, rest[0]!), rest[1]!] : [source, rest[0] ?? 0] }
	}
	finally {
		workProbe.current = undefined
	}
}

/**
 * 同一組輸入，編譯過的和原本的結果相同；沒有退回時，它算的工作量也不能比原本的少：少了就會漏看上限，而上限大的時候只看結果看不出來。
 */
function compareOnce(tally: Tally, about: string, inputs: unknown, original: (inputs: unknown) => Written, compiled: (onFallback: OnFallback) => (inputs: unknown) => Written): readonly [number, number] {
	const want = measured(() => original(inputs))
	let native = true
	const run = compiled((reason) => {
		native = false
		add(tally, `fallback ${reason}`)
	})
	const got = measured(() => run(inputs))
	outcomes(tally, want.result)
	add(tally, 'comparisons')
	differs(tally, about, inputs, got.result, want.result)
	if (native) {
		add(tally, 'work compared')
		if (got.work.some((work, index) => work < want.work[index]!))
			tally.problems.push(`${about}: the compiled work ${got.work} is less than ${want.work}\n  inputs ${JSON.stringify(inputs)}`)
	}
	return got.work
}

/** 一份定義和 `count` 組輸入：編譯過的（記住和不記住輸入值的）、三值的（沒有不知道的值）都和原本的相同。每一組求兩次，記下來的東西不能改變結果。 */
export function compareExact(tally: Tally, seed: number, count: number, source: Source = EVERY_KIND): void {
	const built = source.built(seed)
	const { definition, random } = built
	for (const kind of ['formulas', 'predicates', 'properties'] as const)
		countParts(definition[kind], tally.counts)
	add(tally, 'definitions')
	const all = prepared(built, source)
		.map((item) => {
			let fallback: OnFallback = () => {}
			const exact = item.compile(reason => fallback(reason), false)
			return { ...item, exact, listen: (onFallback: OnFallback) => {
				fallback = onFallback
				return exact
			}, remembering: item.compile(() => {}, false, true), uncertain: item.compile(() => {}, true) }
		})
	for (let index = 0; index < count; index++) {
		const legal = source.inputs(built)
		const inputs = source.broken && random.chance(15) ? source.broken(random, legal) : legal
		for (const { name, original, exact, listen, remembering, uncertain } of all) {
			const about = `seed ${seed}, inputs ${index}, ${name}`
			compareOnce(tally, about, inputs, original, listen)
			listen(() => {})
			const want = original(inputs)
			differs(tally, `${about}, again`, inputs, exact(inputs), want)
			differs(tally, `${about}, remembering`, inputs, remembering(inputs), want)
			differs(tally, `${about}, remembering again`, inputs, remembering(inputs), want)
			differs(tally, `${about}, three values`, inputs, uncertain(inputs), want)
		}
	}
}

/** 上限剛好在用完的邊上：`count` 組輸入，每組把 `maxWork` 調成原本的用量、編譯過的用量和它們之間、以下的幾個數，再比一次。 */
export function compareLimits(tally: Tally, seed: number, count: number, source: Source = EVERY_KIND): void {
	const built = source.built(seed)
	const { definition, random } = built
	add(tally, 'definitions')
	for (let index = 0; index < count; index++) {
		const inputs = source.inputs(built)
		const { original, compile } = random.pick(prepared(built, source))
		const used = [measured(() => original(inputs)).work, measured(() => compile(() => {}, false)(inputs)).work].flat()
			.filter(work => work > 0)
		if (used.length === 0)
			continue
		const [least, most] = [Math.min(...used), Math.max(...used)]
		for (const maxWork of new Set([...used, ...used.map(work => work - 1), least + random.int(most - least + 1), 1 + random.int(most)])) {
			if (maxWork < 1)
				continue
			const limited = defineExpression(definition, { limits: { maxWork } })
			if (!limited.valid)
				throw new Error(JSON.stringify(limited.diagnostics))
			for (const item of prepared({ ...built, handle: limited.data }, source))
				compareOnce(tally, `seed ${seed}, inputs ${index}, maxWork ${maxWork}, ${item.name}`, inputs, item.original, onFallback => item.compile(onFallback, false))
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
export function compareUncertain(tally: Tally, seed: number, count: number, source: Source = EVERY_KIND): void {
	const built = source.built(seed)
	const { random } = built
	const types = source.types(built)
	add(tally, 'definitions')
	const all = prepared(built, source)
		.map(item => ({ ...item, uncertain: item.compile(() => {}, true) }))
	for (let index = 0; index < count; index++) {
		const legal = source.inputs(built)
		const holes: Hole[] = []
		for (let left = 1 + random.int(3); left > 0; left--) {
			const open = Object.entries(types)
				.flatMap(([name, type]) => holesOf(type, legal[name], [name]))
				.filter(({ path }) => !holes.some(hole => path.every((key, at) => at >= hole.path.length || hole.path[at] === key) || hole.path.every((key, at) => at >= path.length || path[at] === key)))
			holes.push(random.pick(open))
		}
		const inputs = holes.reduce((known, { path }) => replaced(known, path, UNKNOWN_VALUE), legal)
		const candidates = [legal, ...substitutions(source, random, legal, holes)]
		for (const property of Object.keys(built.definition.properties ?? {}))
			compareFollowUp(tally, `seed ${seed}, inputs ${index}, followUp of ${property}`, built, property, inputs, candidates)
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
/** 每個名詞各自的答案：有一種代入的方法算得出第二組輸入時，每個名詞都不能說不合型別，知道的地方要相同；代入之後不合型別的，照那一組再問一次時一定有一個名詞不合。 */
function compareFollowUp(tally: Tally, about: string, { handle }: Built, property: string, inputs: Written, candidates: readonly Written[]): void {
	const run = compileUncertainExpressionFollowUp(handle, property) as (inputs: Written) => Written
	const got = run(inputs)
	for (const candidate of candidates) {
		const want = evaluateExpressionProperty(handle, property, candidate) as Written
		const own = run(candidate)
		if (want.followUp && ['holds', 'violated'].includes(want.outcome)) {
			for (const [answer, exact] of [[got, false], [own, true]] as const) {
				if (!answer.success)
					continue
				add(tally, 'followUp known')
				for (const [noun, next] of Object.entries<Written>(answer.nouns)) {
					if (next.status !== 'value' || (exact ? JSON.stringify(next) !== JSON.stringify({ status: 'value', value: want.followUp[noun] }) : !agrees({ [noun]: next.value }, { [noun]: want.followUp[noun] })))
						tally.problems.push(`${about}, ${noun}\n  inputs ${JSON.stringify(exact ? candidate : inputs)}\n  got ${JSON.stringify(next)}\n  want ${JSON.stringify(want.followUp[noun])}`)
				}
			}
		}
		if (want.outcome === 'discarded' && want.diagnostic.code === 'INPUT_OUT_OF_RANGE' && own.success) {
			add(tally, 'followUp outside')
			if (!Object.values<Written>(own.nouns)
				.some(next => next.status === 'outside')) {
				tally.problems.push(`${about}\n  inputs ${JSON.stringify(candidate)}\n  got ${JSON.stringify(own)}\n  want ${JSON.stringify(want)}`)
			}
		}
	}
}
function* substitutions(source: Source, random: Random, legal: Written, holes: readonly Hole[]): Generator<Written> {
	for (let left = SUBSTITUTIONS; left > 0; left--)
		yield holes.reduce((known, { path, type }) => replaced(known, path, source.value(random, type, legal)), legal)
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
