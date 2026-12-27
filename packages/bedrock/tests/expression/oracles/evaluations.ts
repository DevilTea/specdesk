// 編譯過的求值器（compiled.ts）的對照用的產生器：由種子決定的定義和輸入，涵蓋每一種運算式和型別。只產生，不判斷對不對；型別檢查不收的公式、Predicate 和性質由 `defineExpression` 篩掉。
import type { ExpressionDefinition } from '../../../src/expression/types'
import type { Random } from './optional-values'
import { defineExpression } from '../../../src/expression/definition'
import { randomOf } from './optional-values'

type Written = any
const LEVELS = ['A', 'B', 'C']
const TEXTS = ['', 'a', 'b', 'Ab', 'A1', 'A12', 'é', '𝒳y']
const INSTANTS = ['2026-01-01T00:00:00Z', '2026-01-01T08:00:00Z', '2026-01-02T12:30:00Z', '2025-12-31T23:59:59Z']
const DURATIONS = ['PT0S', 'PT30M', 'P1D', 'PT1.5S', '-PT1H']
const LEVEL = { type: 'enum', values: LEVELS }
const MONEY = { type: 'money', currency: 'TWD', scale: 2 }

const ADDRESS = { type: 'record', fields: {
	city: { type: 'text' },
	floor: { type: 'integer', min: '0', max: '9' },
	zip: { type: 'text', optional: true },
	level: LEVEL,
	reason: { type: 'text', onlyIf: { level: ['A'] } },
} }

/** 每一份定義都用這一組名詞：每一種型別都有，值域小的容易剛好相等，也有不設上下限的大數。 */
const NOUNS: ExpressionDefinition['nouns'] = {
	i: { type: { type: 'integer', min: '-3', max: '5' } },
	j: { type: { type: 'integer', optional: true } },
	big: { type: { type: 'integer' } },
	d: { type: { type: 'decimal', scale: 2, min: '-10', max: '10' } },
	r: { type: { type: 'decimal', scale: 4 } },
	kg: { type: { type: 'decimal', scale: 1, unit: { kg: 1 } } },
	m: { type: { ...MONEY, min: '0' } },
	n: { type: { ...MONEY, optional: true } },
	flag: { type: { type: 'boolean' } },
	level: { type: LEVEL },
	maybe: { type: { ...LEVEL, optional: true } },
	t: { type: { type: 'text' } },
	code: { type: { type: 'text', pattern: 'A[0-9]{1,3}', maxLength: 4 } },
	note: { type: { type: 'text', optional: true } },
	span: { type: { type: 'duration', scale: 1 } },
	at: { type: { type: 'instant' } },
	levels: { type: { type: 'set', values: LEVELS } },
	some: { type: { type: 'set', values: LEVELS, optional: true } },
	tags: { type: { type: 'set', of: { type: 'text' }, maxItems: 3 } },
	picks: { type: { type: 'set', of: { type: 'ref', list: 'people' }, maxItems: 3, optional: true } },
	home: { type: ADDRESS },
	work: { type: { ...ADDRESS, optional: true } },
	people: { type: { type: 'list', identity: 'id', maxItems: 4, fields: {
		id: { type: 'text' },
		age: { type: 'integer', min: '0', max: '6' },
		boss: { type: 'ref', list: 'people', optional: true },
		team: { type: 'ref', list: 'teams' },
		level: LEVEL,
		pay: MONEY,
		since: { type: 'instant' },
		note: { type: 'text', optional: true },
		levels: { type: 'set', values: LEVELS },
		tags: { type: 'set', of: { type: 'text' }, maxItems: 2 },
		home: { ...ADDRESS, optional: true },
		lines: { type: 'list', identity: 'sku', maxItems: 3, fields: { sku: { type: 'text' }, count: { type: 'integer', min: '0', max: '4' } } },
	} } },
	teams: { type: { type: 'list', identity: 'code', maxItems: 12, fields: { code: { type: 'integer' }, size: { type: 'integer', min: '0', max: '3' }, open: { type: 'boolean' } } } },
	steps: { type: { type: 'list', ordered: true, maxItems: 4, fields: { n: { type: 'integer', min: '0', max: '3' }, w: { type: 'decimal', scale: 2 }, done: { type: 'boolean', optional: true } } } },
} as Written

