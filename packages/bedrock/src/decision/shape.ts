import type { DecisionDefinition, DecisionDiagnostic, SourcePath } from './types'
import { decisionSchema } from './schema'

/** 有界、只有 JSON 的快照可以防止執行 accessor、可變的別名和遞迴迴圈。 */
export class InspectionLimit extends Error {}
export class InvalidJson extends Error {
	constructor(readonly path: SourcePath, message: string) { super(message) }
}
const MAX_DEPTH = 256
const MAX_WORK = 1_000_000

function snapshot(value: unknown, path: SourcePath, ancestors: Set<object>, budget: { remaining: number }): unknown {
	if (path.length > MAX_DEPTH || --budget.remaining < 0)
		throw new InspectionLimit('JSON snapshot budget exhausted')
	if (value === null || typeof value === 'string' || typeof value === 'boolean')
		return value
	if (typeof value === 'number' && Number.isFinite(value))
		return value
	if (typeof value !== 'object' || value === null)
		throw new InvalidJson(path, 'Expected a JSON value')
	if (ancestors.has(value))
		throw new InvalidJson(path, 'Cyclic JSON value')
	ancestors.add(value)
	try {
		const keys = Reflect.ownKeys(value)
		const descriptors = Object.getOwnPropertyDescriptors(value)
		if (Array.isArray(value)) {
			const length = descriptors.length?.value
			if (typeof length !== 'number' || length > budget.remaining)
				throw new InspectionLimit('Array snapshot budget exhausted')
			if (keys.length !== length + 1)
				throw new InvalidJson(path, 'Expected a dense JSON array without extra properties')
			return Object.freeze(Array.from({ length }, (_, index) => {
				const descriptor = Object.hasOwn(descriptors, index) ? descriptors[index] : undefined
				if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value'))
					throw new InvalidJson([...path, index], 'Expected an array data property')
				return snapshot(descriptor.value, [...path, index], ancestors, budget)
			}))
		}
		const prototype = Object.getPrototypeOf(value)
		if (prototype !== null && prototype !== Object.prototype)
			throw new InvalidJson(path, 'Expected a plain JSON object')
		const result: Record<string, unknown> = Object.create(null)
		for (const key of keys) {
			if (typeof key !== 'string')
				throw new InvalidJson(path, 'JSON objects cannot have symbol keys')
			const descriptor = descriptors[key]
			if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value'))
				throw new InvalidJson([...path, key], 'Expected an enumerable data property')
			result[key] = snapshot(descriptor.value, [...path, key], ancestors, budget)
		}
		return Object.freeze(result)
	}
	finally {
		ancestors.delete(value)
	}
}

// 直譯器剛好支援我們凍結的 schema 用到的關鍵字；
// Ajv 仍然是獨立的測試 oracle，不是 runtime 相依。
interface Shape {
	$ref?: string
	type?: string
	const?: unknown
	enum?: readonly unknown[]
	oneOf?: readonly Shape[]
	properties?: Record<string, Shape>
	required?: readonly string[]
	additionalProperties?: false | Shape
	propertyNames?: Shape
	items?: false | Shape
	prefixItems?: readonly Shape[]
	minItems?: number
	maxItems?: number
	minProperties?: number
	minLength?: number
	uniqueItems?: boolean
	pattern?: string
}
interface ShapeError { path: SourcePath, message: string }
const definitions = decisionSchema.$defs as Record<string, Shape>
const root = decisionSchema as Shape
const patterns = new Map<string, RegExp>()

/** 優先採用明確選到的物件變體的錯誤，而不是不相關變體的錯誤。 */
function matchesDiscriminator(schema: Shape, value: unknown): boolean {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	const record = value as Record<string, unknown>
	return Object.entries(schema.properties ?? {})
		.some(([key, property]) =>
			Object.hasOwn(record, key) && ((Object.hasOwn(property, 'const') && record[key] === property.const) || property.enum?.includes(record[key])),
		)
}

const EXTENSION_TYPES: ReadonlySet<unknown> = new Set(['decimal', 'money'])
function skipsExtension(alternative: Shape, value: unknown): boolean {
	const type = alternative.properties?.type?.const
	return EXTENSION_TYPES.has(type) && (typeof value !== 'object' || value === null || (value as Record<string, unknown>).type !== type)
}

