import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { analyzeExpressionBranches } from './branches'
import { defineExpression, getExpressionDependencies } from './definition'
import { evaluateExpression, evaluateExpressionProperty } from './evaluation'
import { followSteps, integrityIssues, integrityMessage, listType } from './lists'
import { analyzeExpressionMonotonicity } from './monotonicity'
import { generateExpressionMutants } from './mutants'
import { analyzeExpressionRanges, proveExpression } from './proof'
import { checkExpression, repairInputs, sampleExpression } from './sampling'
import { expressionValueSchema } from './schema'
import { checkExpressionShape } from './shape'

// list 的識別欄位、ref、沿 ref 讀、量詞、list 的 count、unionOver 和 intersectOver（D466、D467 (2)(3)、D487）。
const PERMISSIONS = ['READ', 'WRITE', 'ADMIN']
function nouns(maxItems?: number): ExpressionDefinition['nouns'] {
	const bound = maxItems === undefined ? {} : { maxItems }
	return {
		apps: { type: { type: 'list', identity: 'key', fields: { key: { type: 'text' }, designSystem: { type: 'enum', values: ['MATERIAL', 'CUSTOM'] }, budget: { type: 'integer', min: '0', max: '100' } }, ...bound } },
		views: { type: { type: 'list', identity: 'id', fields: { id: { type: 'integer', min: '1', max: '50' }, app: { type: 'ref', list: 'apps' }, perms: { type: 'set', values: PERMISSIONS } }, ...bound } },
		widgets: { type: { type: 'list', fields: { view: { type: 'ref', list: 'views' }, size: { type: 'integer', min: '0', max: '9' } }, ...bound } },
		limit: { type: { type: 'integer', min: '0', max: '9' } },
	}
}
const field = (key: string, ...follow: string[]): ExpressionNode => follow.length === 0 ? { field: key } : { field: key, follow }
const integer = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const enumValue = (value: string): ExpressionNode => ({ literal: { type: 'enum', value } })
const text = (value: string): ExpressionNode => ({ literal: { type: 'text', value } })