type Sort = 'integer' | 'decimal' | 'money' | 'duration' | 'instant' | 'text' | 'enum' | 'boolean' | 'set'
const SORTS: readonly Sort[] = ['integer', 'decimal', 'money', 'duration', 'instant', 'text', 'enum', 'boolean', 'set']
const NUMERIC: readonly Sort[] = ['integer', 'decimal', 'money', 'duration', 'instant']
const ROUNDINGS = ['down', 'up', 'floor', 'ceiling', 'half-up', 'half-even']

/** 走到的一筆：代號和它在的清單。 */
interface Entry { readonly as: string, readonly list: string }
interface Scope { readonly entries: readonly Entry[], readonly run?: true, readonly formulas: readonly (readonly [string, Sort])[], readonly predicates: readonly string[] }

const op = (name: string, ...args: Written[]): Written => ({ op: name, args })
const literal = (type: string, value: Written, rest: Written = {}): Written => ({ literal: { type, value, ...rest } })

/** 讀得到的值，照種類分；沿 ref、進 record 都有。 */
const READS: Readonly<Record<Sort, readonly Written[]>> = {
	integer: [{ noun: 'i' }, { noun: 'j' }, { noun: 'big' }, { noun: 'home', follow: ['floor'] }, { noun: 'work', follow: ['floor'] }],
	decimal: [{ noun: 'd' }, { noun: 'r' }],
	money: [{ noun: 'm' }, { noun: 'n' }],
	duration: [{ noun: 'span' }],
	instant: [{ noun: 'at' }],
	text: [{ noun: 't' }, { noun: 'code' }, { noun: 'note' }, { noun: 'home', follow: ['zip'] }, { noun: 'work', follow: ['city'] }, { noun: 'home', follow: ['reason'] }],
	enum: [{ noun: 'level' }, { noun: 'maybe' }, { noun: 'home', follow: ['level'] }],
	boolean: [{ noun: 'flag' }],
	set: [{ noun: 'levels' }, { noun: 'some' }],
}
const FIELDS: Readonly<Record<string, Partial<Record<Sort, readonly Written[]>>>> = {
	people: {
		integer: [{ field: 'age' }, { field: 'team' }, { field: 'team', follow: ['size'] }, { field: 'boss', follow: ['age'] }, { field: 'home', follow: ['floor'] }],
		money: [{ field: 'pay' }, { field: 'boss', follow: ['pay'] }],
		instant: [{ field: 'since' }],
		text: [{ field: 'id' }, { field: 'boss' }, { field: 'note' }, { field: 'home', follow: ['reason'] }],
		enum: [{ field: 'level' }, { field: 'boss', follow: ['level'] }],
		boolean: [{ field: 'team', follow: ['open'] }, { field: 'boss', follow: ['team', 'open'] }],
		set: [{ field: 'levels' }],
	},
	teams: { integer: [{ field: 'code' }, { field: 'size' }], boolean: [{ field: 'open' }] },
	steps: { integer: [{ field: 'n' }], decimal: [{ field: 'w' }], boolean: [{ field: 'done' }] },
	lines: { integer: [{ field: 'count' }], text: [{ field: 'sku' }] },
}

export class Builder {
	private aliases = 0
	constructor(private readonly random: Random) {}

	private literal(sort: Sort): Written {
		const { random } = this
		switch (sort) {
			case 'integer':
				return literal('integer', String(random.int(6) - 1))
			case 'decimal':
				return literal('decimal', random.pick(['0', '1.5', '-0.25', '0.125', '3']))
			case 'money':
				return literal('money', random.pick(['0', '10', '0.5', '99.99']), { currency: 'TWD' })
			case 'duration':
				return literal('duration', random.pick(DURATIONS))
			case 'instant':
				return literal('instant', random.pick(INSTANTS))
			case 'text':
				return literal('text', random.pick(TEXTS))
			case 'enum':
				return literal('enum', random.pick(LEVELS))
			case 'boolean':
				return literal('boolean', random.chance(50))
			case 'set':
				return { literal: { type: 'set', values: LEVELS.filter(() => random.chance(50)) } }
		}
	}

