import type { DecisionInputs, DecisionRecordValue, DecisionValue } from './evaluation-types'
import type { DecisionLiteral, DecisionNumericLiteral, DecisionOutputDomain, DecisionScalarDomain, SourcePath } from './types'
import { integerPattern, isIntegral, isNumeric, numberPattern } from '../core/decimal'
import { onLattice } from '../core/lattice'
import { isCurrency } from '../core/scalar'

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
	// money 多一個 currency 欄位；其他字面值剛好是 type 和 value 兩個欄位。
	const money = isRecord(value) && value.type === 'money'
	if (!isRecord(value) || Object.keys(value).length !== (money ? 3 : 2) || !Object.hasOwn(value, 'type') || !Object.hasOwn(value, 'value'))
		return false
	switch (value.type) {
		case 'boolean': return typeof value.value === 'boolean'
		case 'enum': return typeof value.value === 'string'
		case 'integer': return typeof value.value === 'string' && integerRegex.test(value.value)
		case 'number':
		case 'decimal': return typeof value.value === 'string' && numberRegex.test(value.value)
		case 'money': return isCurrency(value.currency) && typeof value.value === 'string' && numberRegex.test(value.value)
		default: return false
	}
}
/** 不帶幣別的數值（integer、number、decimal）。money 只屬於同幣別的 money 值域。 */
function plain(value: DecisionLiteral): value is Exclude<DecisionNumericLiteral, { type: 'money' }> {
	return isNumeric(value) && value.type !== 'money'
}
export function belongs(value: DecisionLiteral, domain: DecisionScalarDomain): boolean {
	switch (domain.type) {
		case 'boolean': return value.type === 'boolean'
		case 'enum': return value.type === 'enum' && domain.values.includes(value.value)
		case 'number': return plain(value)
		case 'integer': return plain(value) && isIntegral(value)
		case 'decimal': return plain(value) && onLattice(value.value, domain.scale)
		case 'money': return value.type === 'money' && value.currency === domain.currency && onLattice(value.value, domain.scale)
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
function conformScalar(value: DecisionLiteral, domain: DecisionScalarDomain): DecisionLiteral {
	return domain.type === 'decimal' && value.type !== 'decimal' ? { type: 'decimal', value: value.value as string } : value
}
/**
 * 輸出的型別照值域（D369）：decimal 值域收到 integer 或 number 的值時，輸出寫成 decimal，值的寫法照舊。既有的值域
 * （boolean、integer、number、enum）原樣回傳，結果不變（D310）；money 值域只收 money，本來就相同。
 */
export function conformOutput(value: DecisionValue, domain: DecisionOutputDomain): DecisionValue {
	if (domain.type !== 'record')
		return conformScalar(value as DecisionLiteral, domain)
	const record = value as DecisionRecordValue
	const fields = Object.entries(record.fields)
	if (!fields.some(([name, field]) => conformScalar(field, domain.fields[name]!) !== field))
		return value
	return Object.freeze({ type: 'record', fields: Object.freeze(Object.fromEntries(fields.map(([name, field]) => [name, conformScalar(field, domain.fields[name]!)]))) })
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
