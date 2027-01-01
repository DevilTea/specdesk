import type { OutOfRangeView } from '../../src/platform/semantic/claim-evidence'
import type { SemanticNodeSourceView } from '../../src/server/projects/semantic-views'
import { transportValueText } from './spec-structured'

/**
 * 狀態模型的主張怎麼用句子寫出來（17 §5.3、§5.6、§9.4〔共識：D563〕）：結論、說的是誰、每一項限定、沒有查完的原因，和一步一步的走法。伺服器給代碼、名稱和值
 * （`src/platform/semantic/claim-evidence.ts`），這裡只照介面語言寫成不寫程式的人看得懂的句子，不判斷。認不得的代碼和細節照寫，不漏掉。
 */
export type Claim = NonNullable<SemanticNodeSourceView['claims']>[number]
type Result = NonNullable<Extract<Claim, { checked: false }>['result']>
type Path = NonNullable<Result['path']>
type Step = Path['steps'][number]
type Reason = NonNullable<Result['reasons']>[number]
type Limit = NonNullable<Result['limits']>[number]
type NounValue = NonNullable<Path['given']>[number]
type Named = Readonly<{ id: string; key: string; title?: string; fields?: readonly Named[] }>

export type Translate = (key: string, named?: Readonly<Record<string, unknown>>) => string
/** `has` 是有沒有這一句的翻譯。 */
export type ClaimCopy = Readonly<{ t: Translate; has: (key: string) => boolean }>

/** 一步寫成時間線的一格。 */
export type ClaimStepText = Readonly<{ title: string; details: readonly string[]; doubts: readonly string[]; /** 從這裡開始看。 */ watched: boolean }>
export type ClaimPathText = Readonly<{ given?: string; start: readonly string[]; startWatched: boolean; steps: readonly ClaimStepText[]; end: string }>
export type ClaimText = Readonly<{
	conclusion: string
	tone: 'success' | 'warning' | 'error' | 'neutral'
	/** 說的是誰、照 `per` 每一份屬於誰。 */
	scope: readonly string[]
	notes: readonly string[]
	limits: readonly string[]
	reasons: readonly string[]
	path?: ClaimPathText
	/** 走法上面的標題。 */
	pathTitle?: string
	/** 檢查時走到的不合規定的值，和怎麼走到。 */
	reached: readonly ReachedText[]
}>
/** 一筆走到的不合規定的值；診斷上附的也用它。沒有給走法時沒有 `path`。 */
export type ReachedText = Readonly<{ title: string; path?: ClaimPathText }>