	private read(sort: Sort, scope: Scope): Written {
		const { random } = this
		const run = scope.run && random.chance(75) ? { run: 'followUp' } : {}
		const formulas = scope.formulas.filter(([, own]) => own === sort)
		if (formulas.length > 0 && random.chance(scope.run ? 50 : 25))
			return { formula: random.pick(formulas)[0], ...run }
		if (scope.entries.length > 0 && random.chance(65)) {
			const { as, list } = random.pick(scope.entries)
			if (list === 'steps' && sort === 'integer' && random.chance(40))
				return { position: as }
			const fields = FIELDS[list]![sort]
			if (fields)
				return { ...random.pick(fields), of: as }
		}
		return { ...random.pick(READS[sort]), ...run }
	}

	/** 逐筆的運算讀哪一份清單，和裡面看得到的。 */
	private each(scope: Scope): { readonly source: Written, readonly inside: Scope, readonly list: string } {
		const { random } = this
		const as = `x${this.aliases++}`
		const person = scope.entries.filter(entry => entry.list === 'people')
		const inner = person.length > 0 && random.chance(40)
		const list = inner ? 'lines' : random.pick(['people', 'people', 'teams', 'steps'])
		const source = { list: inner ? { field: 'lines', of: random.pick(person).as } : list, as }
		return { source, inside: { ...scope, entries: [...scope.entries, { as, list }] }, list }
	}

	node(sort: Sort, depth: number, scope: Scope): Written {
		const { random } = this
		if (depth <= 0 || random.chance(15))
			return random.chance(25) ? this.literal(sort) : this.read(sort, scope)
		const next = (own: Sort = sort): Written => this.node(own, depth - 1, scope)
		if (random.chance(25)) {
			switch (random.int(3)) {
				case 0:
					return { op: 'if', condition: this.predicate(depth - 1, scope), then: next(), else: random.chance(10) ? { absent: true } : next() }
				case 1:
					return op('coalesce', this.read(sort, scope), next())
				default: {
					const { source, inside } = this.each(scope)
					return { op: 'collect', ...source, first: true, ...(random.chance(60) ? { where: this.predicate(depth - 1, inside) } : {}), orderBy: this.order(inside, depth), of: this.node(sort, depth - 1, inside) }
				}
			}
		}
		if (NUMERIC.includes(sort) && random.chance(12))
			return op(random.pick(['min', 'max']), next(), next())
		if (['integer', 'decimal', 'money', 'duration'].includes(sort) && random.chance(18)) {
			const { source, inside } = this.each(scope)
			return { op: 'sum', ...source, of: this.node(sort, depth - 1, inside), ...(random.chance(40) ? { where: this.predicate(depth - 1, inside) } : {}) }
		}
		const rounded = (scale: number): Written => ({ scale, rounding: random.pick(ROUNDINGS) })
		switch (sort) {
			case 'integer':
				switch (random.int(6)) {
					case 0: {
						const { source, inside } = this.each(scope)
						return { op: 'count', ...source, ...(random.chance(60) ? { where: this.predicate(depth - 1, inside) } : {}) }
					}
					case 1:
						return { op: 'count', arg: random.chance(60) ? next('set') : { noun: 'tags' } }
					case 2:
						return op('mul', next(), next())
					case 3:
						return { op: 'div', args: [next(), next()], ...rounded(0) }
					default:
						return op(random.pick(['add', 'sub']), next(), next())
				}
			case 'decimal':
				switch (random.int(5)) {
					case 0:
						return { op: 'round', arg: next(), ...rounded(random.int(4)) }
					case 1:
						return { op: 'mul', args: [next(), next()], ...rounded(random.int(3)) }
					case 2:
						return { op: 'div', args: [next(), next(random.pick(['decimal', 'integer']))], ...rounded(random.int(5)) }
					case 3:
						return op('add', next(), next('integer'))
					default:
						return op(random.pick(['add', 'sub', 'mul']), next(), next())
				}
			case 'money':
				return random.chance(50) ? { op: random.pick(['mul', 'div']), args: [next(), next(random.pick(['decimal', 'integer']))], ...rounded(2) } : op(random.pick(['add', 'sub']), next(), next())
			case 'duration':
				return random.chance(40) ? op('sub', next('instant'), next('instant')) : op(random.pick(['add', 'sub']), next(), next())
			case 'instant':
				return op(random.pick(['add', 'sub']), next(), next('duration'))
			case 'text':
				return { op: 'foldCase', arg: next(), letters: random.pick(['ascii', 'unicode']) }
			case 'set': {
				if (random.chance(60))
					return op(random.pick(['union', 'intersect', 'difference']), next(), next())
				const { source, inside } = this.each(scope)
				return { op: random.pick(['unionOver', 'intersectOver']), ...source, of: this.node('set', depth - 1, inside) }
			}
			default:
				return this.read(sort, scope)
		}
	}