function define(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function problems(definition: unknown): string[] {
	const result = defineExpression(definition)
	return result.valid ? [] : result.diagnostics.map(item => `${item.code} ${JSON.stringify(item.path)} ${item.message}`)
}
function shape(value: unknown, kind: 'type' | 'expression' | 'predicate'): string[] {
	const result = checkExpressionShape(value, kind)
	return result.valid ? [] : result.diagnostics.map(item => `${item.code} ${JSON.stringify(item.path)} ${item.message}`)
}

const apps = [{ key: 'shop', designSystem: 'MATERIAL', budget: '10' }, { key: 'admin', designSystem: 'CUSTOM', budget: '20' }]
const views = [{ id: '1', app: 'shop', perms: ['READ'] }, { id: '2', app: 'admin', perms: ['READ', 'WRITE'] }]

describe('shape of identity, ref and follow', () => {
	it('accepts an identity of a text, integer or enum field and rejects any other', () => {
		for (const type of ['text', 'integer']) {
			expect(shape({ type: 'list', identity: 'k', fields: { k: { type } } }, 'type'))
				.toEqual([])
		}
		expect(shape({ type: 'list', identity: 'k', fields: { k: { type: 'enum', values: ['A'] } } }, 'type'))
			.toEqual([])
		for (const k of [{ type: 'boolean' }, { type: 'decimal', scale: 1 }, { type: 'set', values: ['A'] }, { type: 'ref', list: 'other' }]) {
			expect(shape({ type: 'list', identity: 'k', fields: { k } }, 'type'))
				.toEqual(['SHAPE_INVALID ["identity"] identity is the key of a field of this list whose type is text, integer or enum'])
		}
		expect(shape({ type: 'list', identity: 'missing', fields: { k: { type: 'text' } } }, 'type'))
			.toEqual(['SHAPE_INVALID ["identity"] identity is the key of a field of this list whose type is text, integer or enum'])
		expect(shape({ type: 'list', identity: 3, fields: { k: { type: 'text' } } }, 'type'))
			.toEqual(['SHAPE_INVALID ["identity"] identity is the key of a field of this list whose type is text, integer or enum'])
		// 欄位本身有錯時兩個都報。
		expect(shape({ type: 'list', identity: 'k', fields: { k: { type: 'nope' } } }, 'type'))
			.toHaveLength(2)
	})

	it('accepts a ref only as a field of a list', () => {
		expect(shape({ type: 'list', fields: { parent: { type: 'ref', list: 'nodes' } } }, 'type'))
			.toEqual([])
		expect(shape({ type: 'ref', list: 'nodes' }, 'type')).not.toEqual([])
		expect(shape({ type: 'list', fields: { parent: { type: 'ref' } } }, 'type'))
			.toEqual(['SHAPE_INVALID ["fields","parent"] Expected { type: "ref", list: <list noun> }'])
		expect(shape({ type: 'list', fields: { parent: { type: 'ref', list: 'n', extra: 1 } } }, 'type'))
			.toEqual(['SHAPE_INVALID ["fields","parent"] Expected { type: "ref", list: <list noun> }'])
		expect(shape({ type: 'list', fields: { parent: { type: 'ref', list: 'Not-a-name' } } }, 'type'))
			.toEqual(['NAME_INVALID ["fields","parent","list"] Names are camelCase identifiers'])
	})

	it('checks follow, and asks which item a field belongs to when quantifiers are nested', () => {
		const sum: ExpressionNode = { op: 'sum', list: 'l', of: field('a', 'b') }
		expect(shape(sum, 'expression'))
			.toEqual([])
		for (const follow of [[], 'b', [1], ['Bad-key']]) {
			expect(shape({ op: 'sum', list: 'l', of: { field: 'a', follow } }, 'expression'))
				.toEqual(['SHAPE_INVALID ["of","follow"] Expected follow: a list of at least one field key'])
		}
		expect(shape(field('a'), 'expression'))
			.toEqual(['FIELD_OUTSIDE_LIST [] field is only allowed inside sum, count, forall, exists, unionOver and intersectOver'])
		const nested = 'More than one item is in reach here; name each with as on its operator, and say which one this field belongs to with of'
		const inner: Record<string, ExpressionNode | ExpressionPredicate> = {
			count: { op: 'count', list: 'm' },
			unionOver: { op: 'unionOver', list: 'm', of: field('s') },
			intersectOver: { op: 'intersectOver', list: 'm', of: field('s') },
		}
		for (const node of Object.values(inner)) {
			expect(shape({ op: 'sum', list: 'l', of: node }, 'expression'))
				.toEqual('of' in node ? [`UNKNOWN_ITEM ["of","of"] ${nested}`] : [])
			expect(shape(node, 'expression'))
				.toEqual([])
		}
		expect(shape({ op: 'forall', list: 'l', holds: { op: 'exists', list: 'm', holds: { op: 'eq', args: [field('a'), integer('1')] } } }, 'predicate'))
			.toEqual([`UNKNOWN_ITEM ["holds","holds","args",0] ${nested}`])
		expect(shape({ op: 'count', list: 'l', where: { op: 'forall', list: 'm', holds: { op: 'eq', args: [field('a'), integer('1')] } } }, 'expression'))
			.toEqual([`UNKNOWN_ITEM ["where","holds","args",0] ${nested}`])
		expect(shape({ op: 'exists', list: 'l', holds: { predicate: 'p' } }, 'predicate'))
			.toEqual(['FIELD_OUTSIDE_LIST ["holds"] A named predicate cannot be used inside sum, count, forall, exists, unionOver or intersectOver'])
		expect(shape({ op: 'count', list: 'l', where: { op: 'gt', args: [field('a'), integer('1')] } }, 'expression'))
			.toEqual([])
		expect(shape({ op: 'count', list: 'l', extra: 1 }, 'expression')).not.toEqual([])
		expect(shape({ op: 'unionOver', list: 'l' }, 'expression')).not.toEqual([])
		expect(shape({ op: 'forall', list: 3, holds: { op: 'not', args: [{ op: 'eq', args: [integer('1'), integer('1')] }] } }, 'predicate')).not.toEqual([])
		const holds = { op: 'not', args: [{ op: 'eq', args: [integer('1'), integer('1')] }] }
		for (const [value, kind] of [
			[{ op: 'exists', list: 3, holds }, 'predicate'],
			[{ op: 'exists', list: 'l', holds, extra: 1 }, 'predicate'],
			[{ op: 'count', list: 3, where: holds }, 'expression'],
			[{ op: 'unionOver', list: 3, of: field('s') }, 'expression'],
			[{ op: 'intersectOver', list: 'l', of: field('s'), extra: 1 }, 'expression'],
		] as const) {
			expect(shape(value, kind), JSON.stringify(value))
				.toEqual([expect.stringMatching(value.list === 3 ? /^SHAPE_INVALID \["list"\] Expected the name of a list noun/u : /^SHAPE_INVALID \[\] /u)])
		}
		for (const ref of [{ type: 'ref', list: 3 }, { type: 'ref' }, { type: 'ref', list: 'l', extra: 1 }]) {
			expect(shape({ type: 'list', fields: { r: ref } }, 'type'), JSON.stringify(ref))
				.toEqual([expect.stringMatching(/^SHAPE_INVALID \["fields","r"\] /u)])
		}
		for (const follow of [[], ['ok', 3], ['Bad name'], 'x']) {
			expect(shape({ op: 'count', list: 'l', where: { op: 'eq', args: [{ field: 'a', follow }, integer('1')] } }, 'expression'), JSON.stringify(follow))
				.toEqual(['SHAPE_INVALID ["where","args",0,"follow"] Expected follow: a list of at least one field key'])
		}
		expect(shape({ op: 'count', list: 'l', where: { op: 'eq', args: [{ field: 'a', follow: ['b', 'c'] }, integer('1')] } }, 'expression'))
			.toEqual([])
	})
})

describe('references and types', () => {
	it('checks that a ref points to a list with an identity', () => {
		const base = { other: { type: { type: 'list', fields: { x: { type: 'text' } } } }, scalar: { type: { type: 'integer' } } }
		const at = (list: string) => problems({ nouns: { ...base, l: { type: { type: 'list', fields: { r: { type: 'ref', list } } } } } })
		expect(at('missing'))
			.toEqual(['UNKNOWN_NOUN ["nouns","l","type","fields","r","list"] Unknown noun "missing"'])
		expect(at('other'))
			.toEqual(['TYPE_MISMATCH ["nouns","l","type","fields","r","list"] other has no identity; a ref points to a list with an identity'])
		expect(at('scalar'))
			.toEqual(['TYPE_MISMATCH ["nouns","l","type","fields","r","list"] scalar is not a list; a ref points to a list with an identity'])
		// 指到自己可以。
		expect(problems({ nouns: { tree: { type: { type: 'list', identity: 'id', fields: { id: { type: 'integer' }, parent: { type: 'ref', list: 'tree' } } } } } }))
			.toEqual([])
	})

	it('types a ref as the identity of its list and follow as the last field', () => {
		const ok = (predicate: ExpressionPredicate) => problems({ nouns: nouns(2), predicates: { p: { predicate } } })
		expect(ok({ op: 'forall', list: 'views', holds: { op: 'eq', args: [field('app'), text('shop')] } }))
			.toEqual([])
		expect(ok({ op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('view', 'app', 'designSystem'), enumValue('MATERIAL')] } }))
			.toEqual([])
		expect(ok({ op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('view'), integer('3')] } }))
			.toEqual([])
		expect(ok({ op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('view'), text('x')] } })[0])
			.toMatch(/^TYPE_MISMATCH/)
		expect(ok({ op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('size', 'app'), integer('1')] } }))
			.toEqual(['TYPE_MISMATCH ["predicates","p","predicate","holds","args",0] size of widgets is neither a ref nor a record; follow reads along refs and into records'])
		expect(ok({ op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('view', 'app', 'color'), integer('1')] } }))
			.toEqual(['UNKNOWN_FIELD ["predicates","p","predicate","holds","args",0,"follow",1] Unknown field "color"'])
		expect(ok({ op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('view', 'perms', 'x'), integer('1')] } }))
			.toEqual(['TYPE_MISMATCH ["predicates","p","predicate","holds","args",0,"follow",0] perms of views is neither a ref nor a record; follow reads along refs and into records'])
		expect(ok({ op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('nope'), integer('1')] } }))
			.toEqual(['UNKNOWN_FIELD ["predicates","p","predicate","holds","args",0] Unknown field "nope"'])
		expect(ok({ op: 'exists', list: 'limit', holds: { op: 'eq', args: [integer('1'), integer('1')] } }))
			.toEqual(['TYPE_MISMATCH ["predicates","p","predicate","list"] limit is not a list'])
		expect(ok({ op: 'exists', list: 'nope', holds: { op: 'eq', args: [integer('1'), integer('1')] } }))
			.toEqual(['UNKNOWN_NOUN ["predicates","p","predicate","list"] Unknown noun "nope"'])
	})

	it('types count over a list as an integer and the aggregates as the set of the field', () => {
		const formula = (type: unknown, expression: ExpressionNode) => problems({ nouns: nouns(2), formulas: { f: { type, expression } } })
		expect(formula({ type: 'integer' }, { op: 'count', list: 'views' }))
			.toEqual([])
		expect(formula({ type: 'integer' }, { op: 'count', list: 'views', where: { op: 'contains', args: [field('perms'), enumValue('READ')] } }))
			.toEqual([])
		expect(formula({ type: 'integer' }, { op: 'count', list: 'views', where: { op: 'eq', args: [field('id'), text('x')] } })[0])
			.toMatch(/^TYPE_MISMATCH/)
		expect(formula({ type: 'set', values: PERMISSIONS }, { op: 'unionOver', list: 'views', of: field('perms') }))
			.toEqual([])
		expect(formula({ type: 'set', values: PERMISSIONS }, { op: 'intersectOver', list: 'views', of: field('perms') }))
			.toEqual([])
		expect(formula({ type: 'set', values: PERMISSIONS }, { op: 'unionOver', list: 'views', of: field('id') }))
			.toEqual(['TYPE_MISMATCH ["formulas","f","expression","of"] Expected a set, found integer'])
		expect(formula({ type: 'integer' }, { op: 'count', list: 'limit' }))
			.toEqual(['TYPE_MISMATCH ["formulas","f","expression","list"] limit is not a list'])
		expect(formula({ type: 'set', values: PERMISSIONS }, { op: 'unionOver', list: 'limit', of: field('perms') }))
			.toEqual(['TYPE_MISMATCH ["formulas","f","expression","list"] limit is not a list'])
		// 位置指到出錯的那一段。
		expect(formula({ type: 'integer' }, { op: 'count', arg: integer('1') }))
			.toEqual(['TYPE_MISMATCH ["formulas","f","expression","arg"] Expected a set, found integer'])
		expect(formula({ type: 'integer' }, { op: 'count', list: 'views', where: { op: 'eq', args: [field('nope'), integer('1')] } }))
			.toEqual(['UNKNOWN_FIELD ["formulas","f","expression","where","args",0] Unknown field "nope"'])
		expect(formula({ type: 'text' }, { op: 'count', list: 'views', where: { op: 'eq', args: [field('id'), integer('1')] } }))
			.toEqual(['TYPE_MISMATCH ["formulas","f"] The expression is integer but the formula declares text'])
		expect(formula({ type: 'set', values: PERMISSIONS }, { op: 'intersectOver', list: 'views', of: field('nope') }))
			.toEqual(['UNKNOWN_FIELD ["formulas","f","expression","of"] Unknown field "nope"'])
		expect(formula({ type: 'integer' }, { op: 'count', arg: { noun: 'nope' } }))
			.toEqual(['UNKNOWN_NOUN ["formulas","f","expression","arg"] Unknown noun "nope"'])
		// 性質的 map 寫 ref 欄位：值是對方識別欄位的型別。
		const mapped = (value: ExpressionNode) => problems({ nouns: nouns(), properties: { m: { followUp: { widgets: { op: 'map', set: { view: value } } }, holds: { op: 'gte', args: [{ op: 'count', list: 'widgets' }, integer('0')] } } } })
		expect(mapped(integer('1')))
			.toEqual([])
		expect(mapped(text('x')))
			.toEqual(['TYPE_MISMATCH ["properties","m","followUp","widgets","set","view"] The expression is text but the field declares integer'])
		// ref 指錯時不再往下檢查運算式（沿 ref 讀的型別解析不了）。
		expect(problems({ nouns: { l: { type: { type: 'list', fields: { r: { type: 'ref', list: 'nope' } } } } }, predicates: { p: { predicate: { op: 'forall', list: 'l', holds: { op: 'eq', args: [field('r', 'x'), integer('1')] } } } } }))
			.toEqual(['UNKNOWN_NOUN ["nouns","l","type","fields","r","list"] Unknown noun "nope"'])
	})

	it('records the lists a follow passes through as dependencies', () => {
		const handle = define({ nouns: nouns(2), predicates: {
			read: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'gt', args: [field('size'), integer('0')] } } },
			follow: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('view', 'app', 'designSystem'), enumValue('MATERIAL')] } } },
		} })
		const graph = getExpressionDependencies(handle)!
		expect(graph.predicates.read!.nouns)
			.toEqual(['widgets'])
		expect(graph.predicates.follow!.nouns)
			.toEqual(['apps', 'views', 'widgets'])
	})

	it('checks a followUp map that sets a ref field against the identity type', () => {
		const base = { nouns: nouns(2) }
		const property = (value: ExpressionNode) => problems({ ...base, properties: { p: { followUp: { views: { op: 'map', set: { app: value } } }, holds: { op: 'eq', args: [integer('1'), integer('1')] } } } })
		expect(property(text('admin')))
			.toEqual([])
		expect(property(integer('1'))[0])
			.toMatch(/^TYPE_MISMATCH/)
	})
})

