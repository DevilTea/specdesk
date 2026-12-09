import { integerPattern, numberPattern } from '../core/decimal'
import { currencyPattern, MAX_SCALE } from '../core/scalar'

type Schema = Readonly<Record<string, unknown>>
const ref = (name: string): Schema => ({ $ref: `#/$defs/${name}` })
function object(properties: Record<string, Schema>, required = Object.keys(properties)): Schema {
	return {
		type: 'object',
		properties,
		required,
		additionalProperties: false,
	}
}
const map = (value: Schema): Schema => ({ type: 'object', propertyNames: { type: 'string', minLength: 1 }, additionalProperties: value })
const array = (items: Schema): Schema => ({ type: 'array', items })
function tuple(...items: Schema[]): Schema {
	return {
		type: 'array',
		prefixItems: items,
		minItems: items.length,
		maxItems: items.length,
		items: false,
	}
}
const oneOf = (...items: Schema[]): Schema => ({ oneOf: items })
const literal = (value: string | boolean): Schema => ({ const: value })
const identifier: Schema = { type: 'string', minLength: 1 }
const str: Schema = { type: 'string' }
const boolean: Schema = { type: 'boolean' }
const expression = ref('expression')
const predicate = ref('predicate')
const scalarDomain = ref('scalarDomain')
const domain = (type: string): Schema => object({ type: literal(type) })
const typed = (type: string, value: Schema): Schema => object({ type: literal(type), value })
// scale 用列舉的整數表示：內建的 schema 直譯器（shape.ts）只支援 enum，不支援 minimum、maximum。
const scale: Schema = { enum: Array.from({ length: MAX_SCALE + 1 }, (_, index) => index) }
const currency: Schema = { type: 'string', pattern: currencyPattern }
const defFields = {
	inputs: map(scalarDomain),
	constraints: array(predicate),
	output: ref('outputDomain'),
	defs: map(ref('definition')),
	bindings: map(expression),
	entry: identifier,
	nodes: { ...map(ref('node')), minProperties: 1 },
	assertions: map(ref('assertion')),
}

/** Serialized definition schema; does not guarantee semantic validity. */
function freeze<T extends object>(value: T): T {
	for (const child of Object.values(value)) {
		if (child && typeof child === 'object')
			freeze(child)
	}
	return Object.freeze(value)
}

export const decisionSchema = freeze({
	$schema: 'https://json-schema.org/draft/2020-12/schema',
	...ref('definition'),
	$defs: {
		definition: object(defFields, ['inputs', 'output', 'entry', 'nodes']),
		scalarDomain: oneOf(
			domain('boolean'),
			domain('integer'),
			domain('number'),
			object({ type: literal('decimal'), scale }),
			object({ type: literal('money'), currency, scale }),
			object({ type: literal('enum'), values: { ...array(str), minItems: 1, uniqueItems: true } }),
		),
		outputDomain: oneOf(scalarDomain, object({ type: literal('record'), fields: map(scalarDomain) })),
		literal: oneOf(
			typed('boolean', boolean),
			typed('integer', { type: 'string', pattern: integerPattern }),
			typed('number', { type: 'string', pattern: numberPattern }),
			typed('decimal', { type: 'string', pattern: numberPattern }),
			object({ type: literal('money'), currency, value: { type: 'string', pattern: numberPattern } }),
			typed('enum', str),
		),
		expression: oneOf(
			ref('literal'),
			object({ input: identifier }),
			object({ binding: identifier }),
			object({ op: literal('call'), decision: identifier, args: map(expression) }),
			object({ record: map(expression) }),
			object({ field: identifier, of: expression }),
			object({ result: literal(true) }),
		),
		predicate: oneOf(
			object({ op: { enum: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] }, args: tuple(expression, expression) }),
			object({ op: literal('in'), args: tuple(expression, array(expression)) }),
			object({ op: { enum: ['all', 'any'] }, args: array(predicate) }),
			object({ op: literal('not'), args: tuple(predicate) }),
		),
		node: oneOf(
			object({
				kind: literal('branch'),
				cases: { ...array(object({ condition: predicate, then: identifier })), minItems: 1 },
				fallback: identifier,
			}),
			object({ kind: literal('result'), value: expression }),
		),
		assertion: object({
			kind: { enum: ['forall', 'exists'] },
			when: predicate,
			assert: predicate,
		}, ['kind', 'assert']),
	},
} as const)
