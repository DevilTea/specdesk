import { isRecord } from '../../../domain/validation'
import { cellConditions, compareDecimals, isDecimalString, latticeScale, onLattice, type StoredCell } from '../decision-table'
import { compiledName } from '../decision-table-compile'
import { formulaValueType, worldOutputs, type ExpressionWorld } from '../expression-world'
import { decisionScalar, mayLack, type StoredNounType } from '../noun-type'
import { stateAt } from '../operation-lifecycle'
import { reachOf } from './moment'

/**
 * 決策表的輸入讀到不知道的值時，補成某些值會不會落在缺口（17 §1.5〔共識：D574 (1)〕）。
 *
 * 每一欄把型別裡的值分成幾段，同一段的值每一格都一樣，各拿一個代表。欄之間互相有關（同一個名詞讀兩次、公式和它讀的名詞）時照樣各自補，所以會多說「可能」，不會少說。
 */

/** 一欄不知道的值可能是什麼：每一段一個代表，寫法和輸入相同，沒有值是 null。看不出來時是 undefined。 */
export function columnSamples(world: ExpressionWorld, source: Readonly<Record<string, unknown>>, cells: readonly StoredCell[]): readonly unknown[] | undefined {
	if (typeof source.lifecycleId === 'string') {
		const reach = reachOf(world, source.lifecycleId)
		return reach && [...new Set(reach.rows.map((_, row) => stateAt(reach, [row], source.member as readonly string[] | undefined)))].map(state => state === undefined ? undefined : compiledName(state))
	}
	const type = decisionScalar(columnType(world, source))
	if (!type) return undefined
	const absent = mayLack(type) ? [null] : []
	if (type.type === 'boolean') return [true, false, ...absent]
	if (type.type === 'enum') return [...type.values.map(({ id }) => compiledName(id)), ...absent]
	const scale = latticeScale(type)
	const written = cells.flatMap(cell => cellConditions(cell)).flatMap((condition): readonly unknown[] => isRecord(condition) ? 'absent' in condition ? [] : Object.values(condition) : [condition])
	const ends = [...written, type.min, type.max].filter(value => value !== undefined)
	if (!ends.every((end): end is string => isDecimalString(end) && onLattice(end, scale))) return undefined
	// 每一個寫出來的數和它的前後一格：兩個數之間、最前面、最後面，每一段都有。
	const near = new Set(ends.length === 0 ? [0n] : ends.flatMap((end) => {
		const at = scaled(end, scale)
		return [at - 1n, at, at + 1n]
	}))
	const inside = [...near].map(value => unscaled(value, scale)).filter(value => (type.min === undefined || compareDecimals(value, type.min) >= 0) && (type.max === undefined || compareDecimals(value, type.max) <= 0))
	return [...inside, ...absent]
}

function columnType(world: ExpressionWorld, source: Readonly<Record<string, unknown>>): StoredNounType | undefined {
	if (typeof source.noun === 'string') return world.noun(source.noun)?.type
	if (typeof source.output === 'string') return worldOutputs(world).get(source.output)?.type
	if (typeof source.predicate === 'string') return { type: 'boolean' }
	const formula = typeof source.formula === 'string' ? world.definition(source.formula)?.element.formula : undefined
	return formula && formulaValueType(world, formula)
}

function scaled(value: string, scale: number): bigint {
	const [whole = '', fraction = ''] = value.replace('-', '').split('.')
	const size = BigInt(whole + fraction.slice(0, scale).padEnd(scale, '0'))
	return value.startsWith('-') ? -size : size
}

function unscaled(value: bigint, scale: number): string {
	const digits = String(value < 0n ? -value : value).padStart(scale + 1, '0')
	return `${value < 0n ? '-' : ''}${scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`}`
}

/** 一列（或一個不可能的組合）剩下還沒補的欄：欄的 ID → 格子。已經對不上的不列。 */
export type Pending = ReadonlyMap<string, StoredCell>

/** 最多試幾種；超過就當成可能。 */
const BUDGET = 5_000

/**
 * 有沒有一種補法，讓每一列都對不上，或落在不可能的組合裡。`holds` 是一格對不對得上（確定對得上才是 true）。
 */
export function mayFallInGap(rows: readonly Pending[], infeasible: readonly Pending[], samples: (column: string) => readonly unknown[] | undefined, holds: (cell: StoredCell, value: unknown) => boolean | 'unknown'): boolean {
	let left = BUDGET
	const search = (live: readonly Pending[], outside: readonly Pending[]): boolean => {
		if (left-- <= 0 || live.length === 0 || outside.some(item => item.size === 0)) return true
		if (outside.length === 0 && live.some(row => row.size === 0)) return false
		const column = [...live, ...outside].flatMap(item => [...item.keys()])[0]
		if (column === undefined) return false
		const values = samples(column)
		if (!values || values.includes(undefined)) return true
		const tried = new Set<string>()
		return values.some((value) => {
			// 不可能的組合看不出對不對得上時，當成落在裡面。
			const next = (items: readonly Pending[], unclear: boolean) => items.map((item) => {
				const cell = item.get(column)
				const found = cell === undefined || holds(cell, value)
				return found === true || (found === 'unknown' && unclear) ? new Map([...item].filter(([id]) => id !== column)) : undefined
			})
			const [rest, beyond] = [next(live, false), next(outside, true)]
			const key = [...rest, ...beyond].map(item => item ? '1' : '0').join('')
			if (tried.has(key)) return false
			tried.add(key)
			const kept = (items: readonly (Pending | undefined)[]) => items.filter(item => item !== undefined)
			return search(kept(rest), kept(beyond))
		})
	}
	return search(rows, infeasible)
}
