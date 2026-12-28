import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import { isUuidV7 } from '../../domain/uuid-v7'
import { compareDecimals, isDecimalString, NO_VALUE, type StoredInput } from './decision-table'
import type { LifecycleDomainResolver } from './decision-table-check'
import { alwaysHolds, conditionDefined, definedSource } from './definedness'
import { definitionGraph } from './definition-graph'
import { nounsReadBy, statesReadBy } from './examples-check'
import { closureOf, formulaValueType, prepareEvaluation, prepareStateCondition, type PreparedEvaluation, type StateVariable } from './expression-compile'
import { walkPredicate, type ExpressionReference } from './expression-format'
import { worldOutputs, type ExpressionWorld } from './expression-world'
import { lifecycleElementIdOfName } from './lifecycle-elements'
import type { LifecycleStateRef } from './lifecycle-model'
import { outputFacts, sameMember, undecidedIn } from './output-facts'
import { outputName } from './output-reads'
import { allOf, anyOf, FALSE, notOf, TRUE } from './stored-conditions'

/**
 * 讀一份 Lifecycle 狀態的 Predicate、公式、決策表輸出或由定義算出的名詞，在那份 Lifecycle 的某個快照上是什麼（D503 (3)、D405）。guard 抽象和例子列的路徑用：
 * 操作的條件可以讀不會被它改到的 member，那個 member 會被別的事件改，所以這些值在一條路徑上會跟著狀態變，不能當成整條路徑不變的一個值。
 *
 * 結果有三種：
 * - `value`：狀態就決定了值。
 * - `condition`：狀態代進去之後剩下的條件（存放格式的 Predicate，不再讀這份 Lifecycle），例如「同步沒有衝突，而且核准數至少 2」在沒有衝突的狀態剩下「核准數至少 2」。
 *   剩下的條件讀的是名詞，照 D405 在整條路徑上不變。
 * - `unknown`：寫不出來（例如決策表同時用狀態和名詞算出一個數），或在這個狀態求不出值。用的一方要說沒有查完，不能猜；只有 guard 抽象在來源還讀操作的參數時可以投影掉（11 §7.4），那只會放寬。
 *
 * `doubt`：正式求值可能求不出值的原因。它只會讓「成立」「不成立」變成求不出：
 * - 前面的部分求不出值就整條求不出，不會看到後面決定結果的那一部分；這裡沒有求前面的，又證不出它一定有值。
 * - 讀到的決策表輸出在這個狀態沒有答案，或不一定有：不管它排在哪裡、用不用得到，整個都求不出（`output-facts.ts` 的 `undecidedIn`），和一般的運算式不同。
 *
 * `doubtOn`：那些部分求得出值的條件；讀到操作的參數時，每次呼叫不一樣。
 */
export type SourceAtState = Readonly<({ status: 'value'; value: StoredInput } | { status: 'condition'; condition: unknown }) & { doubt?: string; doubtOn?: readonly unknown[] } | { status: 'unknown'; reason: string }>

export type StatefulSource = Readonly<{ kind: 'noun' | 'formula' | 'predicate' | 'output'; target: string }>

const startOf = ({ kind, target }: StatefulSource) => ({ kind: kind === 'noun' || kind === 'output' ? kind : 'definition' as const, id: target })

/** 在這個狀態一定求不出值（例如除以零）。和「寫不出來」（undefined）不同：前面都成立（`any` 是都不成立）時，整條也求不出。 */
const FAILS = Symbol('has no value in this state')
/** 沒有值（D498 (1)）。 */
const isAbsent = (value: unknown) => isRecord(value) && value.absent === true
const isLiteral = (value: unknown) => isRecord(value) && isRecord(value.literal)
/** 代進狀態之後可以往裡面看的運算；其他的（逐筆的運算、沿 ref 讀）不看。 */
const OPERATIONS: readonly unknown[] = Object.freeze(['add', 'sub', 'mul', 'div', 'round', 'min', 'max'])

