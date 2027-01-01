import { UNKNOWN_VALUE } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
import type { ValidationDiagnostic } from '../derived-index/index'
import type { RuleClaim } from './claim-format'
import { compiledName } from './decision-table-compile'
import { exampleColumnInfo, storedToKeyValue } from './examples-columns'
import { valueBack } from './expression-compile'
import type { ExpressionWorld } from './expression-world'
import { INITIAL_FIELD } from './noun-state'
import { fieldValueType, type StoredFieldType, type StoredNounType } from './noun-type'
import type { OutOfRange, StateClaimAnswer } from './state-claim'
import type { Limit, Trace } from './state-model/check-claim'
import { reachOf } from './state-model/moment'
import type { Reason } from './state-model/reasons'
import { relevantTo } from './state-model/relevant'
import { ownerOf } from './state-model/subjects'
import type { Label, State } from './state-model/system'

/**
 * 狀態模型的主張的結果，寫成讀取、MCP、交接和 Workbench 共用的樣子（17 §5.3、§5.6、§9.4〔共識：D563〕）：ID 換成 `{ id, key, title? }`，值換成傳輸值，給固定的代碼和位置，
 * 不給寫好的句子；Workbench 照介面語言產生句子（`app/utils/spec-claims.ts`）。
 *
 * - **說的是誰、靠哪些宣告**（§5.3）：{@link ClaimResultView.about} 和 {@link ClaimResultView.owned}。寫錯屬於誰時結論也會錯，從這裡看得出來。
 * - **層級**只有成立才有：`proved` 是證明，`bounded` 是限定大小，和覆蓋的層級同名（`coverage.ts`）。
 * - 走狀態的那一邊之後多給的限定，這裡認不得種類時照樣列出種類和它帶的名稱、數字，不會漏掉一項、讓人以為沒有限定。
 */

/** 一個名稱。 */
export type Named = Readonly<{ id: string; key: string; title?: string }>
/** 名詞；`fields` 是清單或 `record` 裡的哪一個欄位。 */
export type NamedPlace = Named & Readonly<{ fields?: readonly Named[] }>
/** 主體：Lifecycle，或指出它的名詞。 */
export type NamedSubject = Named & Readonly<{ kind: 'noun' | 'lifecycle' }>

/** 一個值：傳輸值，`null` 是沒有值。`unknown` 是不知道的地方（JSON pointer，`''` 是整個），那裡的值寫成 `null`。 */
export type ShownValue = Readonly<{ value: unknown; unknown?: readonly string[] }>
export type NounValue = Readonly<{ noun: Named }> & ShownValue

/** 沒有查完的原因（17 §5.6）：代碼和位置（ID）。規格的錯寫的是哪個資源或元素，和它的錯誤碼；超過主張數量的上限（`over_claim_limit`，D593）帶上限。 */
export type ClaimReason = Omit<Reason, 'code'> & Readonly<{ code: string; node?: string; errors?: readonly string[]; limit?: number }>

/** 一個原因，位置換成名稱。 */
export type ClaimReasonView = Readonly<{
	code: string
	operation?: Named
	outcome?: Named
	nouns?: readonly NamedPlace[]
	lifecycles?: readonly Named[]
	event?: Named
	/** `spec_invalid`：有錯的資源或元素。沒有名稱的（例如 Rule）`key` 是它的 ID。 */
	node?: Named
	/** 條件或 `choices` 的限制在哪一條 Rule（ID），用哪個 Predicate 或決策表。 */
	rule?: string
	predicate?: Named
	table?: Readonly<{ id: string; key: string }>
	/** 對不上的那幾條 `effect` 在哪幾條 Rule（ID）。 */
	effects?: readonly string[]
	errors?: readonly string[]
	detail?: string
	comparison?: string
	limit?: number
}>

/** 一項限定（17 §5.1）。 */
export type ClaimLimitView = Readonly<{
	kind: string
	noun?: NamedPlace
	nouns?: readonly NamedPlace[]
	subject?: NamedSubject
	operation?: Named
	most?: number
	/** `setting`：現在設定的值。 */
	value?: unknown
}>

/** 檢查時確定走到的不合型別（17 §5.4、§9.2）：哪個操作的哪個結果讓哪個名詞超出，和怎麼走到；走法的最後一步就是它。沒有列不代表沒有。 */
export type OutOfRangeView = Readonly<{ operation: Named; outcome: Named; noun: NamedPlace; path?: ClaimPath }>

/** 一份 Lifecycle 在哪個狀態；合成的每個成員一筆，`member` 是成員的路徑。沒有 `state` 是不知道。 */
export type ShownState = Readonly<{ lifecycle: Named; member?: string; state?: Named }>