describe('evaluation', () => {
	const handle = () => define({ nouns: nouns(), formulas: {
		readable: { type: { type: 'integer' }, expression: { op: 'count', list: 'views', where: { op: 'contains', args: [field('perms'), enumValue('READ')] } } },
		all: { type: { type: 'integer' }, expression: { op: 'count', list: 'views' } },
		union: { type: { type: 'set', values: PERMISSIONS }, expression: { op: 'unionOver', list: 'views', of: field('perms') } },
		common: { type: { type: 'set', values: PERMISSIONS }, expression: { op: 'intersectOver', list: 'views', of: field('perms') } },
		budget: { type: { type: 'integer' }, expression: { op: 'sum', list: 'widgets', of: field('view', 'app', 'budget') } },
	}, predicates: {
		material: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('view', 'app', 'designSystem'), enumValue('MATERIAL')] } } },
		anyAdmin: { predicate: { op: 'exists', list: 'views', holds: { op: 'eq', args: [field('app'), text('admin')] } } },
	} })

	it('counts, quantifies and aggregates over the items', () => {
		const widgets = [{ view: '1', size: '1' }, { view: '2', size: '2' }, { view: '1', size: '3' }]
		const result = evaluateExpression(handle(), { apps, views, widgets })
		expect(result)
			.toMatchObject({ success: true, formulas: {
				readable: { status: 'value', value: { type: 'integer', value: '2' } },
				all: { status: 'value', value: { type: 'integer', value: '2' } },
				union: { status: 'value', value: { type: 'set', values: ['READ', 'WRITE'] } },
				common: { status: 'value', value: { type: 'set', values: ['READ'] } },
				budget: { status: 'value', value: { type: 'integer', value: '40' } },
			}, predicates: { material: { status: 'value', value: false }, anyAdmin: { status: 'value', value: true } } })
	})

	it('gives the empty results on empty lists (forall holds, exists does not, the intersection is every value)', () => {
		const result = evaluateExpression(handle(), { apps: [], views: [], widgets: [] })
		expect(result)
			.toMatchObject({ success: true, formulas: {
				readable: { value: { type: 'integer', value: '0' } },
				all: { value: { type: 'integer', value: '0' } },
				union: { value: { type: 'set', values: [] } },
				common: { value: { type: 'set', values: PERMISSIONS } },
				budget: { value: { type: 'integer', value: '0' } },
			}, predicates: { material: { value: true }, anyAdmin: { value: false } } })
	})

	it('counts only the items that match where', () => {
		const more = [...views, { id: '3', app: 'shop', perms: ['WRITE'] }]
		expect(evaluateExpression(handle(), { apps, views: more, widgets: [] }))
			.toMatchObject({ success: true, formulas: {
				readable: { value: { type: 'integer', value: '2' } },
				all: { value: { type: 'integer', value: '3' } },
				common: { value: { type: 'set', values: [] } },
			} })
	})

	it('evaluates every item and fails when one fails, like sum', () => {
		const failing = define({ nouns: nouns(), predicates: { p: { predicate: { op: 'exists', list: 'widgets', holds: { op: 'gt', args: [{ op: 'div', args: [integer('1'), field('size')], scale: 0, rounding: 'down' }, integer('0')] } } } } })
		expect(evaluateExpression(failing, { widgets: [{ view: '1', size: '1' }, { view: '1', size: '0' }] }))
			.toMatchObject({ success: true, predicates: { p: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO' } } } })
	})

	it('rejects duplicate identities and refs to missing items, and checks refs only when the target is given (D487 (1))', () => {
		const result = evaluateExpression(handle(), { apps: [...apps, { key: 'shop', designSystem: 'CUSTOM', budget: '0' }], views: [...views, { id: '3', app: 'gone', perms: [] }], widgets: [] }, { formulas: ['all'], predicates: [] })
		expect(result)
			.toEqual({ success: false, diagnostics: [
				{ code: 'INPUT_INVALID', severity: 'error', path: ['apps', 2, 'key'], message: 'The identity key shop is also the identity of item 0; identities are unique in a list' },
				{ code: 'INPUT_INVALID', severity: 'error', path: ['views', 2, 'app'], message: 'No item of apps has the identity gone; a ref holds the identity of an item of its list' },
			] })
		// `all` 只讀 views：沒有給 apps 時 views 的 ref 不檢查。
		expect(evaluateExpression(handle(), { views: [...views, { id: '3', app: 'gone', perms: [] }] }, { formulas: ['all'], predicates: [] }))
			.toMatchObject({ success: true, formulas: { all: { value: { type: 'integer', value: '3' } } } })
		// 沿 ref 讀時對方是要的輸入。
		expect(evaluateExpression(handle(), { views, widgets: [] }, { formulas: ['budget'], predicates: [] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_MISSING', path: ['apps'] }] })
		// 數值的識別值依數學上的值比較。
		expect(evaluateExpression(handle(), { views: [{ id: '1', app: 'x', perms: [] }, { id: '1.0', app: 'y', perms: [] }] }, { formulas: ['all'], predicates: [] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID', path: ['views', 1, 'id'] }] })
	})

	it('discards a follow-up that breaks referential integrity', () => {
		const definition = { nouns: nouns(), predicates: {
			custom: { predicate: { op: 'forall', list: 'views', holds: { op: 'eq', args: [field('app', 'designSystem'), enumValue('CUSTOM')] } } },
		}, properties: {
			move: { followUp: { views: { op: 'map', set: { app: text('gone') } } }, holds: { op: 'exists', list: 'views', holds: { op: 'eq', args: [field('app'), text('gone')] } } },
			rename: { followUp: { apps: { op: 'map', set: { key: text('same') } } }, holds: { op: 'eq', args: [{ op: 'count', list: 'apps' }, integer('2')] } },
			keep: { followUp: { views: { op: 'map', set: { app: text('admin') } } }, holds: { predicate: 'custom', run: 'followUp' } },
		} }
		const handle = define(definition)
		expect(evaluateExpressionProperty(handle, 'move', { apps, views }))
			.toEqual({ success: true, outcome: 'discarded', diagnostic: { code: 'INPUT_INVALID', severity: 'error', path: ['properties', 'move', 'followUp', 'views', 0, 'app'], message: 'No item of apps has the identity gone; a ref holds the identity of an item of its list' } })
		expect(evaluateExpressionProperty(handle, 'rename', { apps }))
			.toMatchObject({ success: true, outcome: 'discarded', diagnostic: { path: ['properties', 'rename', 'followUp', 'apps', 1, 'key'] } })
		expect(evaluateExpressionProperty(handle, 'keep', { apps, views }))
			.toMatchObject({ success: true, outcome: 'holds', followUp: { views: [{ id: '1', app: 'admin', perms: ['READ'] }, { id: '2', app: 'admin', perms: ['READ', 'WRITE'] }] } })
	})

	it('lists the integrity issues in a stable order', () => {
		const definition = nouns() as ExpressionDefinition['nouns']
		const issues = integrityIssues({ nouns: definition }, new Map<string, readonly Record<string, string>[]>([
			['widgets', [{ view: '9' }]],
			['views', [{ id: '1', app: 'x' }, { id: '1', app: 'x' }]],
			['apps', [{ key: 'y' }]],
		]), value => value)
		expect(issues.map(integrityMessage))
			.toEqual([
				'The identity id 1 is also the identity of item 0; identities are unique in a list',
				'No item of apps has the identity x; a ref holds the identity of an item of its list',
				'No item of apps has the identity x; a ref holds the identity of an item of its list',
				'No item of views has the identity 9; a ref holds the identity of an item of its list',
			])
		expect(issues.map(issue => [issue.kind, issue.list, issue.index, issue.field]))
			.toEqual([['duplicate', 'views', 1, 'id'], ['missing', 'views', 0, 'app'], ['missing', 'views', 1, 'app'], ['missing', 'widgets', 0, 'view']])
		const failed = (reason: 'unknown-field' | 'not-ref') => ({ error: expect.objectContaining({ reason }) as unknown })
		expect(followSteps({ nouns: definition }, 'widgets', 'nope'))
			.toEqual(failed('unknown-field'))
		expect(followSteps({ nouns: definition }, 'widgets', 'size', ['app']))
			.toEqual(failed('not-ref'))
	})
})

describe('proofs and samples', () => {
	const claim = (predicate: ExpressionPredicate, maxItems = 2) => proveExpression(define({ nouns: nouns(maxItems), predicates: { p: { predicate } } }), { kind: 'always', predicate: 'p' })

	it('proves claims that hold because identities are unique', () => {
		// 同一個識別值最多一筆。
		const one: ExpressionPredicate = { op: 'lte', args: [{ op: 'count', list: 'views', where: { op: 'eq', args: [field('id'), integer('7')] } }, integer('1')] }
		expect(claim(one, 3))
			.toMatchObject({ status: 'proved', method: 'linear' })
		// enum 的識別欄位：筆數不超過值的個數。
		const enumIdentity = define({ nouns: { colors: { type: { type: 'list', identity: 'c', maxItems: 4, fields: { c: { type: 'enum', values: ['R', 'G'] } } } } }, predicates: { p: { predicate: { op: 'lte', args: [{ op: 'count', list: 'colors' }, integer('2')] } } } })
		expect(proveExpression(enumIdentity, { kind: 'always', predicate: 'p' }))
			.toMatchObject({ status: 'proved' })
	})

	it('proves claims that hold because refs point to existing items', () => {
		// 每個 widget 的 view 的 app 都存在：沿 ref 讀到的 app 的 key 等於某個 app 的 key。
		const exists: ExpressionPredicate = { op: 'all', args: [
			{ op: 'forall', list: 'apps', holds: { op: 'eq', args: [field('designSystem'), enumValue('MATERIAL')] } },
			{ op: 'not', args: [{ op: 'forall', list: 'widgets', holds: { op: 'eq', args: [field('view', 'app', 'designSystem'), enumValue('MATERIAL')] } }] },
		] }
		expect(claim({ op: 'not', args: [exists] }))
			.toMatchObject({ status: 'proved', method: 'linear' })
		// 有 widget 就有 view。
		const parent: ExpressionPredicate = { op: 'any', args: [
			{ op: 'not', args: [{ op: 'exists', list: 'widgets', holds: { op: 'gte', args: [field('size'), integer('0')] } }] },
			{ op: 'gte', args: [{ op: 'count', list: 'views' }, integer('1')] },
		] }
		expect(claim(parent))
			.toMatchObject({ status: 'proved', method: 'linear' })
	})

	it('finds counterexamples that respect referential integrity', () => {
		const result = claim({ op: 'forall', list: 'widgets', holds: { op: 'lte', args: [field('view', 'app', 'budget'), integer('50')] } })
		expect(result.status)
			.toBe('counterexample')
		const inputs = (result as { inputs: Record<string, readonly Record<string, unknown>[]> }).inputs
		const views = inputs.views!
		const apps = inputs.apps!
		for (const widget of inputs.widgets!) {
			expect(views.some(view => view.id === widget.view))
				.toBe(true)
		}
		for (const view of views) {
			expect(apps.some(app => app.key === view.app))
				.toBe(true)
		}
		expect(new Set(apps.map(app => app.key)).size)
			.toBe(apps.length)
	})

	it('proves the aggregates and quantifiers over the slots', () => {
		const definition = { nouns: nouns(3), predicates: {
			union: { predicate: { op: 'subset', args: [{ op: 'intersectOver', list: 'views', of: field('perms') }, { op: 'unionOver', list: 'views', of: field('perms') }] } },
			dual: { predicate: { op: 'any', args: [
				{ op: 'not', args: [{ op: 'forall', list: 'views', holds: { op: 'contains', args: [field('perms'), enumValue('READ')] } }] },
				{ op: 'contains', args: [{ op: 'intersectOver', list: 'views', of: field('perms') }, enumValue('READ')] },
			] } },
			countBound: { predicate: { op: 'lte', args: [{ op: 'count', list: 'views', where: { op: 'contains', args: [field('perms'), enumValue('ADMIN')] } }, { op: 'count', list: 'views' }] } },
			existsUnion: { predicate: { op: 'any', args: [
				{ op: 'not', args: [{ op: 'exists', list: 'views', holds: { op: 'contains', args: [field('perms'), enumValue('WRITE')] } }] },
				{ op: 'contains', args: [{ op: 'unionOver', list: 'views', of: field('perms') }, enumValue('WRITE')] },
			] } },
		} }
		const handle = define(definition)
		for (const name of ['countBound', 'existsUnion']) {
			expect(proveExpression(handle, { kind: 'always', predicate: name }))
				.toMatchObject({ status: 'proved' })
		}
		// 空的 list 時交集是全部的值，`intersectOver ⊆ unionOver` 不成立。
		expect(proveExpression(handle, { kind: 'always', predicate: 'union' }))
			.toMatchObject({ status: 'counterexample', inputs: { views: [] } })
		expect(proveExpression(handle, { kind: 'always', predicate: 'dual' }))
			.toMatchObject({ status: 'proved' })
	})

	it('reports an unbounded list and samples with integrity-respecting inputs', () => {
		const handle = define({ nouns: nouns(), predicates: { p: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'gte', args: [{ op: 'add', args: [field('view', 'app', 'budget'), field('size')] }, field('size')] } } } } })
		const checked = checkExpression(handle, { kind: 'always', predicate: 'p' }, { samples: 60, limits: { maxWork: 100_000 } })
		expect(checked)
			.toMatchObject({ status: 'sampled', proof: { reason: 'unbounded-list' } })
		const counts = (checked as { counts: { checked: number, limited: number } }).counts
		expect(counts.limited)
			.toBe(0)
		expect(counts.checked)
			.toBe(60)
	})

	it('finds sampled counterexamples whose inputs are valid', () => {
		const handle = define({ nouns: nouns(), predicates: { p: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'neq', args: [field('view', 'app', 'designSystem'), enumValue('CUSTOM')] } } } } })
		const result = sampleExpression(handle, { kind: 'always', predicate: 'p' }, { samples: 200 })
		expect(result.status)
			.toBe('counterexample')
		expect(evaluateExpression(handle, (result as { inputs: Record<string, unknown> }).inputs).success)
			.toBe(true)
	})

	it('samples only inputs with distinct identities and refs that point to an item, for every kind of identity (D467 (2))', () => {
		const kinds: Record<string, Record<string, unknown>> = {
			narrow: { type: 'integer', min: '0', max: '2' },
			negative: { type: 'integer', max: '-3' },
			open: { type: 'integer' },
			text: { type: 'text' },
			few: { type: 'enum', values: ['A', 'B'] },
		}
		for (const [kind, identity] of Object.entries(kinds)) {
			const handle = define({ nouns: {
				parents: { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: identity as ExpressionNode & Record<string, never>, weight: { type: 'integer', min: '0', max: '5' } } } },
				children: { type: { type: 'list', maxItems: 3, fields: { parent: { type: 'ref', list: 'parents' }, size: { type: 'integer', min: '0', max: '5' } } } },
			} as never, predicates: {
				read: { predicate: { op: 'forall', list: 'children', holds: { op: 'gte', args: [{ op: 'add', args: [field('parent', 'weight'), field('size')] }, integer('0')] } } },
				// 識別值的值域放得下時，樣本裡有排滿 3 筆的 list，而且每一筆的 ref 都指得到。
				full: { predicate: { op: 'any', args: [
					{ op: 'lt', args: [{ op: 'count', list: 'parents' }, integer('3')] },
					{ op: 'lt', args: [{ op: 'count', list: 'children' }, integer('3')] },
				] } },
			} })
			const sampled = sampleExpression(handle, { kind: 'always', predicate: 'read' }, { samples: 80 })
			expect(sampled, kind)
				.toMatchObject({ status: 'passed', counts: { samples: 80, checked: 80, failed: 0 } })
			const found = sampleExpression(handle, { kind: 'always', predicate: 'full' }, { samples: 200 })
			if (kind === 'few') {
				expect(found.status, kind)
					.toBe('passed')
				continue
			}
			expect(found.status, kind)
				.toBe('counterexample')
			const inputs = (found as unknown as { inputs: { parents: { id: unknown }[], children: { parent: unknown }[] } }).inputs
			expect(evaluateExpression(handle, inputs).success, kind)
				.toBe(true)
			expect(new Set(inputs.parents.map(parent => JSON.stringify(parent.id))).size, kind)
				.toBe(3)
			expect(inputs.children, kind)
				.toHaveLength(3)
		}
	})

	it('repairs a sample: a repeated identity takes the nearest unused value or the item goes, a dangling ref points to an item by position (D467 (2))', () => {
		// 主張也讀一個沒有識別欄位和 ref 的 list：其他 list 照樣要修。
		const handle = (identity: Record<string, unknown>) => define({ nouns: {
			parents: { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: identity as ExpressionNode & Record<string, never> } } },
			children: { type: { type: 'list', maxItems: 3, fields: { parent: { type: 'ref', list: 'parents' } } } },
			notes: { type: { type: 'list', maxItems: 1, fields: { n: { type: 'integer', min: '0', max: '1' } } } },
		} as never, predicates: { read: { predicate: { op: 'gte', args: [{ op: 'add', args: [{ op: 'count', list: 'children' }, { op: 'count', list: 'notes' }] }, { op: 'count', list: 'parents' }] } } } })
		const ids = (identity: Record<string, unknown>, values: readonly string[]) => (repairInputs(handle(identity), { kind: 'always', predicate: 'read' }, { parents: values.map(id => ({ id })), children: [], notes: [] }).parents as { id: string }[]).map(row => row.id)
		// 從原本的值往上、往下輪流找沒用過的值；碰到範圍的邊時只往另一邊。
		expect(ids({ type: 'integer', min: '0', max: '2' }, ['2', '2', '2']))
			.toEqual(['2', '1', '0'])
		expect(ids({ type: 'integer', min: '0', max: '2' }, ['0', '0', '1']))
			.toEqual(['0', '1', '2'])
		expect(ids({ type: 'integer', min: '0', max: '5' }, ['3', '3', '3']))
			.toEqual(['3', '2', '4'])
		expect(ids({ type: 'integer', max: '-3' }, ['-3', '-3']))
			.toEqual(['-3', '-4'])
		expect(ids({ type: 'integer', min: '-9', max: '-8' }, ['-8', '-8', '-8']))
			.toEqual(['-8', '-9'])
		expect(ids({ type: 'integer', min: '1', max: '1' }, ['1', '1', '1']))
			.toEqual(['1'])
		expect(ids({ type: 'integer' }, ['0', '0', '0']))
			.toEqual(['0', '-1', '1'])
		expect(ids({ type: 'enum', values: ['A', 'B'] }, ['B', 'B', 'B']))
			.toEqual(['B', 'A'])
		const texts = ids({ type: 'text' }, ['x', 'x', 'x'])
		expect(texts[0])
			.toBe('x')
		expect(new Set(texts).size)
			.toBe(3)
		// 指不到的 ref 依筆的位置改指對方的某一筆；對方沒有任何一筆時拿掉。
		const numbered = handle({ type: 'integer', min: '1', max: '9' })
		const repair = (parents: readonly string[], children: readonly string[]) => repairInputs(numbered, { kind: 'always', predicate: 'read' }, { parents: parents.map(id => ({ id })), children: children.map(parent => ({ parent })), notes: [{ n: '1' }] })
		expect(repair(['1', '2', '3'], ['9', '1', '7']))
			.toEqual({ parents: [{ id: '1' }, { id: '2' }, { id: '3' }], children: [{ parent: '1' }, { parent: '1' }, { parent: '3' }], notes: [{ n: '1' }] })
		expect(repair([], ['1', '2']))
			.toEqual({ parents: [], children: [], notes: [{ n: '1' }] })
		// 沒有識別欄位和 ref 的 list 照原樣。
		const plain = define({ nouns: { rows: { type: { type: 'list', maxItems: 2, fields: { n: { type: 'integer', min: '0', max: '9' } } } } }, predicates: { p: { predicate: { op: 'gte', args: [{ op: 'count', list: 'rows' }, integer('0')] } } } })
		expect(repairInputs(plain, { kind: 'always', predicate: 'p' }, { rows: [{ n: '1' }, { n: '1' }] }))
			.toEqual({ rows: [{ n: '1' }, { n: '1' }] })
	})

	it('repairs refs again when an item they point to goes (D467 (2))', () => {
		// children 排在 grand、parents 前面：parents 的筆拿掉之後，要再修一輪 children。
		const handle = define({ nouns: {
			grand: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'integer', min: '1', max: '9' } } } },
			parents: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'integer', min: '1', max: '9' }, grand: { type: 'ref', list: 'grand' } } } },
			children: { type: { type: 'list', maxItems: 2, fields: { parent: { type: 'ref', list: 'parents' } } } },
		}, predicates: { read: { predicate: { op: 'gte', args: [{ op: 'add', args: [{ op: 'count', list: 'children' }, { op: 'add', args: [{ op: 'count', list: 'parents' }, { op: 'count', list: 'grand' }] }] }, integer('0')] } } } })
		expect(repairInputs(handle, { kind: 'always', predicate: 'read' }, { grand: [], parents: [{ id: '1', grand: '1' }], children: [{ parent: '1' }] }))
			.toEqual({ grand: [], parents: [], children: [] })
		// 只有對方也在樣本裡時才修 ref（主張沒讀到 parents）。
		const alone = define({ nouns: {
			parents: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'integer', min: '1', max: '9' } } } },
			children: { type: { type: 'list', maxItems: 2, fields: { parent: { type: 'ref', list: 'parents' } } } },
		}, predicates: { read: { predicate: { op: 'gte', args: [{ op: 'count', list: 'children' }, integer('0')] } } } })
		expect(repairInputs(alone, { kind: 'always', predicate: 'read' }, { children: [{ parent: '5' }] }))
			.toEqual({ children: [{ parent: '5' }] })
	})

	it('proves a property whose second run reads the list operations over the changed items', () => {
		const only = (value: string): ExpressionNode => ({ literal: { type: 'set', values: [value] } })
		const set = { type: 'set', values: PERMISSIONS }
		const handle = define({ nouns: nouns(2), formulas: {
			adminCount: { type: { type: 'integer' }, expression: { op: 'count', list: 'views', where: { op: 'contains', args: [field('perms'), enumValue('ADMIN')] } } },
			all: { type: { type: 'integer' }, expression: { op: 'count', list: 'views' } },
			union: { type: set, expression: { op: 'unionOver', list: 'views', of: field('perms') } },
			unionSize: { type: { type: 'integer' }, expression: { op: 'count', arg: { formula: 'union' } } },
			common: { type: set, expression: { op: 'intersectOver', list: 'views', of: field('perms') } },
			rest: { type: set, expression: { op: 'difference', args: [{ formula: 'union' }, only('ADMIN')] } },
			readOnly: { type: set, expression: { op: 'intersect', args: [{ formula: 'union' }, only('READ')] } },
		}, predicates: {
			allAdmin: { predicate: { op: 'forall', list: 'views', holds: { op: 'contains', args: [field('perms'), enumValue('ADMIN')] } } },
		}, properties: {
			// 每一筆的權限都改成只有 ADMIN 之後，第二次求值的每一種 list 運算都看改過的值。
			admins: {
				followUp: { views: { op: 'map', set: { perms: only('ADMIN') } } },
				assume: { op: 'gt', args: [{ op: 'count', list: 'views' }, integer('0')] },
				holds: { op: 'all', args: [
					{ op: 'eq', args: [{ formula: 'adminCount', run: 'followUp' }, { formula: 'all', run: 'followUp' }] },
					{ op: 'eq', args: [{ formula: 'unionSize', run: 'followUp' }, integer('1')] },
					{ op: 'contains', args: [{ formula: 'common', run: 'followUp' }, enumValue('ADMIN')] },
					{ op: 'isEmpty', args: [{ formula: 'rest', run: 'followUp' }] },
					{ op: 'isEmpty', args: [{ formula: 'readOnly', run: 'followUp' }] },
					{ predicate: 'allAdmin', run: 'followUp' },
				] },
			},
			// 第一次求值的值沒有改：同樣的主張不成立。
			before: {
				followUp: { views: { op: 'map', set: { perms: only('ADMIN') } } },
				assume: { op: 'gt', args: [{ op: 'count', list: 'views' }, integer('0')] },
				holds: { predicate: 'allAdmin' },
			},
		} })
		expect(proveExpression(handle, { kind: 'property', property: 'admins' }))
			.toMatchObject({ status: 'proved' })
		// 有筆時交集一定在聯集裡；空的 list 時交集是全部的值、聯集是空的。
		const within = define({ nouns: nouns(2), predicates: {
			within: { predicate: { op: 'any', args: [{ op: 'eq', args: [{ op: 'count', list: 'views' }, integer('0')] }, { op: 'subset', args: [{ op: 'intersectOver', list: 'views', of: field('perms') }, { op: 'unionOver', list: 'views', of: field('perms') }] }] } },
			narrower: { predicate: { op: 'subset', args: [{ op: 'unionOver', list: 'views', of: field('perms') }, { op: 'intersectOver', list: 'views', of: field('perms') }] } },
		} })
		expect(proveExpression(within, { kind: 'always', predicate: 'within' }))
			.toMatchObject({ status: 'proved', method: 'linear' })
		expect(proveExpression(within, { kind: 'always', predicate: 'narrower' }))
			.toMatchObject({ status: 'counterexample' })
		expect(proveExpression(handle, { kind: 'property', property: 'before' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('samples enough distinct texts to fill a list whose identity is text', () => {
		const handle = define({ nouns: {
			parents: { type: { type: 'list', identity: 'id', maxItems: 5, fields: { id: { type: 'text' } } } },
			children: { type: { type: 'list', maxItems: 5, fields: { parent: { type: 'ref', list: 'parents' } } } },
		}, predicates: { notFull: { predicate: { op: 'lt', args: [{ op: 'count', list: 'parents' }, integer('5')] } } } })
		const found = sampleExpression(handle, { kind: 'always', predicate: 'notFull' }, { samples: 200 })
		expect(found.status)
			.toBe('counterexample')
		const inputs = (found as unknown as { inputs: { parents: { id: string }[] } }).inputs
		expect(new Set(inputs.parents.map(parent => parent.id)).size)
			.toBe(5)
	})

	it('does not prove a property whose second run reads along a changed ref', () => {
		// 第二次求值沒有用到沿 ref 讀的複本時照常證明。
		const handle = define({ nouns: nouns(2), properties: {
			resized: { followUp: { widgets: { op: 'map', set: { size: integer('1') } } }, holds: { op: 'forall', list: 'widgets', holds: { op: 'eq', args: [{ field: 'view', follow: ['app', 'budget'] }, integer('0')] } } },
			// 改了 ref 的第二組輸入：證明不看第二組輸入的參照完整性，找到的反例在求值時被捨棄，照實回報沒有確認。
			moved: { followUp: { views: { op: 'map', set: { app: text('admin') } } }, holds: { op: 'forall', list: 'widgets', holds: { op: 'eq', args: [{ field: 'view', follow: ['app', 'budget'] }, integer('0')] } } },
		}, formulas: {
			total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'widgets', of: field('view', 'app', 'budget') } },
		} })
		expect(proveExpression(handle, { kind: 'property', property: 'resized' }))
			.toMatchObject({ status: 'counterexample' })
		expect(proveExpression(handle, { kind: 'property', property: 'moved' }))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed' })
		const changed = define({ nouns: nouns(2), formulas: {
			total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'widgets', of: field('view', 'app', 'budget') } },
		}, properties: {
			moved: { followUp: { views: { op: 'map', set: { app: text('admin') } } }, holds: { op: 'gte', args: [{ formula: 'total', run: 'followUp' }, integer('0')] } },
			budgets: { followUp: { apps: { op: 'map', set: { budget: integer('1') } } }, holds: { op: 'gte', args: [{ formula: 'total', run: 'followUp' }, integer('0')] } },
			sizes: { followUp: { widgets: { op: 'map', set: { size: integer('1') } } }, holds: { op: 'gte', args: [{ formula: 'total', run: 'followUp' }, integer('0')] } },
			// 改的是讀的那一筆自己的 ref 欄位。
			rewired: { followUp: { widgets: { op: 'map', set: { view: integer('1') } } }, holds: { op: 'gte', args: [{ formula: 'total', run: 'followUp' }, integer('0')] } },
		} })
		for (const property of ['moved', 'budgets', 'rewired']) {
			expect(proveExpression(changed, { kind: 'property', property }))
				.toEqual({ status: 'incomplete', reason: 'unsupported', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['properties', property], message: 'The property reads along a ref that its followUp changes, which the proof does not cover' }] })
		}
		expect(proveExpression(changed, { kind: 'property', property: 'sizes' }))
			.toMatchObject({ status: 'proved' })
	})
})

