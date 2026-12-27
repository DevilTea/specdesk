import type { Diagnostic } from '../../domain/validation'
import type { ExpressionWorld } from './expression-world'
import { lifecycleName } from './noun-state-check'
import { PER_SYSTEM, perTarget } from './noun-state'
import type { StoredOutcome } from './operation'
import { operationName } from './examples-check'

/**
 * 操作的結果建立主體時，要看 Lifecycle 的 `per` 才看得出來的錯（17 §1.1、§1.2、§1.4、§9.2 標 4a (1) 的 B 級〔共識：D557、D563〕）：
 *
 * | 代碼 | 什麼時候 |
 * | --- | --- |
 * | `operation.creates_unnamed` | Lifecycle 寫了 `per` 的 `nounId`，那個名詞不在操作的 `params`，也不在這個結果的 `choices`：不知道建立的是哪一個 |
 * | `operation.creates_shared_subject` | Lifecycle 的 `per` 指到另一份 Lifecycle 或 `"system"`：跟著那個主體一起開始，不能再建立 |
 * | `operation.when_exists_effects` | `whenExists` 指的失敗結果列了 `changes`、`events`、`creates`、`choices`：那時什麼都不做，列了不會發生 |
 * | `operation.when_exists_unused` | 寫了 `whenExists` 卻用不到：這個結果沒有 `creates`，或指出主體的名詞是這個結果 `fresh` 挑的 |
 * | `operation.when_exists_not_named` | `whenExists` 寫在不是用名詞指出來的主體上（Lifecycle 沒有 `per` 的 `nounId`）：每次都是新的一個，不會已經有了 |
 *
 * 都要寫了新欄位（`per`、`whenExists`）才會出現（D560 (5)）。Lifecycle 不存在、讀不懂或已刪除時不看，那裡另外報。呼叫端先確認過操作的內容合法、沒有刪除。
 */
export type CreatesFinding = Diagnostic & Readonly<{ level: 'error'; target?: string }>

/** 建立的那一種主體怎麼指：用名詞、跟著別的（另一份 Lifecycle、整個系統），或沒有寫（每次都是新的一個）。讀不到 Lifecycle 時是 undefined。 */
export function createdSubject(world: ExpressionWorld, outcome: StoredOutcome): Readonly<{ kind: 'noun'; noun: string }> | Readonly<{ kind: 'shared'; with: string }> | Readonly<{ kind: 'own' }> | undefined {
	const lifecycle = outcome.creates === undefined ? undefined : world.lifecycle(outcome.creates)
	const doc = lifecycle?.model?.doc
	if (!doc || lifecycle!.deleted) return undefined
	if (doc.per === PER_SYSTEM) return { kind: 'shared', with: 'the whole system (per: "system")' }
	const target = perTarget(doc.per)
	if (!target) return { kind: 'own' }
	return target.kind === 'noun' ? { kind: 'noun', noun: target.id } : { kind: 'shared', with: `the Lifecycle ${lifecycleName(world, target.id)}` }
}

/** `whenExists` 指的失敗結果不能列的欄位（17 §1.4 第 3 點）。 */
const NOTHING_HAPPENS = ['changes', 'events', 'creates', 'choices'] as const

export function createsFindings(world: ExpressionWorld, operationId: string): readonly CreatesFinding[] {
	const operation = world.operation(operationId)
	if (!operation || operation.deleted) return []
	const found: CreatesFinding[] = []
	const shown = operationName(world, operationId)
	const params = new Set(Array.isArray(operation.data.params) ? operation.data.params : [])
	for (const [index, outcome] of operation.outcomes.entries()) {
		const add = (code: string, field: string, message: string, target?: string) => found.push({ level: 'error', code: `operation.${code}`, path: `/outcomes/${index}/${field}`, message, ...(target === undefined ? {} : { target }) })
		const subject = createdSubject(world, outcome)
		const lifecycle = outcome.creates === undefined ? '' : `the Lifecycle ${lifecycleName(world, outcome.creates)}`
		const picked = subject?.kind === 'noun' ? outcome.choices?.find(choice => choice.noun === subject.noun) : undefined
		if (subject?.kind === 'shared') add('creates_shared_subject', 'creates', `The outcome ${outcome.key} of ${shown} creates a subject of ${lifecycle}, but its per says that it belongs to ${subject.with}, so it starts with that subject, in its initial state, and cannot be created again. Remove creates and describe "not started yet" as a state, or change the per of the Lifecycle (17 §1.2).`, outcome.creates)
		if (subject?.kind === 'noun' && !params.has(subject.noun) && !picked) {
			const noun = world.keyOf(subject.noun) ?? subject.noun
			add('creates_unnamed', 'creates', `The outcome ${outcome.key} of ${shown} creates a subject of ${lifecycle} without saying which one: its per names ${noun}, which is not in the params of ${shown} or in the choices of ${outcome.key}. When the caller gives it, add ${noun} to params; when the system picks it, add it to the choices of this outcome, with fresh: true when it is always a new one (17 §1.2).`, subject.noun)
		}
		if (outcome.whenExists === undefined) continue
		const instead = operation.outcomes.find(item => item.id === outcome.whenExists)
		const listed = instead ? NOTHING_HAPPENS.filter(field => Array.isArray(instead[field]) ? (instead[field] as readonly unknown[]).length > 0 : instead[field] !== undefined) : []
		if (listed.length > 0) add('when_exists_effects', 'whenExists', `When the subject already exists, ${shown} returns ${instead!.key} and does nothing else, but ${instead!.key} lists ${listed.join(', ')} (/outcomes/${operation.outcomes.indexOf(instead!)}), which would not happen. Remove ${listed.length > 1 ? 'them' : 'it'} from ${instead!.key}, or name a failure outcome that lists none of changes, events, creates and choices (17 §1.4).`, instead!.id)
		if (outcome.creates === undefined) add('when_exists_unused', 'whenExists', `whenExists says what the operation returns when the subject to create already exists, but ${outcome.key} creates nothing. Add creates to ${outcome.key}, or remove whenExists (17 §1.4).`)
		else if (picked?.fresh) add('when_exists_unused', 'whenExists', `whenExists is never used: ${outcome.key} picks ${world.keyOf(picked.noun) ?? picked.noun} with fresh: true, so the subject of ${lifecycle} it creates is always a new one. Remove whenExists, or remove fresh when the picked value may already exist (17 §1.4).`, picked.noun)
		else if (subject !== undefined && subject.kind !== 'noun') add('when_exists_not_named', 'whenExists', `whenExists is for a subject that a noun names, and ${lifecycle} has no per: { nounId }${subject.kind === 'own' ? ', so each time it creates another new subject that cannot already exist' : ''}. Write per: { nounId: <noun> } on ${lifecycle} when a param or a choice says which one it is, or remove whenExists (17 §1.4).`, outcome.creates)
	}
	return found
}