/** 這一步之後變了的：名詞，或 Lifecycle 的狀態（沒有的那一邊是不知道）。`other` 是別的主體的，不是主張說的那一個。 */
export type ClaimChange = Readonly<{ other?: true }> & (
	| Readonly<{ noun: Named; before: ShownValue; after: ShownValue }>
	| Readonly<{ lifecycle: Named; member?: string; from?: Named; to?: Named }>
)

export type ClaimStep = (
	| Readonly<{ kind: 'call'; operation: Named; outcome?: Named; params?: readonly NounValue[]; picked?: readonly NounValue[] }>
	| Readonly<{ kind: 'event'; lifecycle: Named; event: Named }>
	/** 由系統外面決定的值變了（`outside: free`）。 */
	| (Readonly<{ kind: 'outside' }> & NounValue)
	| Readonly<{ kind: 'idle' }>
) & Readonly<{
	/** 沒有用參數指出來的主體，這次是哪一個。 */
	on?: readonly NounValue[]
	created?: readonly NamedSubject[]
	changes?: readonly ClaimChange[]
	/** 這一步不確定的原因；沒有就是確定做得到。 */
	doubts?: readonly ClaimReasonView[]
}>

/** 一條走法：從哪裡開始、每一步做了什麼。 */
export type ClaimPath = Readonly<{
	/** 主張說的那一個叫什麼，和 `for` 的值。 */
	given?: readonly NounValue[]
	start: Readonly<{ values?: readonly NounValue[]; states?: readonly ShownState[] }>
	steps: readonly ClaimStep[]
	/** `absence`：第幾步之後開始看（0 是一開始）。 */
	watchedFrom?: number
}>

export type ClaimResultView = Readonly<{
	conclusion: 'holds' | 'fails' | 'undecided'
	level?: 'proved' | 'bounded'
	/** 主張什麼都沒有檢查到（17 §2）：主體從來沒有建立、前提碰不到；`unsure` 是不確定有沒有檢查到。有這個欄位時，`level` 是 `proved` 也不能當成證明。 */
	vacuous?: 'subject' | 'premise' | 'unsure'
	/** 說的是哪幾種主體的每一個；空的是整個系統。規格錯到看不出來時沒有。 */
	about?: readonly NamedSubject[]
	/** 牽連到的資料屬於誰；沒有 `subject` 是整個系統一份。 */
	owned?: readonly Readonly<{ subject?: NamedSubject; nouns: readonly Named[] }>[]
	limits?: readonly ClaimLimitView[]
	/** 永遠不會存在、所以沒有問的主體（17 §2〔共識：D588、D592〕）：每一筆是一組。 */
	excluded?: readonly (readonly NounValue[])[]
	reasons?: readonly ClaimReasonView[]
	/** `reachability` 不成立、有 `for` 時：走不到的是哪一組，主張說的那一個叫什麼和 `for` 的值（和 {@link ClaimPath.given} 同一種寫法）。好幾組走不到時只列一組。有走法的寫在走法裡。 */
	given?: readonly NounValue[]
	/** `fails` 是反例，`holds` 是走得到的那一條路。 */
	path?: ClaimPath
	/** 沒有查完，但是有一條可能的走法會讓主張不成立。 */
	possiblePath?: ClaimPath
	/** 檢查時走到的不合型別；成立的主張也可能有（它沒有讀到那個名詞）。 */
	outOfRange?: readonly OutOfRangeView[]
}>

/** `spec_invalid` 換成錯在哪裡和錯誤碼；其他照原樣。 */
export function claimReason(reason: Reason, errors: ReadonlyMap<string, readonly ValidationDiagnostic[]>): ClaimReason {
	const node = reason.noun ?? reason.rule
	if (reason.code !== 'spec_invalid' || node === undefined) return reason
	const codes = [...new Set((errors.get(node) ?? []).map(item => item.code))].sort()
	return { code: reason.code, node, ...(codes.length > 0 ? { errors: codes } : {}) }
}