	private order(scope: Scope, depth: number): Written {
		const { random } = this
		return Array.from({ length: 1 + random.int(2) }, () => ({ by: this.node(random.pick([...NUMERIC, 'text']), depth > 2 ? 1 : 0, scope), ...(random.chance(50) ? { direction: random.pick(['asc', 'desc']) } : {}) }))
	}

	predicate(depth: number, scope: Scope): Written {
		const { random } = this
		if (depth > 0 && random.chance(40)) {
			switch (random.int(5)) {
				case 0:
					return op('not', this.predicate(depth - 1, scope))
				case 1: {
					const { source, inside } = this.each(scope)
					return { op: random.pick(['forall', 'exists']), ...source, holds: this.predicate(depth - 1, inside) }
				}
				default:
					return op(random.pick(['all', 'any']), ...Array.from({ length: 2 + random.int(2) }, () => this.predicate(depth - 1, scope)))
			}
		}
		if (scope.predicates.length > 0 && random.chance(scope.run ? 30 : 10))
			return { predicate: random.pick(scope.predicates), ...(scope.run && random.chance(75) ? { run: 'followUp' } : {}) }
		// 整份清單、整筆 record 和集合，操作前後比。
		if (scope.run && random.chance(20)) {
			const name = random.pick(['steps', 'teams', 'people', 'home', 'work', 'tags', 'picks', 'levels'])
			return op(random.pick(name === 'levels' ? ['subset'] : ['eq', 'neq']), { noun: name, run: 'followUp' }, { noun: name })
		}
		const inner = depth - 1
		const sort = random.pick(SORTS)
		switch (random.int(8)) {
			case 0:
				return op('isPresent', random.chance(50) ? this.read(sort, scope) : { noun: random.pick(['work', 'picks', 'note', 'n']) })
			case 1:
				return op('in', this.node('enum', inner, scope), [this.literal('enum'), random.chance(50) ? this.literal('enum') : this.read('enum', scope)])
			case 2:
				return op('in', this.node('integer', inner, scope), [this.literal('integer'), this.node('integer', inner, scope)])
			case 3:
				return { op: 'matches', args: [this.node('text', inner, scope)], pattern: random.pick(['A[0-9]+', '[^a]*', '(a|A).*']) }
			case 4:
				return random.pick([
					() => op('contains', this.node('set', inner, scope), this.node('enum', inner, scope)),
					() => op('subset', this.node('set', inner, scope), this.node('set', inner, scope)),
					() => op('isEmpty', this.node('set', inner, scope)),
					() => op('contains', { noun: 'tags' }, this.node('text', inner, scope)),
					() => op('subset', { noun: 'tags' }, op('union', { literal: { type: 'set', of: 'text', values: ['a', 'b'] } }, { noun: 'tags' })),
				])()
			case 5:
				return random.pick([
					() => op(random.pick(['eq', 'neq']), { noun: 'home' }, op('coalesce', { noun: 'work' }, { noun: 'home' })),
					() => op('eq', { noun: 'home' }, { noun: 'work' }),
					() => op('gt', { noun: 'kg' }, { literal: { type: 'decimal', value: '1.5', unit: { kg: 1 } } }),
					() => op('eq', this.read('text', scope), op('coalesce', this.read('text', scope), this.literal('text'))),
				])()
			default: {
				const ordered = NUMERIC.includes(sort) || sort === 'text'
				const own = sort === 'set' ? 'integer' : sort
				return op(random.pick(ordered ? ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] : ['eq', 'neq']), this.node(own, inner, scope), this.node(own, inner, scope))
			}
		}
	}

	/** 公式宣告的型別：範圍常常寫得窄，超出的是求不出值。 */
	private declared(sort: Sort): Written {
		const { random } = this
		const optional = random.chance(40) ? { optional: true } : {}
		const range = random.chance(35) ? { min: '-2', max: random.pick(['3', '10']) } : {}
		switch (sort) {
			case 'integer':
				return { type: 'integer', ...range, ...optional }
			case 'decimal':
				return { type: 'decimal', scale: random.pick([4, 8, 14]), ...range, ...optional }
			case 'money':
				return { ...MONEY, scale: random.pick([2, 4]), ...range, ...optional }
			case 'duration':
				return { type: 'duration', scale: 1, ...(random.chance(30) ? { min: 'PT0S', max: 'P2D' } : {}), ...optional }
			case 'text':
				return { type: 'text', ...(random.chance(30) ? { maxLength: 2 } : {}), ...(random.chance(20) ? { pattern: '[^b]*' } : {}), ...optional }
			case 'enum':
				return { ...LEVEL, ...optional }
			case 'set':
				return { type: 'set', values: LEVELS, ...optional }
			default:
				return { type: sort, ...optional }
		}
	}

	formula(sort: Sort, depth: number, scope: Scope): Written {
		return { type: this.declared(sort), expression: this.node(sort, depth, scope) }
	}

	/** record、集合和清單的公式。 */
	whole(depth: number, scope: Scope): Written {
		const { random } = this
		const part = (): Written => {
			const { source, inside } = this.each({ ...scope, entries: [] })
			const cells = { a: this.node('integer', depth - 1, inside), b: this.node('text', 1, inside), c: this.node('enum', 1, inside) }
			return { op: 'collect', ...source, ...(random.chance(50) ? { where: this.predicate(1, inside) } : {}), ...(random.chance(60) ? { orderBy: this.order(inside, depth), ...(random.chance(50) ? { limit: random.chance(70) ? literal('integer', String(random.int(4))) : { noun: 'i' } } : {}) } : {}), of: { record: cells } }
		}
		const keyed = random.chance(30)
		switch (random.int(5)) {
			case 0:
				return { type: { ...ADDRESS, ...(random.chance(50) ? { optional: true } : {}) }, expression: random.pick([
					() => ({ op: 'if', condition: this.predicate(1, scope), then: { noun: 'home' }, else: { noun: 'work' } }),
					() => op('coalesce', { noun: 'work' }, { noun: 'home' }),
					() => ({ op: 'collect', list: 'people', as: 'p', first: true, orderBy: this.order({ ...scope, entries: [{ as: 'p', list: 'people' }] }, 1), of: { field: 'home', of: 'p' } }),
					() => ({ record: { city: this.node('text', 1, scope), floor: this.node('integer', 1, scope), level: this.node('enum', 1, scope), zip: this.read('text', scope), reason: random.chance(50) ? { absent: true } : this.read('text', scope) } }),
				])() }
			case 1:
				return { type: { type: 'set', of: { type: 'text' }, maxItems: random.pick([2, 5]) }, expression: op(random.pick(['union', 'intersect', 'difference']), { noun: 'tags' }, random.chance(50) ? { literal: { type: 'set', of: 'text', values: ['a', 'Ab'] } } : { op: 'unionOver', list: 'people', as: 'p', of: { field: 'tags', of: 'p' } }) }
			default:
				return {
					type: { type: 'list', fields: { a: { type: 'integer', ...(keyed ? {} : { optional: true }), ...(random.chance(30) ? { max: '3' } : {}) }, b: { type: 'text', optional: true }, c: random.chance(50) ? { ...LEVEL, optional: true } : LEVEL }, ...(keyed ? { identity: 'a' } : {}), ...(random.chance(30) ? { ordered: true } : {}), ...(random.chance(30) ? { maxItems: 3 } : {}) },
					expression: random.chance(40) ? op('concat', part(), part()) : part(),
				}
		}
	}

	property(depth: number, scope: Scope): Written {
		const { random } = this
		const followUp: Record<string, Written> = {}
		const one = (list: string): { readonly as: string, readonly inside: Scope } => {
			const as = `y${this.aliases++}`
			return { as, inside: { ...scope, entries: [{ as, list }] } }
		}
		const changes: readonly (() => void)[] = [
			() => void (followUp.i = this.node('integer', depth, scope)),
			() => void (followUp.j = this.node('integer', 1, scope)),
			() => void (followUp.m = this.node('money', depth, scope)),
			() => void (followUp.maybe = this.node('enum', 1, scope)),
			() => void (followUp.work = random.chance(50) ? { noun: 'home' } : { absent: true }),
			() => void (followUp.tags = op('union', { noun: 'tags' }, { literal: { type: 'set', of: 'text', values: ['z'] } })),
			() => {
				const { as, inside } = one('people')
				followUp.people = { op: 'map', as, set: random.pick([
					() => ({ age: this.node('integer', 1, inside), note: this.node('text', 1, inside) }),
					() => ({ boss: { op: 'if', condition: this.predicate(1, inside), then: { absent: true }, else: { field: 'boss', of: as } } }),
					() => ({ home: random.chance(50) ? { absent: true } : { noun: 'home' }, level: this.node('enum', 1, inside) }),
				])() }
			},
			() => {
				const { as, inside } = one('people')
				followUp.people = { edit: { change: { as, where: this.predicate(1, inside), set: { age: this.node('integer', 1, inside), note: this.read('text', inside) } } } }
			},
			() => {
				const [removed, changed] = [one('teams'), one('teams')]
				followUp.teams = { edit: { remove: { as: removed.as, where: this.predicate(1, removed.inside) }, change: { as: changed.as, where: this.predicate(1, changed.inside), set: { size: this.node('integer', 1, changed.inside) } } } }
			},
			() => {
				const { as, inside } = one('steps')
				followUp.steps = { edit: { ...(random.chance(60) ? { remove: { as, where: this.predicate(1, inside) } } : {}), add: [{ record: { n: this.node('integer', 1, scope), w: random.chance(50) ? this.literal('decimal') : { noun: 'd' }, done: random.chance(50) ? { absent: true } : this.read('boolean', scope) } }] } }
			},
			() => {
				const { as, inside } = one('teams')
				followUp.teams = { op: 'map', as, set: { code: op('add', { field: 'code', of: as }, literal('integer', String(random.int(2)))), size: this.node('integer', 1, inside) } }
			},
		]
		for (let index = 0; index <= random.int(3); index++)
			random.pick(changes)()
		const lists = Object.keys(NOUNS)
			.filter(name => !Object.hasOwn(followUp, name) && (name === 'people' || name === 'picks'))
		return { ...(random.chance(40) ? { assume: this.predicate(1, scope) } : {}), followUp, ...(lists.length > 0 && random.chance(25) ? { sourceOnly: [random.pick(lists)] } : {}), holds: this.predicate(depth, { ...scope, run: true }) }
	}
}

