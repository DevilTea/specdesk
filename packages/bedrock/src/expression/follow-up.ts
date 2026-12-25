// 「第二組輸入合不合法」的主張（D519）換成證明層的問題：`fits` 問 `followUp` 的每個值放不放得進名詞的型別，`linked` 問一個名詞的 ref 還指不指得到。是不是反例由求值器決定
// （evaluation.ts 的 `evaluateExpressionFollowUp`）；這裡只用性質改寫出來的定義（derive.ts），一個名詞、一個 ref 各寫成一個問題。
//
// - 純量和整份的新內容已經是公式（`P#next.<名詞>`、`#next.<性質>.<名詞>`），型別就是那個名詞的，直接問它的 `range`。
// - `map` 沒有改過之後的清單，另外寫一個清單公式 `P#after.<list>`，只有改到的欄位、決定它們有沒有的欄位、ref 和識別欄位。筆數不變，所以不寫 `maxItems`；沒有改識別欄位時識別值不會變成重複，不寫 `identity`。
// - 清單的問題先試一筆一筆的寫法（follow-up-rows.ts）；證不出來才問整份。
// - 指到的清單沒有改到，寫進去的又都直接取自本來就指得到的 ref 時，一定指得到，不用搜尋（follow-up-rows.ts 的 `copiesRefs`）。
// - ref 指不指得到是 `P#linked.<list>.<欄位>`：每一筆的 ref 沒有值，或對方（改過之後的）有一筆識別值相同。來源輸入的 ref 都指得到，是編碼本來就有的限制（linear.ts）。
import type { SourcePath } from '../core/types'
import type { CompiledExpression } from './definition'
import type { DerivedProperty } from './derive'
import type { RowQuestion } from './follow-up-rows'
import type { ClaimTarget, Goal } from './proof'
import type { ExpressionCollect, ExpressionDefinition, ExpressionFieldType, ExpressionFormula, ExpressionListMap, ExpressionListType, ExpressionNode, ExpressionPredicate, ExpressionPredicateDefinition } from './types'
import { compileExpression } from './definition'
import { deriveProperty } from './derive'
import { ALWAYS, RowQuestions } from './follow-up-rows'
import { headOf, listType } from './lists'
import { LIST } from './lowering'
import { NEXT } from './open-sets'
import { onlyIfOf } from './records'

/** 問第二組輸入合不合法的主張換成的問題。 */
export interface FollowUpGoals {
	/** 每一個都證得出來才是證明。 */
	readonly goals: readonly [Goal, ...Goal[]]
	/** 沒有輸入檢查得到這個主張嗎；證得出來時主張不能回報成證明。 */
	readonly unreached: Goal
}

/** 證明用的代號；不是合法的代號，不會和作者寫的撞名。 */
const ROW = '#after'
const TARGET = '#target'
const OUTER = '#in'

type Entry = ExpressionNode | ExpressionListMap
function isMap(entry: Entry): entry is ExpressionListMap {
	return 'op' in entry && entry.op === 'map'
}

const cache = new WeakMap<CompiledExpression, Map<string, FollowUpGoals>>()

export function followUpGoals(compiled: CompiledExpression, target: ClaimTarget): FollowUpGoals {
	const known = cache.get(compiled) ?? new Map<string, FollowUpGoals>()
	cache.set(compiled, known)
	const id = JSON.stringify([target.property, target.noun ?? null])
	const found = known.get(id) ?? writtenGoals(compiled, target.property!, target.noun)
	known.set(id, found)
	return found
}