/** 名稱、值、原因和走法怎麼寫。 */
function wording({ t, has }: ClaimCopy) {
	const say = (key: string, named?: Readonly<Record<string, unknown>>) => t(`spec.claims.${key}`, named)
	const join = (items: readonly string[]) => items.join(say('separator'))
	const quoted = (name: string) => say('quoted', { name })
	const label = (item: Named): string => [item.title || item.key, ...(item.fields ?? []).map(field => field.title || field.key)].join(say('field'))
	const names = (items: readonly Named[]) => join(items.map(item => quoted(label(item))))

	const value = ({ value: shown, unknown = [] }: Readonly<{ value: unknown; unknown?: readonly string[] }>): string => {
		const at = (item: unknown, path: string): unknown => unknown.includes(path)
			? say('value.unknown')
			: item === null
				? say('value.none')
				: Array.isArray(item)
					? item.map((one, index) => at(one, `${path}/${index}`))
					: typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, one]) => [key, at(one, `${path}/${key}`)])) : item
		const text = transportValueText(at(shown, ''))
		return text === '' ? say('value.empty') : text
	}
	const pairs = (items: readonly NounValue[]) => join(items.map(item => say('is', { noun: label(item.noun), value: value(item) })))

	const limit = (item: Limit): string => {
		const kind = item.kind === 'values' && item.operation ? 'valuesIn' : item.kind
		const nouns = [...item.noun ? [item.noun] : [], ...item.nouns ?? []]
		if (!has(`spec.claims.limit.${kind}`)) {
			return say('limit.other', {
				kind: item.kind,
				details: join([
					...[...nouns, ...item.subject ? [item.subject] : [], ...item.operation ? [item.operation] : []].map(one => quoted(label(one))),
					...item.most === undefined ? [] : [say('extra.most', { most: item.most })],
					...item.value === undefined ? [] : [say('extra.value', { value: value({ value: item.value }) })],
				]),
			}).trim()
		}
		return say(`limit.${kind}`, {
			noun: names(nouns),
			subject: item.subject ? quoted(label(item.subject)) : '',
			operation: item.operation ? quoted(label(item.operation)) : '',
			most: item.most ?? '',
			value: value({ value: item.value ?? null }),
		})
	}

	/** 原因的位置：哪個操作的哪個結果、哪個名詞、哪份 Lifecycle 的哪個事件。 */
	const where = (item: Reason): string => join([
		...item.operation ? [item.outcome ? say('where.outcome', { operation: label(item.operation), outcome: label(item.outcome) }) : quoted(label(item.operation))] : item.outcome ? [quoted(label(item.outcome))] : [],
		...[...item.nouns ?? [], ...item.lifecycles ?? [], ...item.event ? [item.event] : [], ...item.node ? [item.node] : [], ...item.predicate ? [item.predicate] : []].map(one => quoted(label(one))),
		...item.errors ?? [],
	])
	/** 句子裡沒有寫到的細節附在後面，兩筆不同的原因才分得開。 */
	const reason = (item: Reason): string => {
		const detailed = item.detail !== undefined && has(`spec.claims.reason.${item.code}__${item.detail}`)
		const key = detailed ? `reason.${item.code}__${item.detail}` : has(`spec.claims.reason.${item.code}`) ? `reason.${item.code}` : 'reason.other'
		const details = [
			...item.detail === undefined || detailed ? [] : [has(`spec.claims.extra.${item.detail}`) ? say(`extra.${item.detail}`) : item.detail],
			...item.comparison === undefined ? [] : [say('extra.comparison', { comparison: item.comparison })],
			...item.rule === undefined ? [] : [say('extra.rule', { rule: item.rule })],
			...item.table ? [say('extra.table', { table: item.table.key })] : [],
			...item.effects?.length ? [say('extra.effects', { effects: join(item.effects) })] : [],
		]
		const sentence = say(key, { code: item.code, limit: item.limit ?? '' })
		const text = details.length > 0 ? say('reasonDetail', { reason: sentence, details: join(details) }) : sentence
		const at = where(item)
		return at === '' ? text : say('reasonAt', { reason: text, where: at })
	}

	const step = (item: Step, index: number, watchedFrom: number | undefined): ClaimStepText => {
		const title = item.kind === 'call'
			? item.outcome ? say('step.outcome', { operation: label(item.operation), outcome: label(item.outcome) }) : say('step.call', { operation: label(item.operation) })
			: item.kind === 'event' ? say('step.event', { lifecycle: label(item.lifecycle), event: label(item.event) })
				: item.kind === 'outside' ? say('step.outside', { noun: label(item.noun), value: value(item) })
					: say('step.idle')
		const change = (one: NonNullable<Step['changes']>[number]): string => {
			const text = 'noun' in one
				? say('step.changed', { name: label(one.noun), before: value(one.before), after: value(one.after) })
				: say('step.changed', { name: one.member === undefined ? label(one.lifecycle) : say('step.member', { lifecycle: label(one.lifecycle), member: one.member }), before: one.from ? label(one.from) : say('value.unknown'), after: one.to ? label(one.to) : say('value.unknown') })
			return one.other ? say('step.other', { change: text }) : text
		}
		return {
			title,
			details: [
				...item.on?.length ? [say('step.on', { values: pairs(item.on) })] : [],
				...item.kind === 'call' && item.params?.length ? [say('step.params', { values: pairs(item.params) })] : [],
				...item.kind === 'call' && item.picked?.length ? [say('step.picked', { values: pairs(item.picked) })] : [],
				...item.created?.length ? [say('step.created', { subjects: names(item.created) })] : [],
				...(item.changes ?? []).map(change),
			],
			doubts: (item.doubts ?? []).map(reason),
			watched: watchedFrom === index + 1,
		}
	}
	const path = (found: Path, end: string): ClaimPathText => ({
		...(found.given?.length ? { given: say('path.given', { values: pairs(found.given) }) } : {}),
		start: [
			...(found.start.values ?? []).map(item => say('is', { noun: label(item.noun), value: value(item) })),
			...(found.start.states ?? []).map(item => say('is', { noun: item.member === undefined ? label(item.lifecycle) : say('step.member', { lifecycle: label(item.lifecycle), member: item.member }), value: item.state ? label(item.state) : say('value.unknown') })),
		],
		startWatched: found.watchedFrom === 0,
		steps: found.steps.map((item, index) => step(item, index, found.watchedFrom)),
		end,
	})
	const reached = (item: OutOfRangeView): ReachedText => {
		const noun = quoted(label(item.noun))
		return { title: say('outOfRange.title', { operation: label(item.operation), outcome: label(item.outcome), noun }), ...(item.path ? { path: path(item.path, say('outOfRange.end', { noun })) } : {}) }
	}
	return { say, quoted, label, names, pairs, limit, reason, path, reached }
}

