import { isRecord } from '../../domain/validation'
import { listSourceText } from './expression-compile'
import { isListEdit, isListMap, ruleEffects } from './expression-format'
import type { SamplingFinding } from './expression-sampling'
import { worldTypes, type ExpressionWorld } from './expression-world'
import { enterItem, isFieldForm, isPositionForm, itemStart, reached, readsList, type ReachedItem, type StoredListSource } from './noun-type'

/**
 * 用筆數寫的排名（補格式組 2c-2；設計 docs/rfc/research/logic-extension.md §3.2）：逐筆讀一份清單時，數同一份清單裡某個值比這一筆大（或小）的有幾筆，例如「比它新的有幾筆」。
 *
 * 同分的幾筆數到的一樣多，沒有說誰排在前面，拿它來留前幾筆會多留或少留。這種寫法求得出值，並列的主張問不到，所以看寫法：比的是兩筆的同一個值，那個值不是識別欄位，同一個 `where` 裡
 * 也沒有再比兩筆的識別欄位或位置。`neq` 識別欄位只是排除自己，不算說清楚。
 * 那個值在另一個方向也有界限，而且界限是別的一筆算出來的別的值時，數的是一段範圍（前 7 天內的、兩筆之間的），不是排名。
 */
export type TiedRank = Readonly<{ list: StoredListSource; /** 比大小的值（存放的寫法）。 */ by: unknown; identity?: string }>

const ORDER_OPS: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte'])

/**
 * 一條 Rule 的公式、Predicate（`formula.rank_tied`）和效果的 `set`（`effect.rank_tied`）裡沒說清楚同分的排名（性質不看：拿排名當必要條件時同分沒有關係）：未完成，不擋 merge；一個定義、一筆效果各一筆。Rule 已刪除時不列。
 */
export function rankTieFindings(world: ExpressionWorld, ruleId: string): readonly SamplingFinding[] {
	if (world.ruleDeleted(ruleId)) return []
	const finding = (what: string, place: Readonly<{ code: string; path: string; target?: string }>, root: unknown, sampling: SamplingFinding['sampling']): readonly SamplingFinding[] => {
		const rank = tiedRanks(world, root)[0]
		if (!rank) return []
		const [list, by] = [typeof rank.list === 'string' ? world.keyOf(rank.list) ?? rank.list : listSourceText(world, rank.list), fieldName(world, rank.by)]
		const last = rank.identity === undefined ? 'another field' : `${world.fieldOf(rank.identity)?.key ?? rank.identity} (the identity)`
		return [{ level: 'advisory', kind: 'unfinished', ...place, message: `This ${what} ranks an item of ${list} by counting the items whose ${by} is larger or smaller, and items with the same ${by} get the same count, so nothing says which of them comes first: keeping the first few this way can keep too many or too few. Take the first few with a list formula (collect with orderBy and limit), or in the where of this count also compare ${last} when ${by} is equal (11 §2).`, sampling }]
	}
	return [
		...world.definitionsOf(ruleId).flatMap(({ id, element }) => finding(element.formula ? 'formula' : 'predicate', { code: 'formula.rank_tied', path: element.path }, element.formula?.expression ?? element.predicate?.predicate, { claim: 'defined', definition: id })),
		...ruleEffects(world.rule(ruleId)?.data.expression).flatMap(effect => finding('effect', { code: 'effect.rank_tied', path: effect.path, target: effect.outcome }, effect.set, { claim: 'effect' })),
	]
}

/** 比大小的值讀的第一個欄位（`key`）。 */
function fieldName(world: ExpressionWorld, value: unknown): string {
	const steps = (item: unknown): readonly unknown[] | undefined => {
		if (Array.isArray(item)) return item.map(steps).find(Boolean)
		if (!isRecord(item)) return undefined
		return isFieldForm(item) ? [item.field, ...(item.follow as readonly unknown[] | undefined) ?? []] : steps(Object.values(item))
	}
	return (steps(value) ?? []).map(step => world.fieldOf(String(step))?.key ?? String(step)).join('.')
}

/** 一段公式、Predicate 或 `followUp`、`set`（以名詞 ID 為 key）裡，每一個沒說清楚同分的排名。 */
export function tiedRanks(world: ExpressionWorld, root: unknown): readonly TiedRank[] {
	const found: TiedRank[] = []
	const visit = (value: unknown, items: ReachedItem | undefined): void => {
		if (Array.isArray(value)) return value.forEach(item => visit(item, items))
		if (!isRecord(value) || isRecord(value.literal)) return
		if (!readsList(value)) return Object.values(value).forEach(item => visit(item, items))
		const inner = enterItem(value, items)
		if (value.op === 'count' && inner.list !== undefined && inner.as !== undefined) {
			for (let outer = items; outer; outer = outer.outer) {
				const rank = outer.as === undefined || JSON.stringify(outer.list) !== JSON.stringify(inner.list) ? undefined : tiedBy(world, value.where, inner.list, inner.as, outer.as)
				if (rank) found.push(rank)
			}
		}
		const { list, limit, ...parts } = value
		visit([list, limit], items)
		visit(Object.values(parts), inner)
	}
	if (isRecord(root) && !Object.hasOwn(root, 'op')) {
		for (const [noun, entry] of Object.entries(root)) {
			if (isListMap(entry)) visit(entry.set, reached(noun, entry.as))
			else if (isListEdit(entry)) {
				// 移除和改讀原來的那一筆；新增的沒有那一筆可以讀。
				const { remove, change, add } = entry.edit
				for (const part of [remove, change]) if (isRecord(part)) visit([part.where, part.set], reached(noun, part.as))
				visit(add, undefined)
			}
			else visit(entry, undefined)
		}
	}
	else visit(root, undefined)
	return found
}