export interface Built {
	readonly definition: ExpressionDefinition
	readonly handle: Written
	readonly formulas: readonly string[]
	readonly predicates: readonly string[]
	readonly properties: readonly string[]
	/** 型別檢查沒有收的有幾個。 */
	readonly rejected: number
	readonly random: Random
}
const LIMITS = [{}, {}, {}, {}, {}, {}, { maxWork: 60 }, { maxWork: 400 }, { maxDigits: 20 }, { maxDigits: 5 }]

export function randomCase(seed: number, depth = 3): Built {
	const random = randomOf(seed)
	const builder = new Builder(random)
	const limits = random.pick(LIMITS)
	let definition: Written = { nouns: NOUNS, formulas: {}, predicates: {}, properties: {} }
	let result = defineExpression(definition, { limits })
	let rejected = 0
	const add = (kind: 'formulas' | 'predicates' | 'properties', name: string, value: Written): boolean => {
		const next = { ...definition, [kind]: { ...definition[kind], [name]: value } }
		const checked = defineExpression(next, { limits })
		if (!checked.valid) {
			rejected++
			return false
		}
		definition = next
		result = checked
		return true
	}
	const formulas: [string, Sort][] = []
	const predicates: string[] = []
	const scope = (): Scope => ({ entries: [], formulas, predicates })
	for (let index = 0; index < 3; index++) {
		const sort = random.pick(SORTS)
		if (add('formulas', `f${index}`, builder.formula(sort, depth, scope())))
			formulas.push([`f${index}`, sort])
		if (add('predicates', `p${index}`, { predicate: builder.predicate(depth, scope()) }))
			predicates.push(`p${index}`)
	}
	add('formulas', 'whole', builder.whole(depth - 1, scope()))
	add('properties', 'after', builder.property(depth - 1, scope()))
	if (!result.valid)
		throw new Error(`seed ${seed}: ${JSON.stringify(result.diagnostics)}`)
	return { definition, handle: result.data, formulas: Object.keys(definition.formulas), predicates: Object.keys(definition.predicates), properties: Object.keys(definition.properties), rejected, random }
}