export function claimResultView(world: ExpressionWorld, claim: RuleClaim, answer: StateClaimAnswer, errors: ReadonlyMap<string, readonly ValidationDiagnostic[]>): ClaimResultView {
	const names = claimNames(world)
	const common = { conclusion: answer.status, ...names.scope(claim), ...some('outOfRange', (answer.outOfRange ?? []).map(names.outOfRange)) }
	switch (answer.status) {
		case 'holds': {
			const { limits, vacuous, trace } = answer
			return {
				...common,
				level: limits.length === 0 ? 'proved' : 'bounded',
				...(vacuous ? { vacuous } : {}),
				...some('limits', limits.map(names.limit)),
				...some('excluded', excludedOf(answer).map(names.values)),
				...(trace ? { path: names.path(trace) } : {}),
			}
		}
		case 'fails': return { ...common, ...(answer.vacuous ? { vacuous: answer.vacuous } : {}), ...(answer.asked ? some('given', names.given(answer.asked)) : {}), ...(answer.trace ? { path: names.path(answer.trace) } : {}) }
		case 'undecided': return { ...common, reasons: answer.reasons.map(reason => names.reason(claimReason(reason, errors))), ...(answer.possible ? { possiblePath: names.path(answer.possible) } : {}) }
	}
}

/** 走狀態的那一邊還沒有給時是空的。格式對不上時丟錯：略過的話，會把沒有問的主體說成問過了。 */
function excludedOf(answer: StateClaimAnswer): readonly ReadonlyMap<string, unknown>[] {
	const { excluded } = answer as Readonly<{ excluded?: unknown }>
	if (excluded === undefined) return []
	if (!Array.isArray(excluded) || !excluded.every((item): item is ReadonlyMap<string, unknown> => item instanceof Map)) throw new TypeError('The excluded subjects of a claim answer are not in a known format.')
	return excluded
}

const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right)
/** 空的時候不寫這個欄位。 */
const some = <K extends string, T>(key: K, items: readonly T[]): Partial<Readonly<Record<K, readonly T[]>>> => items.length > 0 ? { [key]: items } as Readonly<Record<K, readonly T[]>> : {}

