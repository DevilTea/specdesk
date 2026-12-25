// 性質的 `followUp` 對 list 名詞寫的 `edit` 和整份換掉（`{ formula }`）改寫成既有的東西，在改寫集合（open-sets.ts）和展開 `record`（lowering.ts）之前做。求值、證明、限定大小和抽樣都用現成的
// `map` 和清單公式，沒有另外一套語意。沒有這兩種寫法的定義不經過這裡。
//
// 型別檢查在作者寫的定義上做（definition.ts），通過之後才改寫：
// - 只有 `change` 的 `edit` 是 `map`：每個欄位是 `if` 條件成立給新的值，否則照抄。筆數、順序和每一筆裡面的清單都不變，證明就能一筆對一筆。
// - 有 `remove` 或 `add` 的，新的內容是清單公式 `#next.<性質>.<名詞>`，型別就是那個名詞的：第一份是留下來的每一筆（改過的欄位同上），之後 `add` 的每一筆各一份，照順序接在後面。留下來的和改過的
//   是同一份，不拆成兩份，順序才不會變。
// - 整份換掉的也是這樣的清單公式，一筆對一筆照抄。
//
// 新的內容放不進名詞的型別時，這個清單公式自己超出範圍（evaluation.ts 當成 `discarded`）；`where` 有一筆求不出值，整個清單公式就求不出值。
import type { SourcePath } from '../core/types'
import type { ExpressionCollect, ExpressionDefinition, ExpressionFormula, ExpressionListEdit, ExpressionListMap, ExpressionListType, ExpressionNode, ExpressionPredicate, ExpressionProperty } from './types'
import { SINGLE } from './lists'
import { NEXT } from './open-sets'

/** 改寫出來的每一份 `collect` 讀的那一筆的代號；不是合法的代號，不會和作者寫的撞名。 */
const ROW = '#row'

export interface EditedDefinition {
	readonly definition: ExpressionDefinition
	/** 改寫之後的位置換回作者寫的。 */
	readonly locate: (path: SourcePath, exact: boolean) => { readonly path: SourcePath, readonly exact: boolean }
}

export function isEdit(entry: object): entry is ExpressionListEdit {
	return 'edit' in entry
}