const BIG = ['9007199254740991', '9007199254740992', '-9007199254740993', '123456789012345678901234567890', '4503599627370497']
/** 型別裡的一個值；沒有給是 undefined。 */
export function randomValue(random: Random, type: Written, ids: Readonly<Record<string, readonly string[]>>): Written {
	if ((type.optional || type.onlyIf) && random.chance(35))
		return undefined
	const inside = (values: readonly string[]): string => random.pick(values.filter(value => (type.min === undefined || Number(value) >= Number(type.min)) && (type.max === undefined || Number(value) <= Number(type.max))))
	switch (type.type) {
		case 'boolean':
			return random.chance(50)
		case 'enum':
			return random.pick(type.values)
		case 'text':
			return type.pattern === undefined ? random.pick(TEXTS) : random.pick(['A1', 'A12', 'A000'])
		case 'integer':
			return type.min === undefined && random.chance(25) ? random.pick(BIG) : inside(['-3', '-1', '0', '1', '2', '3', '4', '5'])
		case 'decimal':
			return inside(['0', '1.5', '-0.5', '2', '-7.5', ...(type.scale > 1 ? ['0.25', '-1.25', '3.00'] : []), ...(type.scale > 2 ? ['900719925474.0993', '0.1234'] : [])])
		case 'money':
			return inside(['0', '10', '0.5', '99.99', '-3.25', '90071992547409.93'])
		case 'duration':
			return random.pick(DURATIONS)
		case 'instant':
			return random.pick(INSTANTS)
		case 'ref': {
			const known = ids[type.list]!
			return known.length === 0 ? undefined : random.pick(known)
		}
		case 'set': {
			const values: readonly string[] = type.values ?? (type.of.type === 'ref' ? ids[type.of.list] : TEXTS)
			return values.filter(() => random.chance(40))
				.slice(0, type.maxItems ?? values.length)
		}
		case 'record':
			return randomRecord(random, type.fields, ids)
		default:
			return Array.from({ length: random.int(Math.min(type.maxItems ?? 3, 3) + 1) }, (_, index) => ({ ...randomRecord(random, type.fields, ids), ...(type.identity === undefined ? {} : { [type.identity]: TEXTS[index + 1] }) }))
	}
}
function randomRecord(random: Random, fields: Written, ids: Readonly<Record<string, readonly string[]>>): Written {
	const row = Object.fromEntries(Object.entries<Written>(fields)
		.map(([key, type]) => [key, randomValue(random, type, ids)] as const)
		.filter(([, value]) => value !== undefined))
	for (const [key, type] of Object.entries<Written>(fields)) {
		if (!type.onlyIf)
			continue
		if (!type.onlyIf.level.includes(row.level))
			delete row[key]
		else
			row[key] ??= 'because'
	}
	return row
}

