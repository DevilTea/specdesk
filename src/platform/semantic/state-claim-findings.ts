import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import type { DerivedIndex, ValidationContext, ValidationDiagnostic } from '../derived-index/index'
import { breather } from './breather'
import { claimNames, claimReason, type ClaimReason, type OutOfRangeView } from './claim-evidence'
import type { RuleClaim } from './claim-format'
import { specErrors, type SpecErrors } from './claim-errors'
import { activeClaimLimit } from './check-limits'
import { claimLimitText, withoutResult, type ClaimGate } from './claim-plan'
import { runClaim } from './claim-runner'
import { exampleColumnTarget, examplesOf } from './examples'
import { operationName } from './examples-check'
import type { ExpressionWorld } from './expression-world'
import { indexWorld } from './index-contributors'
import { lifecycleName } from './noun-state-check'
import { readStateClaim, stateClaimsOf, type StateClaimAnswer, type StateClaimSubject } from './state-claim'

/**
 * 狀態模型的主張的診斷（17 §5.4、§9.2〔共識：D501、D560、D563〕，計畫 4a (3)），分級照那兩張表：
 *
 * | 診斷碼 | 級 | 種類 | 位置 |
 * | --- | --- | --- | --- |
 * | `claim.counterexample` 主張不成立 | C | 已知矛盾 | 主張 |
 * | `claim.out_of_range_reached` 確定走得到的不合型別 | C | 已知矛盾 | 讓值超出的那個結果，`target` 是名詞 |
 * | `claim.check_incomplete` 沒有查完，帶 `reasons` | D | 檢查沒有完成 | 主張 |
 * | `claim.vacuous` 前提碰不到，或主體從來沒有建立過；不確定碰不碰得到的是檢查沒有完成 | D | 未完成 | 主張 |
 * | `noun.per_missing`、`noun.initial_missing` | D | 未完成 | 名詞 |
 * | `operation.subject_unclear`、`operation.exists_unhandled` | D | 未完成 | 操作；建立主體的結果 |
 * | `operation.creates_and_changes` 這種還不檢查 | D | 檢查沒有完成 | 操作，`target` 是主體 |
 *
 * - **只有主張牽連到才報**，所以沒有 `claims` 的規格一筆都不多（D560 (5)）。操作和名詞的提醒同一個地方只報一筆，列出牽連到它的主張（`claims`）；主張還沒有結果時先不算它。
 * - `operation.exists_unhandled` 看走到了沒有（原因裡有 `exists_unhandled`）：條件可能已經擋掉重複的，只看寫法分不出來。其他幾種看主張牽連到哪些（`state-claim.ts` 的 `ClaimGaps`）。
 * - 主張怎麼不成立、只在什麼範圍裡成立，寫在讀取的結果裡（`claim-evidence.ts`），診斷只帶原因。
 * - 只看幾個資源的驗證（`focused`）不問：索引只有一部分的規格，走狀態要看整份（`claim-slice.ts`）。
 */
export const CLAIM_COUNTEREXAMPLE = 'claim.counterexample'
export const CLAIM_OUT_OF_RANGE = 'claim.out_of_range_reached'
export const CLAIM_CHECK_INCOMPLETE = 'claim.check_incomplete'

/** 一條主張：在哪條 Rule，和它的元素 ID。 */
export type NamedClaim = Readonly<{ rule: string; claim: string }>

const found = new WeakMap<ValidationContext, Promise<ReadonlyMap<string, readonly ValidationDiagnostic[]>>>()
const NONE: ReadonlyMap<string, readonly ValidationDiagnostic[]> = new Map()

/** 一份索引裡狀態模型的主張的全部診斷，照檔案分；同一次驗證（同一個 `context`）只算一次。沒有結果的主張記在閘門裡。 */
export function stateClaimFindings(index: DerivedIndex, context: ValidationContext): Promise<ReadonlyMap<string, readonly ValidationDiagnostic[]>> {
	let known = found.get(context)
	if (!known) found.set(context, known = collect(index, context))
	return known
}

/** 問一條狀態模型的主張時的 {@link StateClaimSubject}：帶上它牽連到的錯。 */
export const stateSubject = (errors: SpecErrors, rule: string, claim: string): StateClaimSubject => ({ kind: 'stateClaim', rule, claim, invalid: errors.ids(rule, claim) })

