import { claimConditions, happensWith, mapHappens, type RuleClaim } from '../claim-format'
import type { ExpressionWorld } from '../expression-world'
import { flowsOf } from './flows'
import { operationParts, type OperationParts, type OutcomePart } from './parts'
import { wordKind, type Relevant } from './relevant'
import { environmentTouches, lifecycleSubject, mayRunOut, operationTouches, ownerOf } from './subjects'
import { nounPlace } from './terms'
import { isIdentity, placesIn } from './values'

/**
 * 別的主體做的事有沒有關係（17 §5.1「要放幾個主體」〔共識：D555〕）：有的話，只放一個不能說成立，也不能說走不到。回答是哪幾種主體；空的是沒有關係。
 *
 * **預設有關係，證得出沒有才不放。** 相關的操作和環境事件（`relevant.ts` 推出來的）裡，每一個碰得到主張說的那種主體的，都當成別的那一個也會做，看它留下來的東西有沒有主張說的那一個看得到的（{@link outside}）；一樣都沒有才是沒有關係。
 *
 * 主張沒有說到的那幾種，自己的資料和主張有關、名字有地方讀到，或建立它會順便改到別的資料時有關係。都沒有的只看有沒有，是哪一個沒有差別。
 */
export function othersMatter(world: ExpressionWorld, relevant: Relevant, claim: RuleClaim): readonly string[] {
	const { subjects: about } = relevant.claim
	const found = new Set<string>()
	const operations = [...relevant.operations.keys()].flatMap(id => operationParts(world, id) ?? [])
	const read = namesRead(relevant, operations, claim)
	const assumes = claimConditions(claim.claim).includes('assume')
	/** 相關的操作用 `fresh` 挑、值用得完的那幾組裡的名詞。 */
	const pooled = new Set(operations.flatMap(({ outcomes }) => outcomes.flatMap(({ outcome }) => outcome.choices ?? [])).filter(({ noun, fresh }) => fresh && mayRunOut(world, noun)).flatMap(({ noun }) => flowsOf(world).groupOf(noun)).map(place => place.noun))
	if (about.size > 1) for (const subject of about) found.add(subject)

	for (const noun of relevant.nouns.keys()) {
		const own = ownerOf(world, noun)
		if (own.kind === 'subject' && !about.has(own.subject)) found.add(own.subject)
	}
	for (const lifecycle of relevant.lifecycles.keys()) {
		const subject = lifecycleSubject(world, lifecycle)
		if (subject !== undefined && !about.has(subject)) found.add(subject)
	}
	// 是哪一個有差別：名字有地方讀到，同一個建立過就不能再建立，也看得出來。
	for (const subject of relevant.subjects.keys()) if (!about.has(subject) && read.has(subject)) found.add(subject)
	for (const parts of operations) {
		const { subjects } = operationTouches(world, parts.operation.id)
		// `assume` 只說主張的那一個：它不會做的事，別的做得到，做了可能誰都不知道會變成什麼（§1.5）。沒有 `assume` 時每一個做得到的事都一樣，只看那一個就看得到。
		for (const subject of subjects) if (about.has(subject) && (assumes || outside(world, relevant, pooled, parts, subject))) found.add(subject)
		// 建立一種主體，順便改到相關的資料，或用掉值：已經有了之後，還可以再建立。
		for (const { outcome, changes } of parts.outcomes) {
			const born = outcome.creates === undefined ? undefined : lifecycleSubject(world, outcome.creates)
			if (born === undefined || about.has(born)) continue
			if ([...changes.keys()].some(noun => placed(world, relevant, noun)) || (outcome.events ?? []).some(event => relevant.lifecycles.has(event.lifecycleId)) || usesUp(world, relevant, pooled, { outcome, changes })) found.add(born)
		}
	}
	for (const event of relevant.environment) {
		const own = lifecycleSubject(world, event.lifecycle)
		// 事件改的是它自己那份 Lifecycle：屬於別種主體或整個系統時，條件讀到的每一種，換成別的那一個也做得到。
		for (const subject of environmentTouches(world, event).subjects) if (!about.has(subject) || own !== subject) found.add(subject)
	}
	return [...found].sort()
}