/** 一組合法的輸入。 */
export function randomInputs(random: Random): Record<string, Written> {
	const codes = [...new Set(Array.from({ length: random.int(4) === 0 ? 11 : 1 + random.int(3) }, (_, index) => index < 3 ? random.pick(['1', '2', '3', BIG[0]!]) : String(index + 10)))]
	const names = TEXTS.slice(1, 1 + random.int(5))
	const ids = { people: names, teams: codes }
	const inputs: Record<string, Written> = {}
	for (const [name, { type }] of Object.entries<Written>(NOUNS)) {
		if (name === 'people')
			inputs[name] = names.map(id => ({ ...randomRecord(random, type.fields, ids), id }))
		else if (name === 'teams')
			inputs[name] = codes.map(code => ({ ...randomRecord(random, type.fields, ids), code }))
		else
			inputs[name] = randomValue(random, type, ids) ?? null
	}
	return inputs
}
/** 弄壞一個地方：漏寫、多寫、型別不對、超出範圍、識別值重複、ref 指不到。 */
export function broken(random: Random, inputs: Record<string, Written>): Record<string, Written> {
	const { people } = inputs
	const without = (name: string): Record<string, Written> => Object.fromEntries(Object.entries(inputs)
		.filter(([key]) => key !== name))
	return random.pick<() => Record<string, Written>>([
		() => without(random.pick(Object.keys(inputs))),
		() => ({ ...inputs, extra: '1' }),
		() => ({ ...inputs, i: random.pick<Written>(['9', 'x', 3, null, '1.5']) }),
		() => ({ ...inputs, code: 'B1' }),
		() => ({ ...inputs, home: { city: 'a' } }),
		() => ({ ...inputs, people: [...people, ...people.slice(0, 1)] }),
		() => ({ ...inputs, people: people.map((row: Written) => ({ ...row, team: '777' })) }),
		() => ({ ...inputs, people: people.map((row: Written) => ({ ...row, boss: 'nobody' })) }),
		() => ({ ...inputs, steps: [{ n: '1' }] }),
		() => ({ ...inputs, steps: 'none' }),
	])()
}