async function collect(index: DerivedIndex, context: ValidationContext): Promise<ReadonlyMap<string, readonly ValidationDiagnostic[]>> {
	const { claims: gate, content } = context
	if (context.focused || !gate || !content) return NONE
	const world = indexWorld(index)
	const asked = world.rules().flatMap(rule => stateClaimsOf(world, rule).map(claim => ({ rule, claim })))
	if (asked.length === 0) return NONE
	const errors = specErrors(index, await content())
	const files = new Map(index.resources.map(resource => [resource.id, resource.file]))
	const all: ValidationDiagnostic[] = []
	const reminders = new Map<string, { item: Reminder; claims: Asked[] }>()
	const breathe = breather()
	for (const { rule, claim } of asked) {
		const answer = await answerOf(world, gate, stateSubject(errors, rule.id, claim.id), { node: rule.id, path: claim.path })
		await breathe()
		if (!answer) continue
		const base = { level: 'advisory' as const, file: rule.file, node: rule.id, path: claim.path }
		if (answer === 'skipped') {
			all.push({ ...base, kind: 'checkIncomplete', code: CLAIM_CHECK_INCOMPLETE, message: `${claimLimitText()}, so this claim was not checked (17 §5.6).`, reasons: [{ code: 'over_claim_limit', limit: activeClaimLimit() }] })
			continue
		}
		all.push(...ownFindings(world, answer, errors.of(rule.id, claim.id)).map(item => ({ ...base, ...item })))
		for (const item of remindersOf(world, answer)) {
			const key = JSON.stringify([item.code, item.node, item.path, item.target])
			const merged = reminders.get(key) ?? { item, claims: [] }
			merged.claims.push({ rule: rule.id, claim })
			// 先看到的那一條主張沒有給走法時，用後面的。
			if (!merged.item.reached?.path && item.reached?.path) merged.item = item
			reminders.set(key, merged)
		}
	}
	for (const { item: { about, ...item }, claims } of reminders.values()) {
		all.push({ level: 'advisory', ...item, file: files.get(item.node)!, message: `${about} ${item.kind === 'knownContradiction' ? 'Found while checking' : 'This affects'} ${shownClaims(claims)}.`, claims: claims.map(({ rule, claim }) => ({ rule, claim: claim.id })) })
	}
	return Map.groupBy(all, item => item.file!)
}

async function answerOf(world: ExpressionWorld, gate: ClaimGate, subject: StateClaimSubject, place: Readonly<{ node: string; path: string }>): Promise<StateClaimAnswer | 'skipped' | undefined> {
	const look = gate.look(world, subject, place)
	return look === 'skipped' ? look : withoutResult(look) ? undefined : readStateClaim(await runClaim(world, subject))
}

type Found = Readonly<{ kind: DiagnosticKind; code: string; message: string; reasons?: readonly ClaimReason[] }>

/** 主張自己的那幾筆。 */
function ownFindings(world: ExpressionWorld, answer: StateClaimAnswer, errors: ReadonlyMap<string, readonly ValidationDiagnostic[]>): readonly Found[] {
	if (answer.status === 'fails') {
		const why = answer.vacuous === 'subject' ? 'what it is about is never created, so it is never reached (17 §2, §5.4)' : answer.asked ? `no sequence reaches it for ${givenText(world, answer.asked)} (17 §5.4)` : 'the specification lets it be broken from the start (17 §5.4)'
		return [{ kind: 'knownContradiction', code: CLAIM_COUNTEREXAMPLE, message: `This claim does not hold: ${why}.${answer.asked ? `${answer.vacuous === 'subject' ? ` This is for ${givenText(world, answer.asked)}.` : ''} Other values may be unreachable too.` : ''}` }]
	}
	if (answer.status === 'undecided') {
		const reasons = answer.reasons.map(reason => claimReason(reason, errors))
		return [{ kind: 'checkIncomplete', code: CLAIM_CHECK_INCOMPLETE, message: `Checking this claim did not finish: ${reasons.map(reason => reasonText(world, reason)).join('; ')} (17 §5.6).`, reasons }]
	}
	switch (answer.vacuous) {
		case undefined: return []
		case 'subject': return [{ kind: 'unfinished', code: 'claim.vacuous', message: 'This claim checks nothing: what it is about is never created, because no operation can create it (17 §2, D570).' }]
		case 'premise': return [{ kind: 'unfinished', code: 'claim.vacuous', message: `This claim checks nothing: its condition is never met${answer.limits.length > 0 ? ' within the range that was tried' : ''} (17 §2).` }]
		case 'unsure': return [{ kind: 'checkIncomplete', code: 'claim.vacuous', message: 'This claim may check nothing: whether its condition is ever met is not certain (17 §2).' }]
	}
}