function checkShape(schema: Shape, value: unknown, path: SourcePath, budget: { remaining: number }): ShapeError | undefined {
	if (--budget.remaining < 0)
		throw new InspectionLimit('Schema inspection budget exhausted')
	const error = (message: string): ShapeError => ({ path, message })
	if (schema.$ref)
		return checkShape(definitions[schema.$ref.slice('#/$defs/'.length)]!, value, path, budget)
	if (schema.oneOf) {
		let matches = 0
		let best: ShapeError | undefined
		let bestMatches = false
		for (const alternative of schema.oneOf) {
			// decimal、money 的變體只在 type 相同時檢查，不花預算：它們對其他值一定不符合，而且最先失敗的變體排在前面、
			// 錯誤又在最淺的層，不會被選成最佳的錯誤；只用既有型別的定義因此花的預算和加上這些變體之前完全相同（D310）。
			if (skipsExtension(alternative, value))
				continue
			const result = checkShape(alternative, value, path, budget)
			if (!result) {
				matches++
			}
			else {
				const matches = matchesDiscriminator(alternative, value)
				if (!best || (matches && !bestMatches) || (matches === bestMatches && result.path.length > best.path.length)) {
					best = result
					bestMatches = matches
				}
			}
		}
		return matches === 1 ? undefined : matches > 1 ? error('Ambiguous schema variant') : best ?? error('No schema variant matched')
	}
	if (Object.hasOwn(schema, 'const') && value !== schema.const)
		return error('Unexpected literal')
	if (schema.enum && !schema.enum.includes(value))
		return error('Unexpected enum member')
	if (schema.type === 'string') {
		if (typeof value !== 'string')
			return error('Expected a string')
		if (schema.minLength !== undefined && value.length < schema.minLength)
			return error('String is too short')
		if (schema.pattern) {
			let regex = patterns.get(schema.pattern)
			if (!regex) {
				regex = new RegExp(schema.pattern)
				patterns.set(schema.pattern, regex)
			}
			if (!regex.test(value))
				return error('String does not match the required pattern')
		}
	}
	if (schema.type === 'boolean' && typeof value !== 'boolean')
		return error('Expected a boolean')
	if (schema.type === 'object') {
		if (typeof value !== 'object' || value === null || Array.isArray(value))
			return error('Expected an object')
		const record = value as Record<string, unknown>
		const keys = Object.keys(record)
		if (schema.minProperties !== undefined && keys.length < schema.minProperties)
			return error('Too few properties')
		for (const key of schema.required ?? []) {
			if (!Object.hasOwn(record, key))
				return { path: [...path, key], message: 'Missing required property' }
		}
		for (const key of keys) {
			if (schema.propertyNames) {
				const nameError = checkShape(schema.propertyNames, key, [...path, key], budget)
				if (nameError)
					return nameError
			}
			const property = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined
			if (!property && schema.additionalProperties === false)
				return { path: [...path, key], message: 'Unexpected property' }
			const nested = property ?? schema.additionalProperties
			if (nested) {
				const result = checkShape(nested, record[key], [...path, key], budget)
				if (result)
					return result
			}
		}
	}
	if (schema.type === 'array') {
		if (!Array.isArray(value))
			return error('Expected an array')
		if ((schema.minItems !== undefined && value.length < schema.minItems) || (schema.maxItems !== undefined && value.length > schema.maxItems))
			return error('Unexpected array length')
		// schema 裡唯一用到 uniqueItems 的是 enum 的字串清單。
		if (schema.uniqueItems && new Set(value).size !== value.length)
			return error('Duplicate array item')
		for (let index = 0; index < value.length; index++) {
			const nested = schema.prefixItems?.[index] ?? schema.items
			if (nested === false)
				return { path: [...path, index], message: 'Unexpected array item' }
			if (nested) {
				const result = checkShape(nested, value[index], [...path, index], budget)
				if (result)
					return result
			}
		}
	}
	return undefined
}

export function snapshotJson(value: unknown): unknown {
	try {
		return snapshot(value, [], new Set(), { remaining: MAX_WORK })
	}
	catch (error) {
		if (error instanceof InspectionLimit || error instanceof InvalidJson)
			throw error
		throw new InvalidJson([], 'Unable to inspect supplied JSON value')
	}
}

export function readDefinition(value: unknown): { definition: DecisionDefinition } | { diagnostic: DecisionDiagnostic } {
	try {
		const copy = snapshotJson(value)
		const failure = checkShape(root, copy, [], { remaining: MAX_WORK })
		if (failure)
			return { diagnostic: { code: 'SCHEMA_INVALID', severity: 'error', ...failure } }
		return { definition: copy as DecisionDefinition }
	}
	catch (error) {
		if (error instanceof InvalidJson)
			return { diagnostic: { code: 'JSON_INVALID', severity: 'error', path: error.path, message: error.message } }
		throw error
	}
}