/** 診斷附的走到的不合規定的值（17 §9.2），和主張上的同一種句子。 */
export function reachedText(items: readonly OutOfRangeView[], copy: ClaimCopy): readonly ReachedText[] {
	return items.map(wording(copy).reached)
}

/** 一筆診斷附的走法；大部分的診斷沒有。 */
export const reachedOf = (finding: object): readonly OutOfRangeView[] => 'reached' in finding && finding.reached ? [finding.reached as OutOfRangeView] : []

/** 可能的走法就是走到不合規定的值的那一條：只差最後一步懷疑的正是那個名詞超出型別。 */
function sameWay(possible: Path, item: OutOfRangeView): boolean {
	const steps = possible.steps.map((one, index) => {
		if (index < possible.steps.length - 1 || !one.doubts) return one
		const doubts = one.doubts.filter(doubt => !(doubt.code === 'value_out_of_type' && doubt.operation?.id === item.operation.id && doubt.outcome?.id === item.outcome.id && doubt.nouns?.every(noun => noun.id === item.noun.id)))
		return { ...one, doubts: doubts.length > 0 ? doubts : undefined }
	})
	return JSON.stringify({ ...possible, steps }) === JSON.stringify(item.path)
}

export function claimText(claim: Claim, copy: ClaimCopy): ClaimText {
	const { say, quoted, label, names, pairs, limit, reason, path, reached } = wording(copy)
	const { result } = claim
	if (!result) return { conclusion: 'state' in claim && claim.state !== undefined ? say(`state.${claim.state}`) : say('unchecked'), tone: 'neutral', scope: [], notes: [], limits: [], reasons: [], reached: [] }
	const possible = result.possiblePath
	const shown = result.path ?? (possible && result.outOfRange?.some(item => sameWay(possible, item)) ? undefined : possible)
	const scope = result.about === undefined
		? []
		: [
				result.about.length === 0 ? say('about.system') : say('about.each', { subjects: names(result.about) }),
				...(result.owned ?? []).map(item => item.subject ? say('owned.each', { subject: quoted(label(item.subject)), nouns: names(item.nouns) }) : say('owned.system', { nouns: names(item.nouns) })),
			]
	const verdict = claim.checked ? result.conclusion === 'holds' ? result.vacuous ? result.vacuous === 'unsure' ? 'unsure' : 'empty' : result.level ?? 'bounded' : result.conclusion : 'overLimit'
	return {
		conclusion: say(`conclusion.${verdict}`),
		tone: verdict === 'proved' || verdict === 'bounded' ? 'success' : verdict === 'fails' ? 'error' : 'warning',
		scope,
		notes: [
			...result.vacuous ? [say(`vacuous.${result.vacuous}`)] : [],
			...result.given?.length ? [say('unreached', { values: pairs(result.given) })] : [],
			...result.excluded?.length ? [say('excluded', { values: result.excluded.map(pairs).join(say('group')) })] : [],
			// 只列確定走得到的：有列時可能還有別的，沒有列而原因是值可能超出時，不代表走不到（17 §9.2）。
			...result.outOfRange?.length ? [say('outOfRange.note')] : result.reasons?.some(item => item.code === 'value_out_of_type') ? [say('outOfRange.unsure')] : [],
		],
		limits: (result.limits ?? []).map(limit),
		reasons: (result.reasons ?? []).map(reason),
		reached: (result.outOfRange ?? []).map(reached),
		...(shown
			? {
					path: path(shown, say(result.conclusion === 'holds' ? 'path.reached' : result.conclusion === 'fails' ? 'path.broken' : 'path.maybe')),
					pathTitle: say(result.conclusion === 'holds' ? 'path.holds' : result.conclusion === 'fails' ? 'path.fails' : 'path.possible'),
				}
			: {}),
	}
}