/** 這個來源讀不讀這份 Lifecycle 的狀態（沿定義、輸出讀到也算）。 */
export const readsStateOf = (world: ExpressionWorld, source: StatefulSource, lifecycleId: string): boolean => statesReadBy(world, startOf(source)).some(state => state.lifecycleId === lifecycleId)

/** 一個條件（存放格式的 Predicate）直接的引用。 */
export function referencesIn(condition: unknown): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	walkPredicate(condition, '', { definition: '', references })
	return references
}

const sourceOf = (reference: ExpressionReference): StatefulSource | undefined => {
	switch (reference.kind) {
		case 'noun':
		case 'list': return { kind: 'noun', target: reference.target }
		case 'formula':
		case 'predicate':
		case 'output': return { kind: reference.kind, target: reference.target }
		default: return undefined
	}
}

/** 一個條件讀到的名詞（遞移）；有讀不出來的引用時是 undefined。 */
export function nounsInCondition(world: ExpressionWorld, condition: unknown): ReadonlySet<string> | undefined {
	const closure = closureOf(world, [], referencesIn(condition))
	if (closure.problems.length > 0) return undefined
	const found = new Set(closure.substituted.keys())
	for (const start of [...[...closure.nouns].filter(noun => !closure.typeOnly.has(noun)).map(id => ({ kind: 'noun' as const, id })), ...[...closure.outputs].map(id => ({ kind: 'output' as const, id }))]) {
		const nouns = nounsReadBy(world, start)
		if (!nouns) return undefined
		for (const noun of nouns) found.add(noun)
	}
	return found
}