describe('encodings of the edges', () => {
	it('proves with identities and refs that have no bounds or only an upper bound', () => {
		const definition = (identity: { min?: string, max?: string }) => ({ nouns: {
			parents: { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: { type: 'integer', ...identity }, weight: { type: 'integer', min: '0', max: '5' } } } },
			children: { type: { type: 'list', maxItems: 2, fields: { parent: { type: 'ref', list: 'parents' } } } },
		}, predicates: {
			// 同一個識別值最多一筆；沿 ref 讀兩次同一個欄位得到相同的值。
			unique: { predicate: { op: 'lte', args: [{ op: 'count', list: 'parents', where: { op: 'eq', args: [field('id'), integer('-4')] } }, integer('1')] } },
			same: { predicate: { op: 'forall', list: 'children', holds: { op: 'eq', args: [field('parent', 'weight'), field('parent', 'weight')] } } },
			parent: { predicate: { op: 'any', args: [{ op: 'eq', args: [{ op: 'count', list: 'children' }, integer('0')] }, { op: 'gt', args: [{ op: 'count', list: 'parents' }, integer('0')] }] } },
			// 每個 parent 的 weight 是 0 時，沿 ref 讀到的也是 0：只有對到的那一筆的值相等才證得出來。
			inherits: { predicate: { op: 'any', args: [
				{ op: 'not', args: [{ op: 'forall', list: 'parents', holds: { op: 'eq', args: [field('weight'), integer('0')] } }] },
				{ op: 'forall', list: 'children', holds: { op: 'eq', args: [field('parent', 'weight'), integer('0')] } },
			] } },
			// 兩個 child 可以指到 weight 不同的兩個 parent：每一筆各自對到自己的那一筆，不共用。
			apart: { predicate: { op: 'any', args: [
				{ op: 'not', args: [{ op: 'exists', list: 'children', holds: { op: 'eq', args: [field('parent', 'weight'), integer('1')] } }] },
				{ op: 'not', args: [{ op: 'exists', list: 'children', holds: { op: 'eq', args: [field('parent', 'weight'), integer('2')] } }] },
			] } },
		} })
		for (const identity of [{}, { max: '0' }, { min: '-9' }, { min: '3', max: '6' }, { min: '-9', max: '-6' }]) {
			const handle = define(definition(identity))
			for (const predicate of ['unique', 'same', 'parent', 'inherits']) {
				expect(proveExpression(handle, { kind: 'always', predicate }), `${predicate} ${JSON.stringify(identity)}`)
					.toMatchObject({ status: 'proved' })
			}
			const apart = proveExpression(handle, { kind: 'always', predicate: 'apart' }) as { status: string, inputs: Record<string, unknown> }
			expect(apart.status)
				.toBe('counterexample')
			expect(evaluateExpression(handle, apart.inputs))
				.toMatchObject({ success: true, predicates: { apart: { value: false } } })
		}
	})

	it('keeps the items of a list in order only when they exist, within a range of one or a few values', () => {
		const definition = (identity: Record<string, string>) => define({ nouns: {
			parents: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'integer', ...identity } } } },
		}, predicates: {
			none: { predicate: { op: 'eq', args: [{ op: 'count', list: 'parents' }, integer('0')] } },
			full: { predicate: { op: 'eq', args: [{ op: 'count', list: 'parents' }, integer('2')] } },
			atMostOne: { predicate: { op: 'lte', args: [{ op: 'count', list: 'parents' }, integer('1')] } },
		} })
		// 範圍只有一個值：最多一筆，但一筆是可能的（第二筆不存在時不受排序限制）。
		const one = definition({ min: '1', max: '1' })
		expect(proveExpression(one, { kind: 'always', predicate: 'atMostOne' }))
			.toMatchObject({ status: 'proved' })
		expect(proveExpression(one, { kind: 'always', predicate: 'none' }))
			.toMatchObject({ status: 'counterexample' })
		// 負的範圍：空的 list、一筆、兩筆都可能。
		const negative = definition({ min: '-9', max: '-8' })
		for (const predicate of ['none', 'full', 'atMostOne']) {
			expect(proveExpression(negative, { kind: 'always', predicate }), predicate)
				.toMatchObject({ status: 'counterexample' })
		}
	})

	it('checks every ref of the list, not only the first item', () => {
		const handle = define({ nouns: {
			parents: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'integer', min: '1', max: '9' } } } },
			children: { type: { type: 'list', maxItems: 3, fields: { parent: { type: 'ref', list: 'parents' } } } },
		}, predicates: {
			// parent 都是 4 時，每個 child 都指到 4（沒有沿 ref 讀，只靠參照完整性）。
			only: { predicate: { op: 'any', args: [
				{ op: 'not', args: [{ op: 'forall', list: 'parents', holds: { op: 'eq', args: [field('id'), integer('4')] } }] },
				{ op: 'forall', list: 'children', holds: { op: 'eq', args: [field('parent'), integer('4')] } },
			] } },
		} })
		expect(proveExpression(handle, { kind: 'always', predicate: 'only' }))
			.toMatchObject({ status: 'proved' })
	})

	it('follows into an unbounded numeric field and into a set field', () => {
		const handle = define({ nouns: {
			groups: { type: { type: 'list', identity: 'name', maxItems: 2, fields: { name: { type: 'enum', values: ['A', 'B', 'C'] }, score: { type: 'integer' }, tags: { type: 'set', values: ['X', 'Y'] } } } },
			members: { type: { type: 'list', maxItems: 2, fields: { group: { type: 'ref', list: 'groups' } } } },
		}, predicates: {
			positive: { predicate: { op: 'forall', list: 'members', holds: { op: 'gt', args: [field('group', 'score'), integer('0')] } } },
			tagged: { predicate: { op: 'any', args: [
				{ op: 'not', args: [{ op: 'forall', list: 'groups', holds: { op: 'contains', args: [field('tags'), enumValue('X')] } }] },
				{ op: 'forall', list: 'members', holds: { op: 'contains', args: [field('group', 'tags'), enumValue('X')] } },
			] } },
			// 集合的每一個值都要跟著對到的那一筆（不只第一個值）。
			taggedY: { predicate: { op: 'any', args: [
				{ op: 'not', args: [{ op: 'forall', list: 'groups', holds: { op: 'not', args: [{ op: 'contains', args: [field('tags'), enumValue('Y')] }] } }] },
				{ op: 'forall', list: 'members', holds: { op: 'not', args: [{ op: 'contains', args: [field('group', 'tags'), enumValue('Y')] }] } },
			] } },
		} })
		const found = proveExpression(handle, { kind: 'always', predicate: 'positive' }) as unknown as { status: string, inputs: { groups: { name: string, score: string }[], members: { group: string }[] } }
		expect(found.status)
			.toBe('counterexample')
		const target = found.inputs.groups.find(group => group.name === found.inputs.members[0]!.group)!
		expect(Number(target.score))
			.toBeLessThanOrEqual(0)
		expect(proveExpression(handle, { kind: 'always', predicate: 'tagged' }))
			.toMatchObject({ status: 'proved' })
		expect(proveExpression(handle, { kind: 'always', predicate: 'taggedY' }))
			.toMatchObject({ status: 'proved' })
	})

	it('repairs samples whose identities run out', () => {
		const handle = define({ nouns: {
			slots: { type: { type: 'list', identity: 'day', maxItems: 5, fields: { day: { type: 'enum', values: ['MON', 'TUE'] }, hours: { type: 'integer', min: '0', max: '8' } } } },
		}, predicates: { p: { predicate: { op: 'lte', args: [{ op: 'count', list: 'slots' }, integer('2')] } } } })
		const sampled = sampleExpression(handle, { kind: 'always', predicate: 'p' }, { samples: 40 })
		expect(sampled)
			.toMatchObject({ status: 'passed', counts: { checked: 40, limited: 0 } })
	})

	it('rewrites count, unionOver and intersectOver for the second run of a property', () => {
		const handle = define({ nouns: nouns(2), formulas: {
			readers: { type: { type: 'integer' }, expression: { op: 'count', list: 'views', where: { op: 'contains', args: [field('perms'), enumValue('READ')] } } },
			everyone: { type: { type: 'integer' }, expression: { op: 'count', list: 'views' } },
			union: { type: { type: 'set', values: PERMISSIONS }, expression: { op: 'unionOver', list: 'views', of: field('perms') } },
			common: { type: { type: 'set', values: PERMISSIONS }, expression: { op: 'intersectOver', list: 'views', of: field('perms') } },
		}, properties: {
			grant: { followUp: { views: { op: 'map', set: { perms: { literal: { type: 'set', values: ['READ'] } } } } }, holds: { op: 'all', args: [
				{ op: 'eq', args: [{ formula: 'readers', run: 'followUp' }, { formula: 'everyone' }] },
				{ op: 'subset', args: [{ formula: 'union', run: 'followUp' }, { literal: { type: 'set', values: ['READ'] } }] },
				{ op: 'contains', args: [{ formula: 'common', run: 'followUp' }, enumValue('READ')] },
			] } },
		} })
		expect(proveExpression(handle, { kind: 'property', property: 'grant' }))
			.toMatchObject({ status: 'proved' })
	})

	it('encodes forall and exists with the same meaning as a count compared with 0 (D467)', () => {
		const over = { op: 'gt', args: [field('id'), integer('20')] } as ExpressionPredicate
		const none: ExpressionPredicate = { op: 'eq', args: [{ op: 'count', list: 'views', where: { op: 'not', args: [over] } }, integer('0')] }
		const some: ExpressionPredicate = { op: 'gt', args: [{ op: 'count', list: 'views', where: over }, integer('0')] }
		const same = (a: ExpressionPredicate, b: ExpressionPredicate): ExpressionPredicate => ({ op: 'any', args: [{ op: 'all', args: [a, b] }, { op: 'all', args: [{ op: 'not', args: [a] }, { op: 'not', args: [b] }] }] })
		const handle = define({ nouns: nouns(2), predicates: {
			all: { predicate: same({ op: 'forall', list: 'views', holds: over }, none) },
			any: { predicate: same({ op: 'exists', list: 'views', holds: over }, some) },
		} })
		for (const predicate of ['all', 'any']) {
			expect(proveExpression(handle, { kind: 'always', predicate }))
				.toMatchObject({ status: 'proved', method: 'linear' })
		}
	})

	it('reads list types and follow paths', () => {
		const definition = { nouns: nouns() } as ExpressionDefinition
		expect(listType(definition, 'missing'))
			.toBeUndefined()
		expect(listType(definition, 'limit'))
			.toBeUndefined()
		expect(followSteps(definition, 'widgets', 'view', ['app', 'key']))
			.toEqual({ steps: [{ list: 'widgets', field: 'view' }, { list: 'views', field: 'app' }, { list: 'apps', field: 'key' }], type: { type: 'text' } })
		expect(followSteps(definition, 'widgets', 'view'))
			.toEqual({ steps: [{ list: 'widgets', field: 'view' }], type: { type: 'integer', min: '1', max: '50' } })
	})
})