/** 改寫 `edit` 和整份換掉的 `followUp`；都沒有用到時是 undefined。 */
export function editDefinition(definition: ExpressionDefinition): EditedDefinition | undefined {
	/** 改寫出來的節點從哪裡來；`same` 是裡面的位置也和作者寫的相同。 */
	const origins = new Map<object, { readonly path: SourcePath, readonly same: boolean }>()
	const made = <T extends object>(value: T, path: SourcePath, same = false): T => {
		origins.set(value, { path, same })
		return value
	}
	const formulas: Record<string, ExpressionFormula> = { ...definition.formulas }

	/** 改過的欄位的新值：`own` 是照抄。 */
	const changedFields = ({ where, set }: NonNullable<ExpressionListEdit['edit']['change']>, own: (field: string) => ExpressionNode, read: <T>(value: T) => T, path: SourcePath): Readonly<Record<string, ExpressionNode>> => {
		const condition = where && made(read(where), [...path, 'where'], true)
		return Object.fromEntries(Object.entries(set)
			.map(([field, value]) => {
				const at: SourcePath = [...path, 'set', field]
				const then = made(read(value), at, true)
				return [field, condition ? made({ op: 'if', condition, then, else: made(own(field), at) }, at) : then]
			}))
	}
	/** 新的內容的清單公式。 */
	const whole = (property: string, noun: string, parts: readonly ExpressionNode[], path: SourcePath): ExpressionNode => {
		const name = `${NEXT}${property}.${noun}`
		const type = definition.nouns[noun]!.type as ExpressionListType
		formulas[name] = made({ type, expression: parts.length === 1 ? parts[0]! : made({ op: 'concat', args: parts }, path) }, path)
		return made({ formula: name }, path)
	}
	const edited = (property: string, noun: string, { edit: { remove, change, add = [] } }: ExpressionListEdit, path: SourcePath): ExpressionNode | ExpressionListMap => {
		const at: SourcePath = [...path, 'edit']
		if (!remove && add.length === 0) {
			const { as } = change!
			const set = changedFields(change!, field => ({ field, ...(as === undefined ? {} : { of: as }) }), value => value, [...at, 'change'])
			return made({ op: 'map', ...(as === undefined ? {} : { as }), set }, [...at, 'change'], true)
		}
		const { fields } = definition.nouns[noun]!.type as ExpressionListType
		const own = (field: string): ExpressionNode => ({ field, of: ROW })
		const changes = change ? changedFields(change, own, value => reading(value, change.as), [...at, 'change']) : {}
		const where: ExpressionPredicate | undefined = remove && made<ExpressionPredicate>({ op: 'not', args: [made(reading(remove.where, remove.as), [...at, 'remove', 'where'], true)] }, [...at, 'remove', 'where'])
		const record = Object.fromEntries(Object.keys(fields)
			.map(field => [field, Object.hasOwn(changes, field) ? changes[field]! : own(field)]))
		return whole(property, noun, [
			made({ op: 'collect', list: noun, as: ROW, ...(where ? { where } : {}), of: made({ record }, at) } as ExpressionCollect, at),
			// 只有一筆的清單，順序就是它自己（`placed`）。
			...add.map((item, index) => made({ op: 'collect', list: SINGLE, as: ROW, placed: true, of: made({ record: item.record }, [...at, 'add', index], true) } as ExpressionCollect, [...at, 'add', index])),
		], path)
	}

	let found = false
	const properties = Object.fromEntries(Object.entries(definition.properties ?? {})
		.map(([name, property]): [string, ExpressionProperty] => {
			const entries = Object.entries(property.followUp ?? {})
				.map(([noun, entry]) => {
					const path: SourcePath = ['properties', name, 'followUp', noun]
					if (isEdit(entry)) {
						found = true
						return [noun, edited(name, noun, entry, path)] as const
					}
					const { type } = definition.nouns[noun]!
					if (type.type !== 'list' || !('formula' in entry))
						return [noun, entry] as const
					found = true
					const record = Object.fromEntries(Object.keys((definition.formulas![entry.formula]!.type as ExpressionListType).fields)
						.map((field): [string, ExpressionNode] => [field, { field, of: ROW }]))
					return [noun, whole(name, noun, [made({ op: 'collect', list: { formula: entry.formula }, as: ROW, of: made({ record }, path) } as ExpressionCollect, path)], path)] as const
				})
			return [name, property.followUp ? { ...property, followUp: Object.fromEntries(entries) } : property]
		}))
	if (!found)
		return undefined
	const rewritten: ExpressionDefinition = { ...definition, formulas, properties }
	return {
		definition: rewritten,
		locate: (path, exact) => {
			let at: unknown = rewritten
			let [from, depth]: [{ readonly path: SourcePath, readonly same: boolean }, number] = [{ path: [], same: true }, 0]
			for (const [index, segment] of path.entries()) {
				at = typeof at === 'object' && at !== null ? (at as Record<string | number, unknown>)[segment] : undefined
				const origin = typeof at === 'object' && at !== null ? origins.get(at) : undefined
				if (origin)
					[from, depth] = [origin, index + 1]
			}
			return from.same ? { path: [...from.path, ...path.slice(depth)], exact } : { path: from.path, exact: false }
		},
	}
}

/** 讀 `alias` 這一筆的地方改成讀 {@link ROW}：`remove` 和 `change` 的代號各取各的，接成一份之後要用同一個。沒有取代號時讀的就是最裡面的那一筆，不用改。 */
function reading<T>(value: T, alias: string | undefined): T {
	if (alias === undefined || typeof value !== 'object' || value === null)
		return value
	if (Array.isArray(value))
		return value.map(item => reading(item, alias)) as T
	// 字面值裡沒有代號，但是集合的 `of` 可能剛好同名。
	if ('literal' in value)
		return value
	const each = (fields: object): object => Object.fromEntries(Object.entries(fields)
		.map(([key, item]) => [key, reading(item, alias)]))
	// `record` 的欄位可以叫任何名稱，包括 `literal`。
	if ('record' in value)
		return { ...value, record: each(value.record as object) }
	const { of, position } = value as { readonly of?: unknown, readonly position?: unknown }
	return { ...each(value), ...(of === alias ? { of: ROW } : {}), ...(position === alias ? { position: ROW } : {}) } as T
}