/** 主張說的那一個叫什麼、`for` 的值是什麼；寫法和讀取的結果相同（傳輸值）。 */
const givenText = (world: ExpressionWorld, asked: NonNullable<Extract<StateClaimAnswer, { status: 'fails' }>['asked']>): string => claimNames(world).given(asked).map(({ noun, value, unknown }) => `${noun.key} = ${unknown?.includes('') ? 'unknown' : JSON.stringify(value)}`).join(', ')

function reasonText(world: ExpressionWorld, { code, operation, outcome, noun, nouns = [], lifecycle, lifecycles = [], node, errors = [], detail }: ClaimReason): string {
	const at = [
		...operation === undefined ? [] : [operationName(world, operation)],
		...outcome === undefined ? [] : [world.outcome(outcome)?.outcome.key ?? outcome],
		...[...noun === undefined ? [] : [noun], ...nouns, ...node === undefined ? [] : [node]].map(id => world.keyOf(id) ?? id),
		...[...lifecycle === undefined ? [] : [lifecycle], ...lifecycles].map(id => lifecycleName(world, id)),
		...errors,
		...detail === undefined ? [] : [detail],
	]
	return at.length > 0 ? `${code} (${[...new Set(at)].join(', ')})` : code
}

type Asked = Readonly<{ rule: string; claim: RuleClaim }>
/** 主張以外的地方的一筆；`about` 是訊息的前半，後面接牽連到的主張。 */
type Reminder = Readonly<{ kind: DiagnosticKind; code: string; node: string; path: string; target?: string; about: string; reached?: OutOfRangeView }>

/** 一條主張牽連到的提醒。 */
function remindersOf(world: ExpressionWorld, answer: StateClaimAnswer): readonly Reminder[] {
	const name = (id: string) => world.keyOf(id) ?? id
	const outcomeAt = (operation: string, outcome: string) => {
		const at = world.operation(operation)?.outcomes.findIndex(item => item.id === outcome) ?? -1
		return at < 0 ? undefined : { path: `/outcomes/${at}`, outcome: world.operation(operation)!.outcomes[at]! }
	}
	const { ownerMissing = [], initialMissing = [], createsAndChanges = [], subjectUnclear = [] } = answer.gaps ?? {}
	const unhandled = answer.status === 'undecided' ? answer.reasons.filter(reason => reason.code === 'exists_unhandled') : []
	return [
		...ownerMissing.map((node): Reminder => ({ kind: 'unfinished', code: 'noun.per_missing', node, path: '/', about: `An operation changes ${name(node)}, and the noun does not say what each value belongs to. Write per: { lifecycleId: "<Lifecycle>" } when each subject of a Lifecycle has its own, or per: "system" when the whole system shares one (17 §1.1).` })),
		...initialMissing.map((node): Reminder => ({ kind: 'unfinished', code: 'noun.initial_missing', node, path: '/', about: `What ${name(node)} is at the start is not known. Write initial, or give it with an effect on every outcome that creates its subject; when something outside the system decides it, write outside (17 §1.2).` })),
		...createsAndChanges.map(({ operation, subject }): Reminder => {
			const shown = world.noun(subject) ? name(subject) : lifecycleName(world, subject)
			return { kind: 'checkIncomplete', code: 'operation.creates_and_changes', node: operation, path: '/', target: subject, about: `${operationName(world, operation)} creates ${shown}, and another of its outcomes changes ${shown}; specdesk does not check this yet (17 §5.4).` }
		}),
		...subjectUnclear.map((node): Reminder => ({ kind: 'unfinished', code: 'operation.subject_unclear', node, path: '/', about: `Which subjects ${operationName(world, node)} touches together is not clear. Let its params, or the values it picks, name each of them (17 §1.3).` })),
		...unhandled.flatMap(({ operation, outcome }): Reminder[] => {
			const at = operation === undefined || outcome === undefined ? undefined : outcomeAt(operation, outcome)
			return at ? [{ kind: 'unfinished', code: 'operation.exists_unhandled', node: operation!, path: `${at.path}/creates`, about: `The subject that ${at.outcome.key} creates may already exist, and the outcome does not say what happens then. Add whenExists with the failure outcome to return (17 §1.2).` }] : []
		}),
		...(answer.outOfRange ?? []).flatMap((item): Reminder[] => {
			const { operation, outcome, noun } = item
			const at = outcomeAt(operation, outcome)
			return at ? [{ kind: 'knownContradiction', code: CLAIM_OUT_OF_RANGE, node: operation, path: at.path, target: noun, about: `From the start, the specification can reach a call where ${at.outcome.key} gives ${name(noun)} a value that its type does not allow. Check the effect and the conditions of the operation first (17 §5.4).`, reached: claimNames(world).outOfRange(item) }] : []
		}),
	]
}