/** 值放在狀態裡的名詞。 */
const placed = (world: ExpressionWorld, relevant: Relevant, noun: string): boolean => relevant.nouns.has(noun) && ownerOf(world, noun).kind !== 'none'

/**
 * 用掉了值，別人就挑不到，又看得出來（17 §1.1、D585 (4)）：
 *
 * - 用 `fresh` 挑值用得完的，改到和它同一組的名詞或清單，或建立名字在那一組的主體（D556）。
 * - 用不完的，被用掉就看得出來時（`relevant.ts` 的 `spent`）：用 `fresh` 挑、放進清單的識別欄位、當成建立的主體的名字，都算用掉。
 *   照字面比，所以 enum 和文字算同一種（D587 (1)）。
 */
function usesUp(world: ExpressionWorld, { spent }: Relevant, pooled: ReadonlySet<string>, { outcome, changes }: Pick<OutcomePart, 'outcome' | 'changes'>): boolean {
	const counted = (type: unknown): boolean => {
		const kind = wordKind(world, type)
		return kind !== undefined && spent.has(kind)
	}
	const counts = (noun: string | undefined): boolean => noun !== undefined && counted(world.noun(noun)?.type)
	const born = outcome.creates === undefined ? undefined : lifecycleSubject(world, outcome.creates)
	if ([...changes.keys(), ...born === undefined ? [] : [born]].some(noun => pooled.has(noun))) return true
	return (outcome.choices ?? []).some(({ noun, fresh }) => fresh && (mayRunOut(world, noun) || counts(noun)))
		|| counts(born)
		|| [...changes.keys()].some(noun => placesIn(nounPlace(world, noun)).some(place => isIdentity(world, place) && counted(place.type)))
}

/**
 * 別的 `subject` 做這個操作，留下來的東西主張說的那一個看不看得到：
 *
 * - 改到的相關資料、觸發的相關 Lifecycle，不屬於這種主體。
 * - 建立了別種主體：之後的事可能就是它做的。
 * - 用掉一個值，這一個就挑不到了（{@link usesUp}）。
 *
 * 都沒有時，它只改了自己的資料：主張說的那一個自己做同樣的事，共用的資料也一樣，會不會走到「不知道會變成什麼」也一樣，所以只看那一個就看得到（`assume` 會讓兩個不一樣，由呼叫的地方看）。
 *
 * 和 `relevant.ts` 的每一種關係對應：讀到的（條件、決策表、`effect`、`choices` 的限制、清單）只決定做不做得到和改成什麼，經過上面幾種才看得到；`whenUnavailable`、`whenExists` 換過去的是同一個操作的另一個結果，每一個結果都看。
 */
function outside(world: ExpressionWorld, relevant: Relevant, pooled: ReadonlySet<string>, parts: OperationParts, subject: string): boolean {
	const own = (noun: string): boolean => {
		const owner = ownerOf(world, noun)
		return owner.kind === 'subject' && owner.subject === subject
	}
	return parts.outcomes.some(({ outcome, changes }) => {
		const born = outcome.creates === undefined ? undefined : lifecycleSubject(world, outcome.creates)
		return [...changes.keys()].some(noun => placed(world, relevant, noun) && !own(noun))
			|| (outcome.events ?? []).some(event => relevant.lifecycles.has(event.lifecycleId) && lifecycleSubject(world, event.lifecycleId) !== subject)
			|| (outcome.creates !== undefined && born !== subject)
			|| usesUp(world, relevant, pooled, { outcome, changes })
	})
}

/** 這次給的或挑的，被哪些地方讀到：條件、`choices` 的限制、相關的 `effect`，和主張的 `with`。 */
function namesRead(relevant: Relevant, operations: readonly OperationParts[], claim: RuleClaim): ReadonlySet<string> {
	const found = new Set<string>()
	for (const parts of operations) for (const reads of [...parts.conditions.map(part => part.reads), ...parts.outcomes.flatMap(part => [...part.limits.map(limit => limit.reads), ...[...part.changes].flatMap(([noun, effects]) => relevant.nouns.has(noun) ? effects.map(effect => effect.reads) : [])])]) for (const noun of reads.given) found.add(noun)
	for (const field of claimConditions(claim.claim)) mapHappens(claim.claim[field], '', (node) => {
		for (const [noun] of happensWith(node)) found.add(noun)
		return node
	})
	return found
}
