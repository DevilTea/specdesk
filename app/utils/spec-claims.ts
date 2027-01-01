import type { SemanticNodeSourceView } from '../../src/server/projects/semantic-views'
import { transportValueText } from './spec-structured'

/**
 * 狀態模型的主張怎麼用句子寫出來（17 §5.3、§5.6、§9.4〔共識：D563〕）：結論、說的是誰、每一項限定、沒有查完的原因，和一步一步的走法。伺服器給代碼、名稱和值
 * （`src/platform/semantic/claim-evidence.ts`），這裡只照介面語言寫成不寫程式的人看得懂的句子，不判斷。認不得的代碼照寫，不漏掉。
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
}>

export function claimText(claim: Claim, copy: ClaimCopy): ClaimText {
	const { t, has } = copy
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
		const known = has(`spec.claims.limit.${kind}`)
		return say(`limit.${known ? kind : 'other'}`, {
			kind: item.kind,
			noun: names([...item.noun ? [item.noun] : [], ...item.nouns ?? []]),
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
	const reason = (item: Reason): string => {
		const detailed = item.detail === undefined ? undefined : `reason.${item.code}__${item.detail}`
		const key = detailed && has(`spec.claims.${detailed}`) ? detailed : has(`spec.claims.reason.${item.code}`) ? `reason.${item.code}` : 'reason.other'
		const text = say(key, { code: item.code, limit: item.limit ?? '' })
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

	const { result } = claim
	if (!result) return { conclusion: 'state' in claim && claim.state !== undefined ? say(`state.${claim.state}`) : say('unchecked'), tone: 'neutral', scope: [], notes: [], limits: [], reasons: [] }
	const shown = result.path ?? result.possiblePath
	const scope = result.about === undefined
		? []
		: [
				result.about.length === 0 ? say('about.system') : say('about.each', { subjects: names(result.about) }),
				...(result.owned ?? []).map(item => item.subject ? say('owned.each', { subject: quoted(label(item.subject)), nouns: names(item.nouns) }) : say('owned.system', { nouns: names(item.nouns) })),
			]
	const verdict = claim.checked ? result.conclusion === 'holds' ? result.vacuous ? 'empty' : result.level ?? 'bounded' : result.conclusion : 'overLimit'
	return {
		conclusion: say(`conclusion.${verdict}`),
		tone: verdict === 'proved' || verdict === 'bounded' ? 'success' : verdict === 'fails' ? 'error' : 'warning',
		scope,
		notes: [
			...result.vacuous ? [say(`vacuous.${result.vacuous}`)] : [],
			...result.excluded?.length ? [say('excluded', { values: result.excluded.map(pairs).join(say('group')) })] : [],
		],
		limits: (result.limits ?? []).map(limit),
		reasons: (result.reasons ?? []).map(reason),
		...(shown
			? {
					path: path(shown, say(result.conclusion === 'holds' ? 'path.reached' : result.conclusion === 'fails' ? 'path.broken' : 'path.maybe')),
					pathTitle: say(result.conclusion === 'holds' ? 'path.holds' : result.conclusion === 'fails' ? 'path.fails' : 'path.possible'),
				}
			: {}),
	}
}