/** 訊息裡最多列幾條主張；全部的在 `claims`。 */
const MAX_SHOWN = 10
function shownClaims(claims: readonly Asked[]): string {
	const names = claims.slice(0, MAX_SHOWN).map(({ claim }) => claim.key)
	return `the claim${claims.length === 1 ? '' : 's'} ${names.join(', ')}${claims.length > MAX_SHOWN ? ` and ${claims.length - MAX_SHOWN} more` : ''}`
}

/** 沒有列出來的 {@link CLAIM_OUT_OF_RANGE}，和說過同一件事的既有的診斷（已經附上走法的那一份）。 */
export type CoveredRange = Readonly<{ item: ValidationDiagnostic; by: readonly ValidationDiagnostic[] }>

/**
 * 拿掉已經有既有的診斷說過的 {@link CLAIM_OUT_OF_RANGE}（17 §9.2）：同一個結果和名詞已經有 `effect.result_out_of_range` 或 `example.effect_out_of_range`。例子列的診斷不寫是哪一個結果，只有一個結果用
 * `effect` 改那個名詞時才認得出來；認不出來就兩筆都留。
 * 走法附在留下來的那幾筆上：`replaced` 是原本的那一筆換成哪一筆，在 `content` 裡的要呼叫端自己換。
 */
export function withoutRepeatedRange(index: DerivedIndex, claims: readonly ValidationDiagnostic[], content: readonly ValidationDiagnostic[]): Readonly<{ kept: readonly ValidationDiagnostic[]; repeated: readonly CoveredRange[]; replaced: ReadonlyMap<ValidationDiagnostic, ValidationDiagnostic> }> {
	const world = indexWorld(index)
	const place = (node: string | undefined, path: string, noun: string | undefined) => JSON.stringify([node, path, noun])
	const said = new Map<string, ValidationDiagnostic[]>()
	const say = (at: string, item: ValidationDiagnostic) => said.set(at, [...said.get(at) ?? [], item])
	for (const item of claims) if (item.code === 'effect.result_out_of_range') say(place(item.node, item.path, item.target), item)
	for (const item of content) {
		const { code, node, example } = item
		if (code !== 'example.effect_out_of_range' || example?.operation === undefined) continue
		const column = examplesOf(index.resources.find(item => item.id === node)?.data ?? {})?.expects.find(item => item.id === example.column)
		if (!column) continue
		const target = exampleColumnTarget(column.source)
		const changing = (world.operation(example.operation)?.outcomes ?? []).flatMap((outcome, at) => outcome.changes?.includes(target) ? [at] : [])
		if (changing.length === 1) say(place(example.operation, `/outcomes/${changing[0]}`, target), item)
	}
	const replaced = new Map<ValidationDiagnostic, ValidationDiagnostic>()
	const repeated = claims.flatMap((item): CoveredRange[] => {
		const by = item.code === CLAIM_OUT_OF_RANGE ? said.get(place(item.node, item.path, item.target)) : undefined
		if (!by) return []
		for (const one of by) if (item.reached && !replaced.has(one)) replaced.set(one, { ...one, reached: item.reached })
		return [{ item, by: by.map(one => replaced.get(one) ?? one) }]
	})
	const dropped = new Set(repeated.map(({ item }) => item))
	return { kept: claims.filter(item => !dropped.has(item)).map(item => replaced.get(item) ?? item), repeated, replaced }
}