/** `lifecycles` 解析決策表的欄。每個來源在同一組狀態上的結果由呼叫端記。 */
export async function sourceAtState(world: ExpressionWorld, source: StatefulSource, lifecycleId: string, states: readonly LifecycleStateRef[], lifecycles: LifecycleDomainResolver): Promise<SourceAtState> {
	const unknown = (reason: string): SourceAtState => ({ status: 'unknown', reason })
	const nameOf = ({ kind, target }: StatefulSource) => kind === 'output' ? `the output ${outputName(world, target)}` : `the ${kind} ${world.keyOf(target) ?? target}`
	/** 正在代換的定義和輸出：循環（B 級，由依賴圖報）上沒有值。 */
	const visiting = new Set<string>()
	let blocked: string | undefined
	let doubt: Readonly<{ why: string; on: readonly unknown[] }> | undefined
	const block = (reason: string): undefined => {
		blocked ??= reason
		return undefined
	}
	const readsState = (condition: unknown) => referencesIn(condition).some((reference) => {
		if (reference.kind === 'state') return reference.target === lifecycleId
		const inner = sourceOf(reference)
		return inner !== undefined && readsStateOf(world, inner, lifecycleId)
	})

	/** 求值的輸入：每個讀到的狀態。讀到別的 Lifecycle、或這時沒有那個 member 時是 undefined。 */
	const stateInputs = (variables: ReadonlyMap<string, StateVariable>): Readonly<Record<string, unknown>> | undefined => {
		const inputs: Record<string, unknown> = {}
		for (const variable of variables.values()) {
			const state = variable.lifecycleId === lifecycleId ? states.find(item => sameMember(item.member, variable.member))?.state : undefined
			if (state === undefined) return undefined
			inputs[variable.input] = state
		}
		return inputs
	}

	/** 只讀這份 Lifecycle 的狀態的定義：直接求值。讀到別的東西時是 undefined。 */
	const evaluated = (definition: string): StoredInput | undefined => {
		const prepared = preparedOf(world, definition)
		if (!prepared.ok || prepared.nouns.size > 0 || prepared.outputs.size > 0) return undefined
		const inputs = stateInputs(prepared.states)
		if (inputs === undefined) return undefined
		const outcome = prepared.evaluate(inputs)
		const result = outcome.ok ? outcome.results.get(definition) : undefined
		if (result?.status !== 'value') return undefined
		if (result.value === null) return NO_VALUE
		if (typeof result.value === 'boolean') return result.value
		// 時間、文字、集合的值寫法不只一種，這裡不比。
		if (typeof result.value !== 'string' || !['integer', 'decimal', 'money', 'enum'].includes(result.type)) return undefined
		if (result.type !== 'enum' || isUuidV7(result.value)) return result.value
		// enum 的值是傳輸值，換回值的 ID。
		const formula = world.definition(definition)?.element.formula
		const type = formula && formulaValueType(world, formula)
		return type?.type === 'enum' ? type.values.find(item => item.value === result.value)?.id : undefined
	}

	/** 只讀這份 Lifecycle 狀態的一個比較（不讀名詞、決策表的輸出）：直接求值。不是這種、或求不出值時是 undefined。 */
	const comparedByState = (condition: unknown): boolean | 'failed' | undefined => {
		const prepared = preparedConditionOf(world, condition)
		const inputs = prepared && stateInputs(prepared.states)
		return inputs && prepared.evaluate(inputs)
	}

	/** 求得出值的條件（`definedness.ts`）在這個狀態是不是一定成立；不一定時記在 `doubt`，一定不成立時是 {@link FAILS}。 */
	const answered = async (defined: unknown, what: string): Promise<typeof FAILS | undefined> => {
		if (defined === TRUE) return undefined
		const before = blocked
		const left = await reduced(defined)
		blocked = before
		const holds = left === undefined || left === FAILS || left === TRUE || left === FALSE ? left : alwaysHolds(world, left) ? TRUE : alwaysHolds(world, notOf(left)) ? FALSE : left
		if (holds === FALSE) {
			block(`${what} has no value there`)
			return FAILS
		}
		if (holds !== TRUE) doubt = { why: doubt?.why ?? `${what} may have no value there`, on: [...doubt?.on ?? [], holds] }
		return undefined
	}

	/** 狀態代進一個值的運算式之後剩下什麼（不再讀這份 Lifecycle）；條件由狀態決定的 `if` 直接取那一支。寫不出來時是 undefined，求不出值時是 {@link FAILS}。 */
	const settled = async (value: unknown): Promise<unknown> => {
		if (!isRecord(value) || !readsState({ op: 'isPresent', args: [value] })) return value
		if (value.op === 'if') {
			const condition = await reduced(value.condition)
			if (condition === undefined || condition === FAILS) return condition
			if (condition === TRUE || condition === FALSE) return settled(condition === TRUE ? value.then : value.else)
			const [then, otherwise] = [await settled(value.then), await settled(value.else)]
			// 只有一支求不出值時，整個求不求得出看條件，這裡不寫。
			return then === undefined || otherwise === undefined || then === FAILS || otherwise === FAILS ? block('one side of an if has no value that can be worked out there') : { ...value, condition, then, else: otherwise }
		}
		const from = valueSource(value)
		const computed = from?.kind === 'noun' ? definitionGraph(world).computed(from.target) : undefined
		const formula = from?.kind === 'formula' ? from.target : computed && computed.kind !== 'output' && world.definition(computed.target)?.kind === 'formula' ? computed.target : undefined
		if (formula !== undefined) {
			const key = `definition:${formula}`
			if (visiting.has(key)) return block(`${nameOf({ kind: 'formula', target: formula })} depends on itself`)
			visiting.add(key)
			// 展開之後不再檢查宣告的範圍，所以先問它在這個狀態求不求得出。
			const result = await answered(definedSource(world, { formula }), nameOf({ kind: 'formula', target: formula })) ?? await settled(world.definition(formula)?.element.formula?.expression)
			visiting.delete(key)
			return result
		}
		if (OPERATIONS.includes(value.op)) {
			const parts = await operands(Array.isArray(value.args) ? value.args : [value.arg])
			if (!Array.isArray(parts)) return parts
			return Array.isArray(value.args) ? { ...value, args: parts } : { ...value, arg: parts[0] }
		}
		// 第一個有值的：確定沒有值的跳過，遇到確定有值的就不看後面的。
		if (value.op === 'coalesce' && Array.isArray(value.args)) {
			const parts: unknown[] = []
			for (const item of value.args) {
				const part = await settled(item)
				if (part === FAILS && parts.length > 0) return block('a later part of a coalesce has no value that can be worked out there')
				if (part === undefined || part === FAILS) return part
				if (!isAbsent(part)) parts.push(part)
				if (isLiteral(part)) break
			}
			return parts.length === 0 ? { absent: true } : parts.length === 1 ? parts[0] : { ...value, args: parts }
		}
		return block('it combines the state with other values in a way that is not worked out state by state')
	}
	/** 拿來算、拿來比的幾個值，都要有值。 */
	const operands = async (values: readonly unknown[]): Promise<readonly unknown[] | typeof FAILS | undefined> => {
		const parts: unknown[] = []
		for (const item of values) {
			const part = await settled(item)
			if (isAbsent(part)) {
				block('a value it uses is missing there')
				return FAILS
			}
			if (part === undefined || part === FAILS) return part
			parts.push(part)
		}
		return parts
	}

	/** 狀態代進條件之後剩下什麼；寫不出來時是 undefined（原因在 `blocked`），求不出值時是 {@link FAILS}。 */
	const reduced = async (condition: unknown): Promise<unknown> => {
		if (!isRecord(condition)) return condition
		// 和狀態無關的：照樣是剩下的條件；一定求不出值的（例如除以 0）除外。
		if (!readsState(condition)) {
			const before = doubt
			const fails = await answered(conditionDefined(world, condition), 'a value it compares')
			doubt = before
			return fails ?? condition
		}
		if (isRecord(condition.state)) {
			const member = Array.isArray(condition.state.member) ? condition.state.member as readonly string[] : undefined
			const state = states.find(item => sameMember(item.member, member))?.state
			if (state === undefined || !Array.isArray(condition.in)) return block('a member it reads has no state there')
			return condition.in.includes(state) ? TRUE : FALSE
		}
		if (typeof condition.predicate === 'string') return truthOf({ kind: 'predicate', target: condition.predicate })
		if (condition.op === 'not' && Array.isArray(condition.args)) {
			const part = await reduced(condition.args[0])
			return part === undefined || part === FAILS ? part : notOf(part)
		}
		if ((condition.op === 'all' || condition.op === 'any') && Array.isArray(condition.args)) {
			// 照順序看，和求值一樣：有一項決定了（`all` 是不成立、`any` 是成立）就是它，後面的不看；前面還沒定的要求得出值，才輪得到它。
			const [decides, passes] = condition.op === 'all' ? [FALSE, TRUE] : [TRUE, FALSE]
			const parts: unknown[] = []
			for (const [index, item] of condition.args.entries()) {
				const part = await reduced(item)
				if (part === FAILS) return FAILS
				if (part === decides) return parts.every(before => before === passes) ? decides : await answered(conditionDefined(world, { op: condition.op, args: condition.args.slice(0, index) }), 'a part before the one that decides') ?? decides
				parts.push(part)
			}
			return parts.includes(undefined) ? undefined : condition.op === 'all' ? allOf(parts) : anyOf(parts)
		}
		// 只看狀態的比較（例如「只看狀態的公式」至少 1）：狀態代進去直接求值。
		const compared = comparedByState(condition)
		if (compared !== undefined) return ofCompared(compared)
		// 一個讀狀態的值和字面值相等（`eq`、`neq`、`in`）：看那個值在這個狀態是什麼。
		if ((condition.op === 'eq' || condition.op === 'neq' || condition.op === 'in') && Array.isArray(condition.args) && condition.args.length === 2) {
			const [left, right] = condition.args as unknown as readonly [unknown, unknown]
			const literals = (value: unknown) => {
				const items = (Array.isArray(value) ? value : [value]).map(item => isRecord(item) && isRecord(item.literal) ? item.literal.value : undefined)
				return items.every((item): item is string | boolean => typeof item === 'string' || typeof item === 'boolean') ? items : undefined
			}
			const [read, wanted] = literals(right) !== undefined ? [left, literals(right)!] : [right, condition.op === 'in' ? undefined : literals(left)]
			const from = valueSource(read)
			if (from && wanted) {
				const before = blocked
				const options = await optionsOf(from)
				if (options !== undefined) {
					const equal = anyOf(options.filter(option => wanted.some(value => sameValue(option.value, value))).map(option => option.when))
					return condition.op === 'neq' ? notOf(equal) : equal
				}
				if (from.kind !== 'output') blocked = before
			}
		}
		// 其他的比較：狀態代進兩邊的值；只剩字面值時直接求值，還看名詞的是剩下的條件。
		if ((COMPARISONS.includes(condition.op) || condition.op === 'in' || condition.op === 'isPresent') && Array.isArray(condition.args)) {
			let args: readonly unknown[]
			if (condition.op === 'isPresent') {
				const part = await settled(condition.args[0])
				if (part === undefined || part === FAILS) return part
				if (isAbsent(part) || isLiteral(part)) return isLiteral(part) ? TRUE : FALSE
				args = [part]
			}
			else {
				const listed = condition.op === 'in' && Array.isArray(condition.args[1])
				const parts = await operands(listed ? [condition.args[0], ...condition.args[1] as readonly unknown[]] : condition.args)
				if (!Array.isArray(parts)) return parts
				args = listed ? [parts[0], parts.slice(1)] : parts
			}
			const left = { ...condition, args }
			const nouns = nounsInCondition(world, left)
			// 還看名詞的比較也可能在這個狀態一定求不出（例如除數是只看狀態的零）；不一定的由它自己求值時看。
			if (nouns !== undefined && nouns.size > 0) {
				const before = doubt
				const fails = await answered(conditionDefined(world, condition), 'a value it compares')
				doubt = before
				return fails ?? left
			}
			const known = comparedByState(left)
			if (known !== undefined) return ofCompared(known)
		}
		return block('it combines the state with other values in a way that is not worked out state by state')
	}
	const ofCompared = (compared: boolean | 'failed'): unknown => {
		if (compared !== 'failed') return compared ? TRUE : FALSE
		block('a value it compares cannot be computed there')
		return FAILS
	}

	const truthOf = async (from: StatefulSource): Promise<unknown> => {
		const known = evaluated(from.target)
		if (typeof known === 'boolean') return known ? TRUE : FALSE
		const key = `definition:${from.target}`
		if (visiting.has(key)) return block(`${nameOf(from)} depends on itself`)
		visiting.add(key)
		const body = world.definition(from.target)?.element.predicate?.predicate
		const result = body === undefined ? block(`${nameOf(from)} does not resolve`) : await reduced(body)
		visiting.delete(key)
		return result
	}

	type Option = Readonly<{ value: StoredInput; when: unknown }>
	/** 一個值在這個狀態可能是什麼、什麼時候是它；每一組輸入剛好有一個成立。寫不出來時是 undefined。 */
	const optionsOf = async (from: StatefulSource): Promise<readonly Option[] | undefined> => {
		if (from.kind === 'noun') {
			const computed = definitionGraph(world).computed(from.target)
			if (!computed) return block(`${nameOf(from)} does not resolve`)
			if (computed.kind === 'output') return optionsOf({ kind: 'output', target: computed.target })
			return optionsOf({ kind: world.definition(computed.target)?.kind ?? 'formula', target: computed.target })
		}
		if (from.kind === 'predicate') {
			const holds = await truthOf(from)
			return holds === undefined || holds === FAILS ? undefined : [{ value: true, when: holds }, { value: false, when: notOf(holds) }]
		}
		if (from.kind === 'formula') {
			const known = evaluated(from.target)
			return known === undefined ? block(`${nameOf(from)} is not decided by the state alone`) : [{ value: known, when: TRUE }]
		}
		const key = `output:${from.target}`
		if (visiting.has(key)) return block(`${nameOf(from)} depends on itself`)
		visiting.add(key)
		const facts = await outputFacts(world, from.target, lifecycles)
		const type = worldOutputs(world).get(from.target)?.type
		const options: Option[] = []
		let failed = facts.options === undefined || type === undefined
		// 表在這個狀態可能沒有單一答案時，不知道輸出是什麼。
		const undecided = failed || facts.undecided === undefined ? FALSE : await reduced(facts.undecided)
		if (undecided !== FALSE) failed = true
		for (const option of failed ? [] : facts.options!) {
			const when = await reduced(option.region)
			if (when === undefined || when === FAILS) {
				failed = true
				break
			}
			if (when !== FALSE) options.push({ value: type!.type === 'enum' && typeof option.value === 'string' ? lifecycleElementIdOfName(option.value) ?? option.value : option.value, when })
		}
		visiting.delete(key)
		return failed || options.length === 0 ? block(`${nameOf(from)} has no single answer that can be worked out there`) : options
	}

	// 讀到的輸出沒有答案（見 {@link SourceAtState} 的 `doubt`）。
	const read = { [source.kind]: source.target }
	const unanswered = await undecidedIn(world, referencesIn(source.kind === 'predicate' ? read : { op: 'isPresent', args: [read] }), lifecycles, { impossible: true })
	if (unanswered) {
		const left = await reduced(unanswered.predicate)
		if (left !== FALSE) doubt = { why: unanswered.why, on: [...doubt?.on ?? [], left === undefined || left === FAILS ? unanswered.predicate : left] }
	}
	blocked = undefined
	const doubts = () => doubt === undefined ? {} : { doubt: doubt.why, doubtOn: doubt.on }
	if (source.kind === 'predicate') {
		const holds = await truthOf(source)
		return holds === undefined || holds === FAILS ? unknown(blocked!) : holds === TRUE || holds === FALSE ? { status: 'value', value: holds === TRUE, ...doubts() } : { status: 'condition', condition: holds, ...doubts() }
	}
	const options = await optionsOf(source)
	if (options === undefined) return unknown(blocked!)
	const certain = options.find(option => option.when === TRUE)
	if (certain) return { status: 'value', value: certain.value, ...doubts() }
	// boolean 的值還看名詞時，寫成「它是真的」的條件。
	if (options.every(option => typeof option.value === 'boolean')) {
		const holds = anyOf(options.filter(option => option.value === true).map(option => option.when))
		return holds === TRUE || holds === FALSE ? { status: 'value', value: holds === TRUE, ...doubts() } : { status: 'condition', condition: holds, ...doubts() }
	}
	return unknown(`${nameOf(source)} also depends on other values there`)
}

