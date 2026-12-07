import type { DecisionInputs, DecisionValue } from './evaluation-types'
import type { DecisionLiteral, DecisionOutputDomain, DecisionScalarDomain, SourcePath } from './types'
import { integerPattern, isIntegral, isNumeric, numberPattern } from '../core/decimal'

const integerRegex = new RegExp(integerPattern)
const numberRegex = new RegExp(numberPattern)
export interface ValueViolation {
	path: SourcePath
	message: string
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function isLiteral(value: unknown): value is DecisionLiteral {
	if (!isRecord(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'type') || !Object.hasOwn(value, 'value'))
		return false
	switch (value.type) {
		case 'boolean': return typeof value.value === 'boolean'
		case 'enum': return typeof value.value === 'string'
		case 'integer': return typeof value.value === 'string' && integerRegex.test(value.value)
		case 'number': return typeof value.value === 'string' && numberRegex.test(value.value)
		default: return false
	}
}
export function belongs(value: DecisionLiteral, domain: DecisionScalarDomain): boolean {
	switch (domain.type) {
		case 'boolean': return value.type === 'boolean'
		case 'enum': return value.type === 'enum' && domain.values.includes(value.value)
		case 'number': return isNumeric(value)
		case 'integer': return isNumeric(value) && isIntegral(value)
	}
}
export function checkInputs(raw: unknown, domains: Readonly<Record<string, DecisionScalarDomain>>): { inputs: DecisionInputs } | { violation: ValueViolation } {
	if (!isRecord(raw))
		return { violation: { path: [], message: 'Expected an input record' } }
	for (const [name, domain] of Object.entries(domains)) {
		if (!Object.hasOwn(raw, name))
			return { violation: { path: [name], message: 'Missing required input' } }
		const value = raw[name]
		if (!isLiteral(value) || !belongs(value, domain))
			return { violation: { path: [name], message: 'Input is not a valid member of the declared domain' } }
	}
	for (const name of Object.keys(raw)) {
		if (!Object.hasOwn(domains, name))
			return { violation: { path: [name], message: 'Unexpected input' } }
	}
	return { inputs: raw as DecisionInputs }
}
export function checkOutput(value: DecisionValue, domain: DecisionOutputDomain): ValueViolation | undefined {
	if (domain.type !== 'record')
		return value.type !== 'record' && belongs(value, domain) ? undefined : { path: [], message: 'Output is not a member of the declared domain' }
	if (value.type !== 'record')
		return { path: [], message: 'Expected a record output' }
	for (const [name, field] of Object.entries(domain.fields)) {
		if (!Object.hasOwn(value.fields, name) || !belongs(value.fields[name]!, field))
			return { path: [name], message: 'Output field is missing or outside the declared domain' }
	}
	for (const name of Object.keys(value.fields)) {
		if (!Object.hasOwn(domain.fields, name))
			return { path: [name], message: 'Unexpected output field' }
	}
	return undefined
}
