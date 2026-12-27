import { ruleClaims, type RuleClaim } from '../../src/platform/semantic/claim-format'
import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { ExpressionWorld } from '../../src/platform/semantic/expression-world'
import { indexWorld } from '../../src/platform/semantic/index-contributors'
import { relevantTo, type Relevant } from '../../src/platform/semantic/state-model/relevant'
import { claimsWorkspace, FEATURE, type Json, rule, stateIndex } from './state-model'

// 「哪些算相關」（17 §6）的測試共用的：建一份規格，把結果裡的 ID 換回名稱來比。

export type RelevanceSpace = Readonly<{
	world: ExpressionWorld
	/** 名稱 → ID。 */
	id: (name: string) => string
	/** ID → 名稱，照名稱排好。 */
	names: (ids: Iterable<string>) => readonly string[]
	claim: (key?: string) => RuleClaim
	relevant: (claim?: string) => Relevant
	/** 相關的東西的名稱，一種一行；空的不寫。 */
	about: (claim?: string) => Readonly<Record<string, string>>
	/** 為什麼相關：`第幾點 從誰`。 */
	why: (name: string, claim?: string) => string | undefined
}>

export async function relevanceSpace(cleanup: string[], operations: readonly SemanticOperation[], claims: Json): Promise<RelevanceSpace> {
	const space = await claimsWorkspace(cleanup, [FEATURE, ...operations, rule('tmp:claims', { expression: { claims } })])
	const world = indexWorld(await stateIndex(space))
	const byId = new Map(Object.entries(space.ids).map(([alias, id]) => [id, alias.slice(4)]))
	const id = (name: string) => space.ids[`tmp:${name}`]!
	const names = (ids: Iterable<string>) => [...ids].map(item => byId.get(item) ?? item).sort()
	const stored = ruleClaims(world.rules().find(item => item.id === id('claims'))!.data.expression)
	const claim = (key = 'c') => stored.find(item => item.key === key)!
	const relevant = (key?: string) => relevantTo(world, claim(key))
	return {
		world,
		id,
		names,
		claim,
		relevant,
		about: (key) => {
			const { nouns, lifecycles, operations: found, subjects, unplaced, ownerMissing } = relevant(key)
			return Object.fromEntries(Object.entries({ nouns: nouns.keys(), lifecycles: lifecycles.keys(), operations: found.keys(), subjects: subjects.keys(), unplaced, ownerMissing }).map(([kind, ids]) => [kind, names(ids).join(' ')]).filter(([, text]) => text !== ''))
		},
		why: (name, key) => {
			const { nouns, lifecycles, operations: found, subjects } = relevant(key)
			const reason = nouns.get(id(name)) ?? lifecycles.get(id(name)) ?? found.get(id(name)) ?? subjects.get(id(name))
			return reason && [reason.point, ...(reason.from === undefined ? [] : names([reason.from]))].join(' ')
		},
	}
}
