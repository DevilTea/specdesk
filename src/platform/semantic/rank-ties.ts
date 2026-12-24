import { isRecord } from '../../domain/validation'
import { listSourceText } from './expression-compile'
import { ruleEffects } from './expression-format'
import type { SamplingFinding } from './expression-sampling'
import { worldTypes, type ExpressionWorld } from './expression-world'
import { enterItem, isFieldForm, isPositionForm, itemStart, reached, readsList, type ReachedItem, type StoredListSource } from './noun-type'

/**
 * 用筆數寫的排名（補格式組 2c-2；設計 docs/rfc/research/logic-extension.md §3.2）：逐筆讀一份清單時，數同一份清單裡某個值比這一筆大（或小）的有幾筆，例如「比它新的有幾筆」。
 *
 * 同分的幾筆數到的一樣多，沒有說誰排在前面，拿它來留前幾筆會多留或少留。這種寫法求得出值，並列的主張問不到，所以看寫法：比的是兩筆的同一個值，那個值不是識別欄位，同一個 `where` 裡
 * 也沒有再比兩筆的識別欄位或位置。`neq` 識別欄位只是排除自己，不算說清楚。
 * 那個值另外還和某一筆算出來的別的值比大小時，數的是一段範圍（前 7 天內的、兩筆之間的），不是排名。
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
		for (const [noun, entry] of Object.entries(root)) visit(isRecord(entry) && entry.op === 'map' ? entry.set : entry, isRecord(entry) && entry.op === 'map' ? reached(noun, entry.as) : undefined)
	}
	else visit(root, undefined)
	return found
}

function tiedBy(world: ExpressionWorld, where: unknown, list: StoredListSource, inner: string, outer: string): TiedRank | undefined {
	const start = itemStart(list, worldTypes(world))
	const type = 'list' in start ? world.noun(start.list)?.type : 'items' in start ? start.items : undefined
	if (type?.type !== 'list') return undefined
	const { identity } = type
	const compared: unknown[] = []
	/** 每一個比大小的裡，數的那一筆的值和另一邊。 */
	const sides: (readonly [mine: unknown, other: unknown])[] = []
	const visit = (value: unknown): void => {
		if (Array.isArray(value)) return value.forEach(visit)
		if (!isRecord(value)) return
		if (ORDER_OPS.has(String(value.op)) && Array.isArray(value.args)) {
			const [left, right] = value.args as unknown[]
			for (const [mine, other] of [[inner, outer], [outer, inner]] as const) {
				if (mine === inner) sides.push([alone(left, inner), right])
				else sides.push([alone(right, inner), left])
				const [a, b] = [alone(left, mine), alone(right, other)]
				if (a !== undefined && JSON.stringify(a) === JSON.stringify(b)) compared.push(a)
			}
		}
		Object.values(value).forEach(visit)
	}
	visit(where)
	const settles = (value: unknown) => isRecord(value) && (isPositionForm(value) || (identity !== undefined && value.field === identity && value.follow === undefined))
	const same = (a: unknown, b: unknown) => a !== undefined && JSON.stringify(a) === JSON.stringify(b)
	const window = sides.some(([mine, other]) => same(mine, compared[0]) && readsItem(other) && !same(alone(other, outer), compared[0]))
	return compared.length === 0 || compared.some(settles) || window ? undefined : { list, by: compared[0], ...(identity === undefined ? {} : { identity }) }
}

/** 讀了任何一筆的欄位或位置。 */
function readsItem(value: unknown): boolean {
	return Array.isArray(value) ? value.some(readsItem) : isRecord(value) && !isRecord(value.literal) && (isFieldForm(value) || isPositionForm(value) || Object.values(value).some(readsItem))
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