const COMPARISONS: readonly unknown[] = Object.freeze(['eq', 'neq', 'lt', 'lte', 'gt', 'gte'])

/** 直接讀的一個值（`{ noun }`、`{ formula }`、`{ output }`）。 */
function valueSource(value: unknown): StatefulSource | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 1) return undefined
	for (const kind of ['noun', 'formula', 'output'] as const) if (typeof value[kind] === 'string') return { kind, target: value[kind] }
	return undefined
}

/** 兩個值相同（數值依數學上的值，D369）。 */
const sameValue = (left: StoredInput, right: string | boolean): boolean => typeof left === 'string' && typeof right === 'string' && isDecimalString(left) && isDecimalString(right) ? compareDecimals(left, right) === 0 : left === right

const conditionCache = new WeakMap<ExpressionWorld, Map<string, ReturnType<typeof prepareStateCondition>>>()

/** 每份世界每個條件（依內容）編譯一次：每個狀態都要求值。 */
function preparedConditionOf(world: ExpressionWorld, condition: unknown): ReturnType<typeof prepareStateCondition> {
	let perWorld = conditionCache.get(world)
	if (!perWorld) conditionCache.set(world, perWorld = new Map())
	const key = canonicalJsonStringify(condition)
	if (!perWorld.has(key)) perWorld.set(key, prepareStateCondition(world, condition))
	return perWorld.get(key)
}

const preparedCache = new WeakMap<ExpressionWorld, Map<string, PreparedEvaluation>>()

function preparedOf(world: ExpressionWorld, definition: string): PreparedEvaluation {
	let perWorld = preparedCache.get(world)
	if (!perWorld) preparedCache.set(world, perWorld = new Map())
	let found = perWorld.get(definition)
	if (!found) perWorld.set(definition, found = prepareEvaluation(world, [definition]))
	return found
}