describe('analyses', () => {
	it('bounds counts by maxItems and the aggregates by the field', () => {
		const handle = define({ nouns: nouns(3), formulas: {
			n: { type: { type: 'integer' }, expression: { op: 'count', list: 'views' } },
			open: { type: { type: 'integer' }, expression: { op: 'count', list: 'widgets', where: { op: 'gt', args: [field('view', 'app', 'budget'), integer('5')] } } },
			union: { type: { type: 'set', values: PERMISSIONS }, expression: { op: 'unionOver', list: 'views', of: field('perms') } },
		}, predicates: {
			all: { predicate: { op: 'forall', list: 'views', holds: { op: 'gte', args: [field('id'), integer('1')] } } },
			some: { predicate: { op: 'exists', list: 'views', holds: { op: 'gt', args: [field('id'), integer('50')] } } },
		} })
		const ranges = analyzeExpressionRanges(handle)
		expect(ranges)
			.toMatchObject({ success: true, formulas: {
				n: { min: '0', max: '3' },
				open: { min: '0', max: '3' },
				union: { values: PERMISSIONS },
			}, predicates: { all: { mayBeTrue: true, mayBeFalse: false }, some: { mayBeTrue: false, mayBeFalse: true } } })
		expect(ranges)
			.toMatchObject({ formulas: { union: { type: 'set' } } })
		// `where` 會不會失敗：會失敗時「求值不會失敗」要靠證明層，不會失敗時區間分析就證得出來。
		const failing = define({ nouns: nouns(3), formulas: {
			n: { type: { type: 'integer' }, expression: { op: 'count', list: 'views' } },
			risky: { type: { type: 'integer' }, expression: { op: 'count', list: 'widgets', where: { op: 'gt', args: [{ op: 'div', args: [integer('10'), field('size')], scale: 0, rounding: 'down' }, integer('1')] } } },
		}, predicates: {
			every: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'gt', args: [{ op: 'div', args: [integer('10'), field('size')], scale: 0, rounding: 'down' }, integer('1')] } } },
		} })
		expect(proveExpression(failing, { kind: 'defined', formula: 'n' }))
			.toEqual({ status: 'proved', method: 'interval' })
		// 除以隨輸入改變的值在線性片段之外：沒有證明（區間分析不能把它當成不會失敗）。
		expect(proveExpression(failing, { kind: 'defined', formula: 'risky' }).status).not.toBe('proved')
		expect(proveExpression(failing, { kind: 'defined', predicate: 'every' }).status).not.toBe('proved')
		const none = define({ nouns: nouns(0), predicates: {
			every: { predicate: { op: 'forall', list: 'widgets', holds: { op: 'gt', args: [{ op: 'div', args: [integer('10'), field('size')], scale: 0, rounding: 'down' }, integer('1')] } } },
			some: { predicate: { op: 'exists', list: 'widgets', holds: { op: 'gt', args: [{ op: 'div', args: [integer('10'), field('size')], scale: 0, rounding: 'down' }, integer('1')] } } },
		} })
		expect(proveExpression(none, { kind: 'defined', predicate: 'every' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(none, { kind: 'defined', predicate: 'some' }))
			.toEqual({ status: 'proved', method: 'interval' })
		const unbounded = define({ nouns: nouns(), formulas: { n: { type: { type: 'integer' }, expression: { op: 'count', list: 'views' } } } })
		expect(analyzeExpressionRanges(unbounded))
			.toMatchObject({ formulas: { n: { min: '0' } } })
		const empty = define({ nouns: nouns(0), predicates: { p: { predicate: { op: 'exists', list: 'views', holds: { op: 'gt', args: [{ op: 'div', args: [integer('1'), field('id')], scale: 0, rounding: 'down' }, integer('0')] } } } } })
		expect(analyzeExpressionRanges(empty))
			.toMatchObject({ predicates: { p: { mayBeTrue: false, mayBeFalse: true } } })
	})

	it('finds the monotonic inputs of counts and leaves follow unknown', () => {
		const handle = define({ nouns: nouns(3), formulas: {
			n: { type: { type: 'integer' }, expression: { op: 'count', list: 'views', where: { op: 'gt', args: [field('id'), integer('3')] } } },
			read: { type: { type: 'integer' }, expression: { op: 'sum', list: 'widgets', of: field('view', 'app', 'budget') } },
			own: { type: { type: 'integer' }, expression: { op: 'sum', list: 'widgets', of: field('size') } },
			gated: { type: { type: 'integer' }, expression: { op: 'if', condition: { op: 'forall', list: 'widgets', holds: { op: 'gt', args: [field('size'), integer('1')] } }, then: { noun: 'limit' }, else: integer('0') } },
			perms: { type: { type: 'integer' }, expression: { op: 'count', arg: { op: 'unionOver', list: 'views', of: field('perms') } } },
		} })
		const result = analyzeExpressionMonotonicity(handle)
		expect(result)
			.toEqual({ success: true, monotonic: [
				{ formula: 'n', noun: 'views', direction: 'nondecreasing' },
				// 多一個 widget 不會讓加總變小（budget 不是負的）；沿 ref 讀到的值本身推不出方向。
				{ formula: 'read', noun: 'widgets', direction: 'nondecreasing' },
				{ formula: 'own', noun: 'widgets', direction: 'nondecreasing' },
				{ formula: 'own', noun: 'widgets', field: 'size', direction: 'nondecreasing' },
				// 條件裡的量詞用到的輸入方向不知道，limit 本身不受影響。
				{ formula: 'gated', noun: 'limit', direction: 'nondecreasing' },
			] })
	})

	it('leaves the direction unknown when an input also feeds a count of a set, a set operation or a quantifier', () => {
		const set = (...values: string[]): ExpressionNode => ({ literal: { type: 'set', values } })
		const handle = define({ nouns: nouns(3), formulas: {
			total: { type: { type: 'integer' }, expression: { op: 'count', list: 'views' } },
			// 多一筆 view 時筆數加一，權限的聯集可能多不只一個：方向不知道。
			spread: { type: { type: 'integer' }, expression: { op: 'sub', args: [{ op: 'count', list: 'views' }, { op: 'count', arg: { op: 'unionOver', list: 'views', of: field('perms') } }] } },
			common: { type: { type: 'integer' }, expression: { op: 'sub', args: [{ op: 'count', list: 'views' }, { op: 'count', arg: { op: 'intersectOver', list: 'views', of: field('perms') } }] } },
			// limit 也在集合運算裡（`if` 的條件）。
			left: { type: { type: 'integer' }, expression: { op: 'sub', args: [{ noun: 'limit' }, { op: 'count', arg: { op: 'difference', args: [set('READ', 'WRITE'), { op: 'if', condition: { op: 'gt', args: [{ noun: 'limit' }, integer('3')] }, then: set('READ'), else: set() }] } }] } },
			// widgets 的筆數和 size 也在量詞裡。
			gatedCount: { type: { type: 'integer' }, expression: { op: 'add', args: [{ op: 'count', list: 'widgets' }, { op: 'if', condition: { op: 'forall', list: 'widgets', holds: { op: 'gt', args: [field('size'), integer('1')] } }, then: integer('0'), else: integer('9') }] } },
			gatedSize: { type: { type: 'integer' }, expression: { op: 'add', args: [{ op: 'sum', list: 'widgets', of: field('size') }, { op: 'if', condition: { op: 'exists', list: 'widgets', holds: { op: 'gt', args: [field('size'), integer('1')] } }, then: integer('0'), else: integer('9') }] } },
		} })
		expect(analyzeExpressionMonotonicity(handle))
			.toEqual({ success: true, monotonic: [{ formula: 'total', noun: 'views', direction: 'nondecreasing' }] })
	})

	it('walks the new operations for mutants and branches', () => {
		const handle = define({ nouns: nouns(2), formulas: {
			n: { type: { type: 'integer' }, expression: { op: 'count', list: 'views', where: { op: 'gt', args: [field('id'), integer('3')] } } },
			pick: { type: { type: 'integer' }, expression: { op: 'count', arg: { op: 'unionOver', list: 'views', of: { op: 'if', condition: { op: 'gt', args: [field('id'), integer('4')] }, then: field('perms'), else: { literal: { type: 'set', values: [] } } } } } },
			all: { type: { type: 'integer' }, expression: { op: 'add', args: [{ op: 'count', list: 'views' }, integer('1')] } },
			shared: { type: { type: 'integer' }, expression: { op: 'count', arg: { op: 'intersectOver', list: 'views', of: { op: 'if', condition: { op: 'lt', args: [field('id'), integer('7')] }, then: field('perms'), else: { literal: { type: 'set', values: [] } } } } } },
		}, predicates: {
			p: { predicate: { op: 'forall', list: 'views', holds: { op: 'lt', args: [field('id'), integer('9')] } } },
			q: { predicate: { op: 'exists', list: 'views', holds: { op: 'gte', args: [field('id'), integer('5')] } } },
		} })
		const mutants = generateExpressionMutants(handle)
		expect(mutants.success && mutants.mutants.map(item => JSON.stringify(item.path)))
			.toEqual([
				'["formulas","n","expression","where","args",1]',
				'["formulas","n","expression","where","args",1]',
				'["formulas","pick","expression","arg","of","condition","args",1]',
				'["formulas","pick","expression","arg","of","condition","args",1]',
				'["formulas","all","expression","args",1]',
				'["formulas","all","expression","args",1]',
				'["formulas","shared","expression","arg","of","condition","args",1]',
				'["formulas","shared","expression","arg","of","condition","args",1]',
				'["predicates","p","predicate"]',
				'["predicates","p","predicate","holds","args",1]',
				'["predicates","p","predicate","holds","args",1]',
				'["predicates","q","predicate"]',
				'["predicates","q","predicate","holds","args",1]',
				'["predicates","q","predicate","holds","args",1]',
			])
		const branches = analyzeExpressionBranches(handle, { samples: 40 })
		expect(branches)
			.toMatchObject({ success: true, branches: [
				{ path: ['formulas', 'pick', 'expression', 'arg', 'of'], branch: 'then', status: 'reached' },
				{ path: ['formulas', 'pick', 'expression', 'arg', 'of'], branch: 'else', status: 'reached' },
				{ path: ['formulas', 'shared', 'expression', 'arg', 'of'], branch: 'then', status: 'reached' },
				{ path: ['formulas', 'shared', 'expression', 'arg', 'of'], branch: 'else', status: 'reached' },
			] })
	})
})

