import type { Diagnostic } from '../../domain/validation'
import { definedByOf } from './defined-by'
import { operationName } from './examples-check'
import type { ExpressionWorld, WorldNoun } from './expression-world'
import { listIntegrityProblems } from './list-integrity'
import { INITIAL_FIELD, initialPath, initialProblems, initialSchemaValue, OUTSIDE_FIELD, PER_FIELD, PER_SYSTEM, perTarget, validateNounState } from './noun-state'
import { refReferences, type StoredListType } from './noun-type'
import { nounUses } from './operation-returns'

/**
 * 狀態模型的欄位裡，要讀別的資源才看得出來的錯（17 §9.2 標 4a (1) 的 B 級〔共識：D554、D560、D563〕）：
 *
 * | 代碼 | 什麼時候 |
 * | --- | --- |
 * | `noun.per_target_missing`、`noun.per_deleted`、`noun.per_target_stored` | `per` 指到的不存在（或種類不對）、已軟刪除、是存下來的名詞；Lifecycle 的是 `lifecycle.` 開頭 |
 * | `noun.per_cycle` | `per` 指到自己，或沿 `per` 繞回自己；Lifecycle 的是 `lifecycle.` 開頭（D567） |
 * | `noun.per_target_unsuitable` | `per` 的 `nounId` 指到由定義算出的、清單、`record`、`set` 或沒有型別的名詞；Lifecycle 的是 `lifecycle.` 開頭（D567） |
 * | `lifecycle.per_duplicate` | 兩份以上沒有刪除的 Lifecycle 的 `per` 直接指到同一個名詞，每一份都報（D569） |
 * | `noun.per_not_allowed` | 不能寫 `per` 的名詞寫了：沒有操作會改，也不是 `outside` |
 * | `noun.outside_changed` | 有操作會改 `outside: "fixed"` 的名詞 |
 * | `noun.initial_type`、`noun.initial_ref_missing` | `initial` 不合沿用的型別；`ref` 指到的那份清單的 `initial` 沒有那一筆 |
 *
 * 都要寫了新欄位才會出現，既有的規格不會多出來（D560 (5)）。
 */

export type NounStateFinding = Diagnostic & Readonly<{ target?: string }>

/** 存下來的名詞（17 §1.1）：有操作的結果會改它，或寫了 `initial` 或 `outside`。 */
export function isStoredNoun(world: ExpressionWorld, noun: WorldNoun): boolean {
	return nounUses(world).changes.has(noun.id) || Object.hasOwn(noun.data, INITIAL_FIELD) || Object.hasOwn(noun.data, OUTSIDE_FIELD)
}

/** 訊息裡怎麼稱呼一份 Lifecycle：主體的名稱（它沒有整個 Workspace 的 `key`），讀不到時是 ID。 */
export function lifecycleName(world: ExpressionWorld, id: string): string {
	const title = world.lifecycle(id)?.model?.doc.subject.title
	return title === undefined ? id : JSON.stringify(title)
}

/** 說不出是哪一個主體的名詞（D567）：由定義算出的、清單、沒有型別的。說得出來時是 undefined。`per.nounId` 另外不收 {@link SEVERAL_IN_ONE}。 */
export function whyNotIdentity(noun: WorldNoun): string | undefined {
	if (definedByOf(noun.data)) return 'is computed from other data, so it is not a value that someone gives'
	if (!noun.type) return Object.hasOwn(noun.data, 'type') ? undefined : 'has no type, so nothing says which values it takes'
	return noun.type.type === 'list' ? 'is a list, which holds many items and names none of them' : undefined
}

/** 一個值裡有好幾個的型別，`per.nounId` 不收：說不出是哪一個。主張的 `for` 收，每一個合型別的值各問一次，一個值就是一組（D567 (2)(3)）。 */
const SEVERAL_IN_ONE: Readonly<Record<string, string>> = { record: 'is a record, which has several values', set: 'is a set, which holds several values' }

/**
 * 這份 `per` 說的最後是哪一個主體（17 §1.1）：指到 Lifecycle 時沿它的 `per` 一直走，走到沒有寫 `per` 的 Lifecycle、`nounId` 的名詞或 `"system"`，回傳那個 ID 或 `"system"`；
 * 同一個答案就是同一個主體〔推得：D560 (2)〕。Lifecycle 自己是哪一個主體，用 `{ lifecycleId: <它> }` 問。沒有寫、指到不存在、已刪除或讀不懂的，都說不出來，是 undefined；
 * Lifecycle 之間繞成圈也是。`nounId` 的名詞就是終點，不再沿它自己的 `per` 走，所以經過名詞的圈不會是 undefined（那是 B 級的錯，由 {@link perFindings} 報）。
 */
