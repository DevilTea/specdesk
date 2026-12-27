import { transportValueText } from './spec-structured'

/**
 * 名詞和 Lifecycle 的狀態模型欄位怎麼顯示（17 §9.4〔共識：D563〕）：「屬於誰」（`per`）、「一開始」（`initial`）和「自己怎麼變」（`outside`）。`data` 是 MCP 的 key 檢視。
 *
 * 一開始的值，「沒有值」（`initial: null`）和「沒有寫（不知道）」（伺服器給的 `initialUnknown`）是兩回事，不能都顯示成空白。沒有寫、也不需要知道的（不是存下來的、寫了
 * `outside` 的）不顯示。
 */
export type SpecStateOwner = Readonly<{ kind: 'system' }> | Readonly<{ kind: 'lifecycle' | 'noun'; id: string; key: string }>
export type SpecStateInitial = Readonly<{ kind: 'none' | 'unknown' }> | Readonly<{ kind: 'value'; text: string }>
export type SpecStateLayout = Readonly<{ per?: SpecStateOwner; initial?: SpecStateInitial; outside?: 'fixed' | 'free' }>

const isJson = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string => typeof value === 'string' ? value : ''

function owner(per: unknown): SpecStateOwner | undefined {
	if (per === 'system') return { kind: 'system' }
	if (!isJson(per)) return undefined
	const kind = per.lifecycleId === undefined ? 'noun' as const : 'lifecycle' as const
	const target = kind === 'lifecycle' ? per.lifecycleId : per.nounId
	const id = isJson(target) ? text(target.id) : text(target)
	return id ? { kind, id, key: isJson(target) ? text(target.key) : '' } : undefined
}

/** 沒有任何一個欄位要顯示時是 undefined。 */
export function specStateLayout(data: Readonly<Record<string, unknown>>, initialUnknown = false): SpecStateLayout | undefined {
	const per = owner(data.per)
	const initial: SpecStateInitial | undefined = Object.hasOwn(data, 'initial')
		? data.initial === null ? { kind: 'none' } : { kind: 'value', text: transportValueText(data.initial) }
		: initialUnknown ? { kind: 'unknown' } : undefined
	const outside = data.outside === 'fixed' || data.outside === 'free' ? data.outside : undefined
	return per || initial || outside ? { ...(per ? { per } : {}), ...(initial ? { initial } : {}), ...(outside ? { outside } : {}) } : undefined
}