describe('the generated JSON Schema', () => {
	it('annotates the identity and maps a ref to the identity of its list (D358)', () => {
		const views = nouns().views!.type
		expect(expressionValueSchema(views, { refs: { apps: { type: 'text' } } }))
			.toEqual({ valid: true, schema: {
				'type': 'array',
				'items': { type: 'object', properties: {
					id: { type: 'string', pattern: expect.any(String) },
					app: { 'type': 'string', 'pattern': expect.any(String), 'x-bedrock-ref': 'apps', 'description': 'The identity of an item of apps; standard validators do not check that the item exists' },
					perms: { type: 'array', items: { type: 'string', enum: PERMISSIONS }, uniqueItems: true },
				}, required: ['id', 'app', 'perms'], additionalProperties: false },
				'x-bedrock-identity': 'id',
				'description': 'Items have distinct values of id; standard validators do not check this',
			} })
		for (const refs of [undefined, {}, { apps: { type: 'boolean' } }, { apps: { type: 'nope' } }]) {
			expect(expressionValueSchema(views, refs ? { refs } : {}))
				.toEqual({ valid: false, diagnostics: [{ code: 'UNKNOWN_NOUN', severity: 'error', path: ['fields', 'app', 'list'], message: 'Expected refs.apps: the type of the identity of apps (text, integer or enum)' }] })
		}
		expect(expressionValueSchema(nouns().widgets!.type, { refs: { views: { type: 'integer', min: '1' } } }))
			.toMatchObject({ valid: true, schema: { items: { properties: { view: { 'x-bedrock-ref': 'views' } } } } })
	})
})