/** 數的那一筆的值（`mine`）比另一邊大（`above`）或小。 */
type Bound = Readonly<{ mine: unknown; other: unknown; above: boolean }>
/** 同時要成立的幾個比較；`any` 的每一個分支各自一組，外面的也同時要成立。 */
type Together = Readonly<{ bounds: Bound[]; outer?: Together }>

const same = (a: unknown, b: unknown) => a !== undefined && JSON.stringify(a) === JSON.stringify(b)

function tiedBy(world: ExpressionWorld, where: unknown, list: StoredListSource, inner: string, outer: string): TiedRank | undefined {
	const start = itemStart(list, worldTypes(world))
	const type = 'list' in start ? world.noun(start.list)?.type : 'items' in start ? start.items : undefined
	if (type?.type !== 'list') return undefined
	const { identity } = type
	const ranks: { readonly by: unknown; readonly bound: Bound; readonly together: Together }[] = []
	const visit = (value: unknown, together: Together, negated: boolean): void => {
		if (Array.isArray(value)) return value.forEach(item => visit(item, together, negated))
		if (!isRecord(value)) return
		if (value.op === 'not') return visit(value.args, together, !negated)
		if (value.op === (negated ? 'all' : 'any') && Array.isArray(value.args)) return value.args.forEach(item => visit(item, { bounds: [], outer: together }, negated))
		if (ORDER_OPS.has(String(value.op)) && Array.isArray(value.args)) {
			const [left, right] = value.args as unknown[]
			const above = String(value.op).startsWith('gt') !== negated
			for (const bound of [{ mine: alone(left, inner), other: right, above }, { mine: alone(right, inner), other: left, above: !above }]) {
				if (bound.mine === undefined) continue
				together.bounds.push(bound)
				if (same(bound.mine, alone(bound.other, outer))) ranks.push({ by: bound.mine, bound, together })
			}
		}
		Object.values(value).forEach(item => visit(item, together, negated))
	}
	visit(where, { bounds: [] }, false)
	const settles = (value: unknown) => isRecord(value) && (isPositionForm(value) || (identity !== undefined && value.field === identity && value.follow === undefined))
	/** 同時要成立的條件裡，同一個值在另一個方向也有界限，而且界限是別的一筆算出來的別的值。 */
	const ranged = ({ by, bound, together }: (typeof ranks)[number]) => {
		for (let group: Together | undefined = together; group; group = group.outer) {
			if (group.bounds.some(({ mine, other, above }) => above !== bound.above && same(mine, by) && readsItem(other) && !readsItem(other, inner) && !same(alone(other, outer), by))) return true
		}
		return false
	}
	const tied = ranks.some(({ by }) => settles(by)) ? undefined : ranks.find(rank => !ranged(rank))
	return tied && { list, by: tied.by, ...(identity === undefined ? {} : { identity }) }
}

/** 讀了 `name` 那一筆的欄位或位置；沒有寫 `name` 時是任何一筆。 */
function readsItem(value: unknown, name?: string): boolean {
	if (Array.isArray(value)) return value.some(item => readsItem(item, name))
	if (!isRecord(value) || isRecord(value.literal)) return false
	return isFieldForm(value) || isPositionForm(value) ? name === undefined || (isPositionForm(value) ? value.position : value.of) === name : Object.values(value).some(item => readsItem(item, name))
}

/** 只讀 `name` 那一筆的運算式，拿掉代號（位置留著）；沒有讀它，或讀了別的一筆時是 undefined。 */
function alone(value: unknown, name: string): unknown {
	let reads = false
	let other = false
	const strip = (item: unknown): unknown => {
		if (Array.isArray(item)) return item.map(strip)
		if (!isRecord(item) || isRecord(item.literal)) return item
		if (isPositionForm(item) || isFieldForm(item)) {
			const { of, position, ...rest } = item as Readonly<Record<string, unknown>>
			if ((of ?? position) === name) reads = true
			else other = true
			return position === undefined ? rest : { position: true }
		}
		return Object.fromEntries(Object.entries(item).map(([key, inside]) => [key, strip(inside)]))
	}
	const stripped = strip(value)
	return reads && !other ? stripped : undefined
}