export function finalSubject(world: ExpressionWorld, per: unknown): string | undefined {
	const seen = new Set<string>()
	let at = per
	while (at !== PER_SYSTEM) {
		const target = perTarget(at)
		if (!target || seen.has(target.id)) return undefined
		if (target.kind === 'noun') return world.noun(target.id)?.deleted === false ? target.id : undefined
		const lifecycle = world.lifecycle(target.id)
		if (!lifecycle?.model || lifecycle.deleted) return undefined
		if (lifecycle.model.doc.per === undefined) return target.id
		seen.add(target.id)
		at = lifecycle.model.doc.per
	}
	return PER_SYSTEM
}

/** 從這裡沿 `per` 走，走得回來時是經過的每一個（頭尾都是自己）的名稱；走到不存在的、已刪除的或沒有 `per` 的就停，自己已刪除時也不算圈。 */
function perCycle(world: ExpressionWorld, holder: string, per: unknown): readonly string[] | undefined {
	if ((world.noun(holder) ?? world.lifecycle(holder))?.deleted) return undefined
	const names = [nameOf(world, holder)]
	const seen = new Set<string>()
	let target = perTarget(per)
	while (target && !seen.has(target.id)) {
		const { id, kind } = target
		names.push(nameOf(world, id))
		if (id === holder) return names
		seen.add(id)
		const noun = kind === 'noun' ? world.noun(id) : undefined
		const lifecycle = kind === 'lifecycle' ? world.lifecycle(id) : undefined
		target = noun && !noun.deleted ? perTarget(noun.data.per) : lifecycle && !lifecycle.deleted ? perTarget(lifecycle.model?.doc.per) : undefined
	}
	return undefined
}
const nameOf = (world: ExpressionWorld, id: string) => world.noun(id) ? world.keyOf(id) ?? id : lifecycleName(world, id)

/** 這份 `per` 指得對不對。`id` 是寫它的名詞或 Lifecycle。`resolve` 是衍生索引的節點：種類和是不是已刪除。 */
export function perFindings(world: ExpressionWorld, holder: 'noun' | 'lifecycle', id: string, per: unknown, resolve: (id: string) => Readonly<{ kind: string; deleted: boolean }> | undefined): readonly NounStateFinding[] {
	const target = perTarget(per)
	if (!target) return []
	const wanted = target.kind === 'noun' ? 'noun' : 'Lifecycle'
	const node = resolve(target.id)
	const at = { path: target.path, target: target.id }
	if (node?.kind !== target.kind) return [{ code: `${holder}.per_target_missing`, message: `per names ${target.id}, ${node ? `a ${node.kind}, not a ${wanted}` : 'which does not exist'}. Name the ${wanted} that says whose data this is, or write "system" when the whole system has only one (17 §1.1).`, ...at }]
	const noun = target.kind === 'noun' ? world.noun(target.id) : undefined
	const shown = noun ? world.keyOf(noun.id) ?? noun.id : lifecycleName(world, target.id)
	if (node.deleted) return [{ code: `${holder}.per_deleted`, message: `per names the ${wanted} ${shown}, which is deleted: restore it, or name another one (17 §1.1).`, ...at }]
	const cycle = perCycle(world, id, per)
	if (cycle) return [{ code: `${holder}.per_cycle`, message: `per ${cycle.length === 2 ? 'names itself' : `leads back to where it starts: ${cycle.join(' → ')}`}, so it never says whose data this is. ${holder === 'lifecycle' ? 'A Lifecycle that is its own kind of subject needs no per: remove per' : 'Name the Lifecycle or the noun that says which subject it is, or write "system" when the whole system has only one'}${cycle.length === 2 ? '' : ', here or on another one of these'} (17 §1.1).`, ...at }]
	if (noun && isStoredNoun(world, noun)) {
		const changing = nounUses(world).changes.get(noun.id)
		const why = changing ? `the operation${changing.length === 1 ? '' : 's'} ${changing.map(id => operationName(world, id)).join(', ')} change${changing.length === 1 ? 's' : ''} it` : `it has ${Object.hasOwn(noun.data, INITIAL_FIELD) ? INITIAL_FIELD : OUTSIDE_FIELD}`
		return [{ code: `${holder}.per_target_stored`, message: `per names ${shown}, which is stored data (${why}). The noun that says which subject it is can only be a param, a choice or a noun of for: name such a noun, for example the ID that the callers pass (17 §1.1).`, ...at }]
	}
	const why = noun && (whyNotIdentity(noun) ?? (noun.type && SEVERAL_IN_ONE[noun.type.type]))
	if (why) return [{ code: `${holder}.per_target_unsuitable`, message: `per names ${shown}, but it ${why}, so it cannot say which subject this is. Name a noun with one plain value that is a param, a choice or a noun of for, for example the ID that the callers pass (17 §1.1).`, ...at }]
	return []
}

