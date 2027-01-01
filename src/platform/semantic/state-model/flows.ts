import { isRecord } from '../../../domain/validation'
import type { ExpressionWorld } from '../expression-world'
import { listChange, MAPPED_ITEM } from '../list-map'
import { refReferences } from '../noun-type'
import { operationParts } from './parts'
import { itemOf, leaves, nounPlace, origins, placeField, placeKey, type Item, type Place, type Step } from './terms'

/**
 * 值會從一個流到另一個的名詞和清單的欄位，連成一組（17 §1.1「怎麼算同一組」〔共識：D556〕）。用得完的 `fresh` 只和同一組用過的值不同，所以會把同一組的值用掉的都相關（§6 第 8 點）。
 *
 * **看不出來時多連，只在 §6 第 8 點是保守的**：多放幾個相關的名詞和操作，只是多走一些狀態。拿同一組來決定 `fresh` 要避開哪些值時相反：多連一個，就多避開一個其實可以挑到的值，少看到一些走法，會把會錯的說成成立。
 * 那時只能用確定連在一起的（17 §1.1 寫的那幾種），看不出來的要算成沒有查完，不能直接拿這裡的來用。
 *
 * 列「不同的編號之間當成不會重複」時（`apart.ts`）也拿這裡的組看是不是同一種：多連會漏列，所以只認 17 §1.1 寫的那幾種關係（{@link origins}），不能為了保守多加。
 *
 * 只有三種關係會連：同一個名詞；`effect` 把一個的值原封不動存進另一個；`ref`（集合裡的也算）和它指的那份清單的識別欄位。比較、`happens` 的 `with` 和主張裡的任何寫法都不連。看整份規格沒有刪除的操作，和主張相不相關都算。
 */
export type Flows = Readonly<{
	/** 和這個名詞（純量的）同一組的每一個地方，包括它自己。 */
	groupOf: (noun: string) => readonly Place[]
	/** 和這個地方（清單的欄位也可以）同一組的。 */
	groupAt: (place: Place) => readonly Place[]
}>

const cache = new WeakMap<ExpressionWorld, Flows>()

export function flowsOf(world: ExpressionWorld): Flows {
	let found = cache.get(world)
	if (!found) cache.set(world, found = connect(world))
	return found
}

function connect(world: ExpressionWorld): Flows {
	const places = new Map<string, Place>()
	const parents = new Map<string, string>()
	const root = (key: string): string => {
		let at = key
		while (parents.get(at) !== at) at = parents.get(at)!
		return at
	}
	const add = (place: Place): string => {
		const key = placeKey(place)
		if (!places.has(key)) {
			places.set(key, place)
			parents.set(key, key)
		}
		return key
	}
	const join = (left: Place, right: Place): void => {
		parents.set(root(add(left)), root(add(right)))
	}
	const along = (start: Place, steps: readonly Step[]): Place | undefined => steps.reduce<Place | undefined>((place, step) => place && placeField(world, place, step), start)

	for (const { id, deleted } of world.nouns()) {
		if (deleted) continue
		const start = nounPlace(world, id)
		for (const steps of leaves(start.type)) {
			const place = along(start, steps)
			if (!place) continue
			add(place)
			for (const { target } of refReferences(place.type)) {
				const list = nounPlace(world, target)
				const identity = list.type?.type === 'list' && list.type.identity !== undefined ? placeField(world, list, { id: list.type.identity, key: undefined }) : undefined
				if (identity) join(place, identity)
			}
		}
	}

	/** 存進 `into` 的是 `value`：不再有欄位的每一個地方各自連。 */
	const store = (into: Place | undefined, value: unknown, items?: Item): void => {
		for (const steps of leaves(into?.type)) {
			const place = into && along(into, steps)
			for (const from of place ? origins(world, value, items, steps) : []) join(place!, from)
		}
	}
	for (const { kind, id, deleted } of world.resources) {
		if (kind !== 'operation' || deleted) continue
		for (const { changes } of operationParts(world, id)?.outcomes ?? []) for (const [noun, effects] of changes) for (const { entry } of effects) {
			const target = nounPlace(world, noun)
			const change = listChange(entry)
			if (!change) {
				store(target, entry)
				continue
			}
			const fields = (set: Readonly<Record<string, unknown>>, items?: Item) => {
				for (const [field, value] of Object.entries(set)) store(placeField(world, target, { id: field, key: undefined }), value, items)
			}
			fields(change.change?.set ?? {}, itemOf(world, noun, MAPPED_ITEM))
			for (const item of change.add) if (isRecord(item) && isRecord(item.record)) fields(item.record)
		}
	}
	const groups = new Map<string, Place[]>()
	for (const [key, place] of places) {
		const at = root(key)
		groups.set(at, [...groups.get(at) ?? [], place])
	}
	const groupAt = (place: Place): readonly Place[] => parents.has(placeKey(place)) ? groups.get(root(placeKey(place)))! : [place]
	return { groupAt, groupOf: noun => groupAt(nounPlace(world, noun)) }
}