function writtenGoals(compiled: CompiledExpression, property: string, noun: string | undefined): FollowUpGoals {
	const { definition } = compiled
	const derived = deriveProperty(compiled, property, true)
	const followUp = definition.properties![property]!.followUp as Readonly<Record<string, Entry>>
	const base = derived.compiled.definition as ExpressionDefinition
	const formulas: Record<string, ExpressionFormula> = { ...base.formulas }
	const predicates: Record<string, ExpressionPredicateDefinition> = { ...base.predicates }
	const hidden = (part: string): string => `${property}#${part}`
	const assumed = derived.assume.filter(name => name === hidden('assume'))
	const subjects = new Map<string, SourcePath>()

	/** `map` 改過之後的清單；同一個 list 只寫一個。 */
	const after = (list: string): string => {
		const name = hidden(`after.${list}`)
		if (Object.hasOwn(formulas, name))
			return name
		const { as, set } = followUp[list] as ExpressionListMap
		const type = listType(definition, list)!
		const fields = new Set(Object.keys(set))
		// 決定改到的欄位有沒有的欄位（onlyIf 可以一層接一層）；加進來的也會走到。
		for (const field of fields) {
			const condition = onlyIfOf(type.fields[field]! as ExpressionFieldType)
			if (condition)
				fields.add(condition.key)
		}
		const kept = [...fields].sort()
		formulas[name] = {
			type: {
				type: 'list',
				fields: Object.fromEntries(kept.map(field => [field, type.fields[field]!])),
				...(type.identity !== undefined && Object.hasOwn(set, type.identity) ? { identity: type.identity } : {}),
			} as ExpressionListType,
			expression: { op: 'collect', list, ...(as === undefined ? {} : { as }), of: { record: Object.fromEntries(kept.map((field): [string, ExpressionNode] =>
				[field, Object.hasOwn(set, field) ? set[field]! : { field, ...(as === undefined ? {} : { of: as }) }])) } } as ExpressionCollect,
		}
		subjects.set(name, ['properties', property, 'followUp', list])
		return name
	}
	/** 這個 list 的 `field` 在第二組輸入裡從哪裡讀；`changed` 是 `followUp` 可能改了它，或多了、少了幾筆。 */
	const second = (list: string, field: string): { readonly from: string, readonly changed: boolean } => {
		const entry = Object.hasOwn(followUp, list) ? followUp[list]! : undefined
		if (!entry || (isMap(entry) && !Object.hasOwn(entry.set, field)))
			return { from: list, changed: false }
		return { from: isMap(entry) ? after(list) : (entry as { readonly formula: string }).formula, changed: true }
	}

	/**
	 * `list` 是裡面的清單時，外面的哪幾層被 `followUp` 拿掉（設的是問有沒有給的代號，lowering.ts）：拿掉的那一份的 ref 不用指得到。`holds` 是每一筆都要成立的；沒有拿掉時是 undefined。
	 */
	const unlessRemoved = (list: string, holds: ExpressionPredicate): ExpressionPredicate | undefined => {
		const flags = Object.keys(followUp)
			.filter(name => name.endsWith(LIST) && definition.nouns[name]!.type.type !== 'list')
			.filter(name => `${list}.`.startsWith(`${name.slice(0, -LIST.length)}.`))
		if (flags.length > 0)
			return { op: 'any', args: [...flags.map((name): ExpressionPredicate => ({ op: 'not', args: [{ op: 'isPresent', args: [{ formula: `${property}#next.${name}` }] }] })), { op: 'forall', list, as: ROW, holds }] }
		let asked: ExpressionPredicate = holds
		let alias = ROW
		let removed = false
		for (let inner = list; ;) {
			const inside = listType(definition, inner)?.inside
			if (!inside)
				return removed ? { op: 'forall', list: inner, as: alias, holds: asked } : undefined
			const entry = Object.hasOwn(followUp, inside.list) ? followUp[inside.list]! : undefined
			const map = entry && isMap(entry) && Object.hasOwn(entry.set, inside.mark) ? entry : undefined
			const around: string = map?.as ?? `${OUTER}${alias}`
			const each: ExpressionPredicate = { op: 'forall', list: inner, as: alias, within: { of: around }, holds: asked }
			asked = map ? { op: 'any', args: [{ op: 'not', args: [{ op: 'isPresent', args: [map.set[inside.mark]!] }] }, each] } : each
			removed ||= map !== undefined
			inner = inside.list
			alias = around
		}
	}

	const rows = new RowQuestions(base, property, assumed[0])
	const asked: (Pick<Goal, 'kind' | 'formula' | 'predicate' | 'require' | 'subject' | 'touch'> & { readonly rows?: readonly RowQuestion[] | undefined })[] = []
	const require = new Set<string>()
	if (noun === undefined) {
		for (const name of Object.keys(followUp)
			.sort()) {
			const entry = followUp[name]!
			const formula = isMap(entry) ? after(name) : 'formula' in entry && entry.formula.startsWith(NEXT) ? entry.formula : hidden(`next.${name}`)
			const type = formulas[formula]!.type
			asked.push({ kind: 'range', formula, rows: type.type === 'list' ? rows.fits(name, entry) : undefined, require: [], subject: ['properties', property, 'followUp', name], ...(type.type === 'list' && type.identity !== undefined
				// 兩筆才看得出識別值有沒有重複。
				? { touch: [{ op: 'gte', args: [{ op: 'count', list: formula }, { literal: { type: 'integer', value: '2' } }] }] satisfies ExpressionPredicate[] }
				: {}) })
		}
	}
	else {
		for (const list of Object.keys(definition.nouns)
			.filter(name => headOf(name) === noun)
			.sort()) {
			const type = listType(definition, list)
			for (const [field, ref] of Object.entries(type?.fields ?? {})) {
				if (ref.type !== 'ref')
					continue
				const identity = listType(definition, ref.list)!.identity!
				const [own, other] = [second(list, field), second(ref.list, identity)]
				// 兩邊都沒有改到：來源輸入的 ref 都指得到，改過之後也是。
				if (!own.changed && !other.changed)
					continue
				const read: ExpressionNode = { field, of: ROW }
				const given: ExpressionPredicate = { op: 'isPresent', args: [read] }
				const points: ExpressionPredicate = { op: 'exists', list: other.from, as: TARGET, holds: { op: 'eq', args: [{ field: identity, of: TARGET }, read] } }
				const name = hidden(`linked.${list}.${field}`)
				const holds: ExpressionPredicate = ref.optional ? { op: 'any', args: [{ op: 'not', args: [given] }, points] } : points
				const removed = unlessRemoved(list, holds)
				predicates[name] = { predicate: removed ?? { op: 'forall', list: own.from, as: ROW, holds } }
				// 對方沒有改到，寫進去的又都是本來就指得到的 ref：一個問題都不用問。
				const copied = !other.changed && rows.copiesRefs(list, field, ref.list, followUp[list]!)
				asked.push({ kind: 'always', predicate: name, rows: copied ? [] : removed ? undefined : rows.linked(list, field, ref.list, own.changed ? followUp[list] : undefined, other.changed ? followUp[ref.list] : undefined), require: [], subject: ['properties', property, 'followUp'], touch: [{ op: 'exists', list: own.from, as: ROW, holds: ref.optional ? given : ALWAYS }] })
			}
		}
		// 值都要放得進型別：放不進去的由 `fits` 回報。`map` 出來的欄位有自己的條件（`P#kept.<list>`），這裡多要求寫得出來的清單公式放得進去，識別值才看得到。
		derived.require.forEach(name => require.add(name))
		Object.keys(followUp)
			.filter(name => isMap(followUp[name]!))
			.forEach(name => require.add(after(name)))
		if (asked.length === 0) {
			const name = hidden('linked')
			predicates[name] = { predicate: ALWAYS }
			asked.push({ kind: 'always', predicate: name, require: [], subject: ['properties', property, 'followUp'] })
		}
	}
	const reached = hidden('checked')
	// 沒有改到任何名詞時（`followUp` 只有照抄的集合）沒有要算的運算式，前提成立就檢查得到。
	const steps = noun === undefined && derived.steps !== undefined ? [derived.steps] : []
	predicates[reached] = { predicate: steps[0] === undefined ? ALWAYS : { predicate: steps[0] } }

	const extended = compileExpression({ nouns: { ...base.nouns, ...rows.nouns }, formulas: { ...formulas, ...rows.formulas }, predicates: { ...predicates, ...rows.predicates } }, compiled.limits, true)
	// 一筆一筆的問題寫不成合法的定義時就不試。
	const byRows = 'order' in extended
	const result = byRows ? extended : compileExpression({ nouns: base.nouns, formulas, predicates }, compiled.limits, true)
	// 性質通過了型別檢查，改寫出來的定義一定也通過；不通過是這個檔案的錯。
	if (!('order' in result))
		throw new Error(`Internal error: the follow-up of the property ${property} does not compile: ${JSON.stringify(result)}`)
	const locate: DerivedProperty['locate'] = path => subjects.get(path[1] as string) ?? (typeof path[1] === 'string' && (path[1].startsWith(hidden('linked')) || path[1] === reached) ? ['properties', property, 'followUp'] : derived.locate(path))
	const assume = noun === undefined ? assumed : derived.assume
	const goal = ({ rows: own, ...item }: typeof asked[number]): Goal => {
		const shared = { compiled: result, subject: item.subject, locate }
		return {
			...item,
			...shared,
			assume,
			require: [...require],
			...(own && byRows ? { simpler: own.map(({ kind, name, given }): Goal => ({ ...shared, kind, ...(kind === 'range' ? { formula: name } : { predicate: name }), assume: given, require: [] })) } : {}),
			...(steps.length > 0 && Object.keys(followUp).length > 1 ? { stricter: steps } : {}),
		}
	}
	return {
		goals: asked.map(goal) as [Goal, ...Goal[]],
		unreached: { compiled: result, kind: 'never', predicate: reached, assume, require: [...require], subject: ['properties', property], locate },
	}
}