/**
 * 同一個名詞指的主體，最多一份 Lifecycle 直接寫 `per: { nounId }`（17 §1.1〔共識：D569〕）：好幾份都寫時說的是同一個主體，一份建立之後其他的永遠建立不了。
 * `holders` 是 `per` 直接指到這個名詞、沒有刪除的 Lifecycle；自己不在裡面（已刪除）或只有自己時沒有事。
 */
export function sharedSubjectFindings(world: ExpressionWorld, id: string, per: unknown, holders: readonly string[]): readonly NounStateFinding[] {
	const target = perTarget(per)
	if (target?.kind !== 'noun' || holders.length < 2 || !holders.includes(id)) return []
	const noun = world.keyOf(target.id) ?? target.id
	const others = holders.filter(holder => holder !== id).sort().map(holder => `${lifecycleName(world, holder)} (${holder})`)
	return [{ code: 'lifecycle.per_duplicate', message: `per names ${noun}, and so does the per of ${others.join(', ')}, so all of them are about the same subject, and once an operation creates it for one of them, creating it for another always finds that it already exists. Keep { nounId } on one of them. Another side of the same subject (such as the payment of an order) says per: { lifecycleId: <that one> } instead: it starts together with the subject and needs no creates, so "not paid yet" is a state of it too. Something that is another kind of subject has an ID of its own: name that noun, for example paymentId (17 §1.1, D569).`, path: target.path, target: target.id }]
}

/** 名詞的 `per`、`outside`、`initial`。 */
export function nounStateFindings(world: ExpressionWorld, id: string, resolve: (id: string) => Readonly<{ kind: string; deleted: boolean }> | undefined): readonly NounStateFinding[] {
	const noun = world.noun(id)
	if (!noun) return []
	const { data } = noun
	const found: NounStateFinding[] = []
	const changing = nounUses(world).changes.get(id)
	if (Object.hasOwn(data, PER_FIELD)) {
		found.push(...perFindings(world, 'noun', id, data.per, resolve))
		const why = definedByOf(data)
			? 'it is computed by definedBy, so it belongs to whatever it is computed from'
			: changing || Object.hasOwn(data, OUTSIDE_FIELD) ? undefined : 'no operation changes it'
		if (why) found.push({ code: 'noun.per_not_allowed', path: `/${PER_FIELD}`, message: `per says whose data a changing noun is, but ${world.keyOf(id) ?? id} does not need it: ${why}. Remove per, or list the noun in the changes of the outcome that changes it, or write outside: "fixed" or "free" when something outside decides it (17 §1.1).` })
	}
	if (data.outside === 'fixed' && changing) found.push({ code: 'noun.outside_changed', path: `/${OUTSIDE_FIELD}`, message: `outside: "fixed" says that ${world.keyOf(id) ?? id} never changes, but the operation${changing.length === 1 ? '' : 's'} ${changing.map(operation => operationName(world, operation)).join(', ')} list${changing.length === 1 ? 's' : ''} it in changes. Remove outside, or take the noun out of those changes (17 §4).` })
	found.push(...initialFindings(world, noun))
	return found
}

/** `initial` 對照沿用的型別和 ref 指到的清單。自己寫的部分就不對時（A 級）不看，沿用的型別換不成時由型別自己報。 */
function initialFindings(world: ExpressionWorld, noun: WorldNoun): readonly NounStateFinding[] {
	const { data, type } = noun
	if (!Object.hasOwn(data, INITIAL_FIELD) || !type || validateNounState(data).length > 0) return []
	const problems = initialProblems(data.initial, type, world)
	if (problems.length > 0) return problems.map(({ path, message }) => ({ code: 'noun.initial_type', path, message: `${message}. The type comes from another noun; write a value that fits it (17 §9.1).` }))
	if (data.initial === null) return []
	const own = { id: noun.id, key: world.keyOf(noun.id) ?? noun.id, type, value: initialSchemaValue(data.initial, type, world), at: initialPath }
	// 只看對方也寫了 `initial` 的：沒寫的不知道有哪幾筆。
	const targets = [...new Set(refReferences(type).map(reference => reference.target))].filter(id => id !== noun.id).flatMap((id) => {
		const list = world.noun(id)
		if (!list || list.deleted || list.type?.type !== 'list' || !Object.hasOwn(list.data, INITIAL_FIELD) || initialProblems(list.data.initial, list.type, world).length > 0) return []
		return [{ id, key: world.keyOf(id) ?? id, type: list.type as StoredListType, value: initialSchemaValue(list.data.initial, list.type, world), at: () => '', checkedAlone: true }]
	})
	return listIntegrityProblems([own, ...targets])
		.filter(problem => problem.kind === 'missing' && problem.path !== '')
		.map(({ path, message }) => ({ code: 'noun.initial_ref_missing', path, message: `${message} Add the item to the initial of that list, or point to one that is there (17 §9.1).` }))
}