/** 定義裡寫了哪些運算、型別和讀法，各幾次。 */
export function countParts(value: unknown, into: Map<string, number>): void {
	if (typeof value !== 'object' || value === null)
		return
	const add = (key: string): void => void into.set(key, (into.get(key) ?? 0) + 1)
	const node = value as Record<string, Written>
	if (typeof node.op === 'string')
		add(node.op === 'count' ? 'arg' in node ? 'count of a set' : 'count of a list' : node.op === 'collect' ? node.first ? 'collect first' : 'collect list' : node.op)
	if (node.literal)
		add(`literal ${node.literal.type}`)
	for (const key of ['noun', 'formula', 'predicate', 'field', 'position', 'record', 'absent', 'edit']) {
		if (typeof node[key] === 'string' || (['record', 'absent', 'edit'].includes(key) && node[key]))
			add(key)
	}
	if (node.run)
		add(`run ${node.op ?? ['noun', 'formula', 'predicate'].find(key => node[key])}`)
	for (const key of ['follow', 'where', 'limit', 'rounding', 'orderBy', 'sourceOnly', 'assume']) {
		if (node[key])
			add(key === 'rounding' ? `rounding ${node[key]}` : key)
	}
	Object.values(node)
		.forEach(item => countParts(item, into))
}

/** 名詞的型別（{@link randomValue} 用）。 */
export function nounTypes(): Readonly<Record<string, Written>> {
	return Object.fromEntries(Object.entries(NOUNS)
		.map(([name, { type }]) => [name, type]))
}
