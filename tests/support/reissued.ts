import type { WorldResource } from '../../src/platform/semantic/expression-world'

export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gu

/** 每個 ID 換成新的，資源、物件的 key、`fields`、`changes` 和 `choices` 的順序打亂；`back` 把新的 ID 換回來。 */
export function reissued(resources: readonly WorldResource[], seed: number): Readonly<{ resources: readonly WorldResource[]; renew: <T>(value: T) => T; back: (value: unknown) => unknown }> {
	let state = Math.imul(seed, 0x9E3779B1) >>> 0
	const next = (): number => {
		state = (state + 0x6D2B79F5) >>> 0
		let mixed = Math.imul(state ^ (state >>> 15), state | 1)
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
		return (mixed ^ (mixed >>> 14)) >>> 0
	}
	const shuffled = <T>(items: readonly T[]): T[] => items.map(item => [next(), item] as const).sort(([a], [b]) => a - b).map(([, item]) => item)
	const fresh = new Map<string, string>()
	const known = new Map<string, string>()
	const hex = (length: number) => Array.from({ length }, () => (next() % 16).toString(16)).join('')
	const renew = (id: string): string => {
		if (!fresh.has(id)) {
			const made = `${hex(8)}-${hex(4)}-7${hex(3)}-8${hex(3)}-${hex(12)}`
			fresh.set(id, made)
			known.set(made, id)
		}
		return fresh.get(id)!
	}
	const walk = (value: unknown, name?: string): unknown => {
		if (typeof value === 'string') return value.replaceAll(UUID, renew)
		if (Array.isArray(value)) return name === 'fields' || name === 'changes' || name === 'choices' ? shuffled(value.map(item => walk(item))) : value.map(item => walk(item))
		if (typeof value === 'object' && value !== null) return Object.fromEntries(shuffled(Object.entries(value)).map(([key, item]) => [walk(key) as string, walk(item, key)]))
		return value
	}
	/** 編譯時衍生的名稱（狀態變數、狀態的值）裡的 ID 去掉了連字號。 */
	const bare = (id: string) => id.replaceAll('-', '')
	const back = (value: unknown): unknown => value === undefined ? undefined : JSON.parse([...known].reduce((text, [made, id]) => text.replaceAll(made, id).replaceAll(bare(made), bare(id)), JSON.stringify(value)))
	return { resources: shuffled(resources).map(resource => walk(resource) as WorldResource), renew: <T>(value: T): T => walk(value) as T, back }
}
