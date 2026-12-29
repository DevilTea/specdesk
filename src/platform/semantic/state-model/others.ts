import type { ExpressionWorld } from '../expression-world'
import { operationParts } from './parts'
import type { Relevant } from './relevant'
import { creatorsOf, environmentTouches, lifecycleSubject, operationTouches, ownerOf } from './subjects'

/**
 * 別的主體做的事有沒有關係（17 §5.1「要放幾個主體」〔共識：D555〕）：有的話，只放一個不能說成立，也不能說走不到。回答是哪幾種主體；空的是沒有關係。
 *
 * 看不出來時當成有：放一個就夠，要主張只說一種主體、牽連到的資料都屬於它或整個系統，而且碰到主體的操作不會改到別人也看得到的資料。
 */
export function othersMatter(world: ExpressionWorld, relevant: Relevant): readonly string[] {
	const { subjects: about } = relevant.claim
	const found = new Set<string>()
	if (about.size > 1) for (const subject of about) found.add(subject)
	/** 放值的資料（和狀態）屬於誰；整個系統的是 undefined。 */
	const owner = (noun: string) => {
		const own = ownerOf(world, noun)
		return own.kind === 'subject' ? own.subject : undefined
	}
	for (const noun of relevant.nouns.keys()) {
		const subject = owner(noun)
		if (subject !== undefined && !about.has(subject)) found.add(subject)
	}
	for (const lifecycle of relevant.lifecycles.keys()) {
		const subject = lifecycleSubject(world, lifecycle)
		if (subject !== undefined && !about.has(subject)) found.add(subject)
	}
	for (const operation of relevant.operations.keys()) {
		const parts = operationParts(world, operation)
		if (!parts) continue
		const touches = operationTouches(world, operation)
		const mine = [...touches.subjects].filter(subject => about.has(subject))
		for (const { outcome, changes } of parts.outcomes) {
			const born = outcome.creates === undefined ? undefined : lifecycleSubject(world, outcome.creates)
			const nouns = [...changes.keys()].filter(noun => relevant.nouns.has(noun) && ownerOf(world, noun).kind !== 'none')
			const moved = (outcome.events ?? []).map(event => event.lifecycleId).filter(lifecycle => relevant.lifecycles.has(lifecycle))
			// 改到的不只屬於主張說的那一種：別的主體做，也看得到。
			const shared = (own: ReadonlySet<string>) => nouns.some(noun => !own.has(owner(noun) ?? '')) || moved.some(lifecycle => !own.has(lifecycleSubject(world, lifecycle) ?? ''))
			if (mine.length > 0 && shared(about)) for (const subject of mine) found.add(subject)
			// 建立一種主體，順便改到相關的資料：已經有了之後，還可以再建立。
			if (born !== undefined && !about.has(born) && shared(new Set())) found.add(born)
		}
	}
	for (const event of relevant.environment) for (const subject of environmentTouches(world, event).subjects) if (!about.has(subject)) found.add(subject)
	// 主張沒有說到的主體，只看有沒有；它的名字有地方讀到時，是哪一個就有差別。
	const given = new Set([...relevant.operations.keys()].flatMap((operation) => {
		const parts = operationParts(world, operation)
		return parts ? [...parts.conditions.map(part => part.reads), ...parts.outcomes.flatMap(part => [...part.limits.map(limit => limit.reads), ...[...part.changes].flatMap(([noun, effects]) => relevant.nouns.has(noun) ? effects.map(effect => effect.reads) : [])])].flatMap(reads => [...reads.given]) : []
	}))
	for (const subject of relevant.subjects.keys()) if (!about.has(subject) && given.has(subject)) found.add(subject)
	// 沒有操作建立、主張又沒有說的，一開始就全部都在；是哪一個沒有差別。
	return [...found].filter(subject => about.has(subject) || relevant.subjects.has(subject) || creatorsOf(world, subject).length > 0).sort()
}
