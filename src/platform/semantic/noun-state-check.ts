import type { Diagnostic } from '../../domain/validation'
import { definedByOf } from './defined-by'
import { operationName } from './examples-check'
import type { ExpressionWorld, WorldNoun } from './expression-world'
import { listIntegrityProblems } from './list-integrity'
import { INITIAL_FIELD, initialPath, initialProblems, initialSchemaValue, OUTSIDE_FIELD, PER_FIELD, perTarget, validateNounState } from './noun-state'
import { refReferences, type StoredListType } from './noun-type'
import { nounUses } from './operation-returns'

/**
 * 狀態模型的欄位裡，要讀別的資源才看得出來的錯（17 §9.2 標 4a (1) 的 B 級〔共識：D554、D560、D563〕）：
 *
 * | 代碼 | 什麼時候 |
 * | --- | --- |
 * | `noun.per_target_missing`、`noun.per_deleted`、`noun.per_target_stored` | `per` 指到的不存在（或種類不對）、已軟刪除、是存下來的名詞；Lifecycle 的是 `lifecycle.` 開頭 |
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

/** 這份 `per` 指得對不對。`resolve` 是衍生索引的節點：種類和是不是已刪除。 */
export function perFindings(world: ExpressionWorld, holder: 'noun' | 'lifecycle', per: unknown, resolve: (id: string) => Readonly<{ kind: string; deleted: boolean }> | undefined): readonly NounStateFinding[] {
	const target = perTarget(per)
	if (!target) return []
	const wanted = target.kind === 'noun' ? 'noun' : 'Lifecycle'
	const node = resolve(target.id)
	const at = { path: target.path, target: target.id }
	if (node?.kind !== target.kind) return [{ code: `${holder}.per_target_missing`, message: `per names ${target.id}, ${node ? `a ${node.kind}, not a ${wanted}` : 'which does not exist'}. Name the ${wanted} that says whose data this is, or write "system" when the whole system has only one (17 §1.1).`, ...at }]
	const noun = target.kind === 'noun' ? world.noun(target.id) : undefined
	const shown = noun ? world.keyOf(noun.id) ?? noun.id : lifecycleName(world, target.id)
	if (node.deleted) return [{ code: `${holder}.per_deleted`, message: `per names the ${wanted} ${shown}, which is deleted: restore it, or name another one (17 §1.1).`, ...at }]
	if (noun && isStoredNoun(world, noun)) {
		const changing = nounUses(world).changes.get(noun.id)
		const why = changing ? `the operation${changing.length === 1 ? '' : 's'} ${changing.map(id => operationName(world, id)).join(', ')} change${changing.length === 1 ? 's' : ''} it` : `it has ${Object.hasOwn(noun.data, INITIAL_FIELD) ? INITIAL_FIELD : OUTSIDE_FIELD}`
		return [{ code: `${holder}.per_target_stored`, message: `per names ${shown}, which is stored data (${why}). The noun that says which subject it is can only be a param, a choice or a noun of for: name such a noun, for example the ID that the callers pass (17 §1.1).`, ...at }]
	}
	return []
}

/** 名詞的 `per`、`outside`、`initial`。 */
export function nounStateFindings(world: ExpressionWorld, id: string, resolve: (id: string) => Readonly<{ kind: string; deleted: boolean }> | undefined): readonly NounStateFinding[] {
	const noun = world.noun(id)
	if (!noun) return []
	const { data } = noun
	const found: NounStateFinding[] = []
	const changing = nounUses(world).changes.get(id)
	if (Object.hasOwn(data, PER_FIELD)) {
		found.push(...perFindings(world, 'noun', data.per, resolve))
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
