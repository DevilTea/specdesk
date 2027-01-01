import type { ExpressionWorld } from '../expression-world'
import { flowsOf } from './flows'
import { creatorsOf, mayRunOut, ownerOf } from './subjects'
import { placeKey, type Place } from './terms'

/**
 * 值用得完的 `fresh`（17 §1.1〔共識：D556〕）：只避開同一組用過的值，全部用過就是挑不到。
 *
 * 一組是 `flows.ts` 連起來的（同一個名詞、原封不動存進去、`ref` 和它指的識別欄位）。用過的是現在的資料裡同組的值、由操作建立的主體的名字，和以前用 `fresh` 挑給組裡任何名詞的；這次的參數和同一個結果挑的其他值由挑的那一步加上去。
 */
export type Pool = Readonly<{
	/** 第幾組；記「以前挑過的」時用。 */
	index: number
	/** 這個名詞（當參數、當挑的值）在不在組裡。 */
	has: (noun: string) => boolean
	/** 組裡存下來的名詞和清單的欄位。 */
	stored: readonly Place[]
	/** 組裡指出主體、而且主體由操作建立的名詞。 */
	subjects: readonly string[]
}>

/** `fresh` 是相關的操作用 `fresh` 挑的名詞；回答每一個地方在哪一組，值用不完的沒有。 */
export function poolsOf(world: ExpressionWorld, fresh: Iterable<string>): (place: Place) => Pool | undefined {
	const pools = new Map<string, Pool>()
	let index = 0
	for (const noun of [...fresh].sort()) {
		if (pools.has(noun) || !mayRunOut(world, noun)) continue
		const places = flowsOf(world).groupOf(noun)
		const nouns = new Set(places.flatMap(place => place.fields.length === 0 ? [place.noun] : []))
		const pool: Pool = {
			index: index++,
			has: item => nouns.has(item),
			stored: places.filter(place => ownerOf(world, place.noun).kind !== 'none'),
			subjects: [...nouns].filter(item => creatorsOf(world, item).length > 0).sort(),
		}
		for (const place of places) pools.set(placeKey(place), pool)
	}
	return place => pools.get(placeKey(place))
}