// 空的 list 的 `intersectOver` 是型別上可以放的全部值（D466），不管每一筆的值域化簡成多小。
describe('the intersection over an empty list in proofs (D466)', () => {
	const LETTERS = ['A', 'B']
	const letters = (...values: string[]): ExpressionNode => ({ literal: { type: 'set', values } })
	const base = { n: { type: { type: 'integer', min: '0', max: '3' } }, rows: { type: { type: 'list', maxItems: 2, fields: { s: { type: 'set', values: LETTERS } } } } } as const
	const atLeast = (value: string): ExpressionPredicate => ({ op: 'gte', args: [{ noun: 'n' }, integer(value)] })
	/** 條件一定成立，所以每一筆的值域只剩 A。 */
	const always = (other: ExpressionNode): ExpressionNode => ({ op: 'if', condition: atLeast('0'), then: letters('A'), else: other })

	it.each<[string, ExpressionNode]>([
		['literals', always(letters('A', 'B'))],
		['a field', always(field('s'))],
		['an operation of sets', { op: 'union', args: [letters('A'), { op: 'difference', args: [letters('A', 'B'), field('s')] }] }],
		['a formula', always({ formula: 'both' })],
	])('counts every value of the type when the list is empty: %s', (_, of) => {
		const count: ExpressionNode = { op: 'count', arg: { op: 'intersectOver', list: 'rows', of } }
		const handle = define({
			nouns: base,
			formulas: { both: { type: { type: 'set', values: LETTERS }, expression: letters('A') }, c: { type: { type: 'integer', max: '1' }, expression: count } },
			predicates: { few: { predicate: { op: 'lte', args: [count, integer('1')] } } },
		})
		const empty = evaluateExpression(handle, { n: '0', rows: [] })
		expect(empty)
			.toMatchObject({ formulas: { c: { status: 'failed' } }, predicates: { few: { value: false } } })
		for (const claim of [{ kind: 'always', predicate: 'few' }, { kind: 'range', formula: 'c' }, { kind: 'defined', formula: 'c' }] as const) {
			expect(proveExpression(handle, claim), JSON.stringify(claim))
				.toMatchObject({ status: 'counterexample', inputs: { rows: [] } })
		}
		expect(analyzeExpressionRanges(handle))
			.toMatchObject({ predicates: { few: { mayBeFalse: true } } })
	})

	it('still proves what holds for every list, the empty one included', () => {
		const handle = define({ nouns: base, predicates: {
			two: { predicate: { op: 'lte', args: [{ op: 'count', arg: { op: 'intersectOver', list: 'rows', of: always(field('s')) } }, integer('2')] } },
			has: { predicate: { op: 'contains', args: [{ op: 'intersectOver', list: 'rows', of: always(field('s')) }, enumValue('A')] } },
			joined: { predicate: { op: 'lte', args: [{ op: 'count', arg: { op: 'unionOver', list: 'rows', of: always(field('s')) } }, integer('1')] } },
			onlyB: { predicate: { op: 'lte', args: [{ op: 'count', arg: { op: 'intersectOver', list: 'rows', of: letters('B') } }, integer('1')] } },
		} })
		for (const predicate of ['two', 'has', 'joined', 'onlyB']) {
			expect(proveExpression(handle, predicate), predicate)
				.toMatchObject({ status: 'proved' })
		}
	})
})