/** 把 ID 換成名稱的那幾個函式。 */
export function claimNames(world: ExpressionWorld) {
	const named = (id: string, key: string | undefined, title: unknown): Named => ({ id, key: key ?? id, ...(typeof title === 'string' && title !== '' ? { title } : {}) })
	const noun = (id: string): Named => named(id, world.keyOf(id), world.noun(id)?.data.title)
	const lifecycle = (id: string): Named => {
		const doc = world.lifecycle(id)?.model?.doc
		return named(id, doc?.machines[doc.root]?.key, doc?.subject.title)
	}
	const subject = (id: string): NamedSubject => world.noun(id) ? { kind: 'noun', ...noun(id) } : { kind: 'lifecycle', ...lifecycle(id) }
	const operation = (id: string): Named => named(id, world.operation(id)?.data.key as string | undefined, world.operation(id)?.data.title)
	const outcome = (by: string | undefined, id: string): Named => {
		const own = by === undefined ? world.outcome(id)?.outcome : world.operation(by)?.outcomes.find(item => item.id === id)
		return named(id, own?.key, own?.title)
	}
	const event = (by: string | undefined, id: string): Named => {
		const own = by === undefined ? undefined : world.lifecycle(by)?.model?.publicEvents.get(id)
		return named(id, own?.key, own?.title)
	}
	/** 名詞，或 `placeKey` 寫的名詞和欄位。 */
	const place = (key: string): NamedPlace => {
		const [id, ...fields] = key.split('/')
		return { ...noun(id!), ...some('fields', fields.map(field => named(field, world.fieldOf(field)?.key, world.fieldOf(field)?.title))) }
	}

	const shown = (type: StoredFieldType | StoredNounType | undefined, value: unknown): ShownValue => {
		const unknown: string[] = []
		const at = (own: StoredFieldType | StoredNounType | undefined, item: unknown, path: string): unknown => {
			if (item === UNKNOWN_VALUE) {
				unknown.push(path)
				return null
			}
			if (item === undefined || item === null) return null
			const known = fieldValueType(own as StoredFieldType | undefined, world.lists)
			if (!known) return item
			const row = (cells: unknown, fields: readonly Readonly<{ id: string; key: string; type: StoredFieldType }>[], where: string): unknown => isRecord(cells)
				? Object.fromEntries(fields.filter(field => Object.hasOwn(cells, compiledName(field.id))).map(field => [field.key, at(field.type, cells[compiledName(field.id)], `${where}/${field.key}`)]))
				: cells
			if (known.type === 'list') return Array.isArray(item) ? item.map((one, index) => one === UNKNOWN_VALUE ? at(undefined, one, `${path}/${index}`) : row(one, known.fields, `${path}/${index}`)) : item
			return known.type === 'record' ? row(item, known.fields, path) : valueBack(world, known, item)
		}
		const found = at(type, value, '')
		return { value: found, ...some('unknown', unknown) }
	}
	const nounValue = (id: string, value: unknown): NounValue => ({ noun: noun(id), ...shown(world.noun(id)?.type, value) })
	const values = (map: ReadonlyMap<string, unknown>): readonly NounValue[] => [...map].filter(([id]) => world.noun(id)).map(([id, value]) => nounValue(id, value))

	const states = (id: string, row: unknown): readonly ShownState[] => {
		const model = world.lifecycle(id)?.model
		const found = typeof row === 'number' ? reachOf(world, id)?.rows[row]?.states : undefined
		if (!model || !found) return [{ lifecycle: lifecycle(id) }]
		return found.map(({ member, state }) => {
			const path = member !== undefined && member.length > 0 ? member : undefined
			const machine = model.memberMachine(path)
			const own = machine.ok ? model.doc.machines[machine.machine] : undefined
			return { lifecycle: lifecycle(id), ...(path ? { member: model.displayMember(path) } : {}), state: named(state, model.keyOf(state), own?.kind === 'fsm' ? own.states[state]?.title : undefined) }
		})
	}
	const stateChanges = (id: string, before: unknown, after: unknown): readonly ClaimChange[] => {
		const [old, now] = [states(id, before), states(id, after)]
		// 有一邊整份不知道時只有一筆、沒有成員：照另一邊的每個成員各寫一筆。
		const members = new Set((old.some(item => !item.state) ? now : old).map(item => item.member))
		return [...members].flatMap((member): ClaimChange[] => {
			const [from, to] = [old, now].map(side => side.find(item => item.member === member)?.state)
			return from?.id === to?.id ? [] : [{ lifecycle: lifecycle(id), ...(member === undefined ? {} : { member }), ...(from ? { from } : {}), ...(to ? { to } : {}) }]
		})
	}
	type Data = Readonly<{ nouns: ReadonlyMap<string, unknown>; lifecycles: ReadonlyMap<string, unknown> }>
	const between = (before: Data, after: Data): readonly ClaimChange[] => [
		...[...after.nouns].flatMap(([id, value]): ClaimChange[] => {
			const [old, now] = [before.nouns.get(id), value].map(item => shown(world.noun(id)?.type, item)) as [ShownValue, ShownValue]
			return same(old, now) ? [] : [{ noun: noun(id), before: old, after: now }]
		}),
		...[...after.lifecycles].flatMap(([id, row]) => same(before.lifecycles.get(id), row) ? [] : stateChanges(id, before.lifecycles.get(id), row)),
	]
	/** 別的主體變了什麼：照名字對，沒有名字的照順序；剛放進來的沒有之前可以比，不列。 */
	const othersBetween = (before: State, after: State): readonly ClaimChange[] => [...after.others].flatMap(([kind, now]) => {
		const old = before.others.get(kind) ?? []
		return now.flatMap((one, index) => {
			const known = one.name === undefined ? old[index] : old.find(item => item.name === one.name)
			return known ? between(known, one) : []
		})
	}).map(item => ({ ...item, other: true as const }))

	const labelView = (label: Label): ClaimStep => {
		switch (label.kind) {
			case 'call': return { kind: 'call', operation: operation(label.operation), ...(label.outcome === undefined ? {} : { outcome: outcome(label.operation, label.outcome) }), ...some('params', values(label.params)), ...some('picked', values(label.picked)) }
			case 'event': return { kind: 'event', lifecycle: lifecycle(label.lifecycle), event: event(label.lifecycle, label.event) }
			case 'free': return { kind: 'outside', ...nounValue(label.noun, label.value) }
			case 'idle': return { kind: 'idle' }
		}
	}
	const step = (before: State | undefined, { label, state, doubts }: Trace['steps'][number]): ClaimStep => ({
		...labelView(label),
		...('who' in label && label.who ? some('on', values(label.who)) : {}),
		...(before && state
			? {
					...some('created', [...state.exists].filter(([id, there]) => there !== false && before.exists.get(id) === false).map(([id]) => subject(id))),
					// 外面決定的那一個已經寫在這一步上。
					...some('changes', [...between(before, state), ...othersBetween(before, state)].filter(item => label.kind !== 'free' || !('noun' in item) || item.noun.id !== label.noun)),
				}
			: {}),
		...some('doubts', (doubts ?? []).map(reason)),
	})

	const reason = ({ code, operation: by, outcome: result, noun: own, nouns = [], lifecycle: one, lifecycles = [], event: what, node, rule, predicate, table, effects, errors, detail, comparison, limit }: ClaimReason): ClaimReasonView => {
		const definition = predicate === undefined ? undefined : world.definition(predicate)?.element
		return {
			code,
			...(by === undefined ? {} : { operation: operation(by) }),
			...(result === undefined ? {} : { outcome: outcome(by, result) }),
			...some('nouns', [...new Set([...own === undefined ? [] : [own], ...nouns])].map(place)),
			...some('lifecycles', [...new Set([...one === undefined ? [] : [one], ...lifecycles])].map(lifecycle)),
			...(what === undefined ? {} : { event: event(one, what) }),
			...(node === undefined ? {} : { node: world.noun(node) ? noun(node) : world.operation(node) ? operation(node) : world.lifecycle(node) ? lifecycle(node) : named(node, world.keyOf(node), undefined) }),
			...(rule === undefined ? {} : { rule }),
			...(predicate === undefined ? {} : { predicate: named(predicate, definition?.key, definition?.title) }),
			...(table === undefined ? {} : { table: { id: table, key: world.decisionTable(table)?.key ?? table } }),
			...some('effects', effects ?? []),
			...some('errors', errors ?? []),
			...(detail === undefined ? {} : { detail }),
			...(comparison === undefined ? {} : { comparison }),
			...(limit === undefined ? {} : { limit }),
		}
	}

	const limit = (item: Limit): ClaimLimitView => {
		switch (item.kind) {
			case 'rows': return { kind: item.kind, noun: place(item.noun), most: item.most }
			case 'subjects': return { kind: item.kind, subject: subject(item.subject), most: item.most }
			case 'number': return { kind: item.kind, noun: place(item.place) }
			case 'values': return { kind: item.kind, noun: place(item.noun), ...(item.operation === undefined ? {} : { operation: operation(item.operation) }) }
			case 'setting': return { kind: item.kind, noun: place(item.noun), value: storedToKeyValue(world.noun(item.noun)?.data[INITIAL_FIELD], exampleColumnInfo({ noun: item.noun }, world, () => undefined)) }
			case 'treated_as_endless':
			case 'start': return { kind: item.kind, noun: place(item.noun) }
			case 'names_apart': return { kind: item.kind, nouns: item.nouns.map(place) }
			default: {
				const { kind, noun: own, place: at, nouns, subject: of, operation: by, most, value } = item as Readonly<{ kind: string; noun?: string; place?: string; nouns?: readonly string[]; subject?: string; operation?: string; most?: number; value?: unknown }>
				const noun = own ?? at
				return { kind, ...(noun === undefined ? {} : { noun: place(noun) }), ...some('nouns', (nouns ?? []).map(place)), ...(of === undefined ? {} : { subject: subject(of) }), ...(by === undefined ? {} : { operation: operation(by) }), ...(most === undefined ? {} : { most }), ...(value === undefined ? {} : { value }) }
			}
		}
	}

	const given = ({ names, given: own }: Trace['asked']): readonly NounValue[] => values(new Map([...names, ...own]))
	const path = ({ start, steps, watchedFrom, asked }: Trace): ClaimPath => ({
		...some('given', given(asked)),
		start: { ...some('values', values(start.nouns)), ...some('states', [...start.lifecycles].flatMap(([id, row]) => states(id, row))) },
		steps: steps.map((item, index) => step(index === 0 ? start : steps[index - 1]!.state, item)),
		...(watchedFrom === undefined ? {} : { watchedFrom }),
	})

	const outOfRange = ({ operation: by, outcome: result, noun: own, trace }: OutOfRange): OutOfRangeView => ({ operation: operation(by), outcome: outcome(by, result), noun: place(own), ...(trace ? { path: path(trace) } : {}) })

	const scope = (claim: RuleClaim): Pick<ClaimResultView, 'about' | 'owned'> => {
		try {
			const relevant = relevantTo(world, claim)
			const owned = new Map<string | undefined, Named[]>()
			for (const id of relevant.nouns.keys()) {
				const owner = ownerOf(world, id)
				if (owner.kind !== 'subject' && owner.kind !== 'system') continue
				const key = owner.kind === 'subject' ? owner.subject : undefined
				owned.set(key, [...owned.get(key) ?? [], noun(id)])
			}
			return { about: [...relevant.claim.subjects].map(subject), ...some('owned', [...owned].map(([id, nouns]) => ({ ...(id === undefined ? {} : { subject: subject(id) }), nouns }))) }
		}
		catch {
			// 繞過服務的內容可能錯到走不了；那時的結論是 `spec_invalid`（`state-claim.ts`）。
			return {}
		}
	}
	return { noun, lifecycle, subject, operation, limit, values, given, reason, path, outOfRange, scope }
}
