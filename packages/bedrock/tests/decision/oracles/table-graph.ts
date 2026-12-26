// 把決策表的「有沒有缺口」「有沒有矛盾」寫成 First Match 的決策圖：值域的範圍、不可能的組合和排除的區域寫成 constraints，
// 問題寫成 branch 的 case，用既有的 analyzeDecision（reachability）判斷 `hit` 節點到不到得了。刻意直接從決策表的 JSON
// 轉寫，不用分析的方塊和 formula，給方塊代數一個獨立的交叉驗證。
import type { DecisionTable, DecisionTableCell, DecisionTableCondition, DecisionTableInterval, DecisionTableRule, DecisionTableType, DecisionTableValue, DecisionTableWhen } from '../../../src/decision/table-types'
import type { DecisionDefinition, DecisionExpression, DecisionLiteral, DecisionPredicate, DecisionScalarDomain } from '../../../src/decision/types'
import { SCALE, scaled, shortest } from './table-oracle'

function domain(type: DecisionTableType): DecisionScalarDomain {
	switch (type.type) {
		case 'boolean': return { type: 'boolean' }
		case 'enum': return { type: 'enum', values: [...type.values] }
		case 'integer': return { type: 'integer' }
		case 'decimal': return { type: 'decimal', scale: type.scale }
		case 'money': return { type: 'money', currency: type.currency, scale: type.scale }
	}
}

function literal(type: DecisionTableType, value: DecisionTableValue): DecisionLiteral {
	switch (type.type) {
		case 'boolean': return { type: 'boolean', value: value as boolean }
		case 'enum': return { type: 'enum', value: value as string }
		// 決策圖的 integer 字面值不能有小數點：數值一律寫成最短的形式。
		case 'money': return { type: 'money', currency: type.currency, value: shortest(scaled(value as string), SCALE) }
		default: return { type: type.type, value: shortest(scaled(value as string), SCALE) }
	}
}

const all = (args: DecisionPredicate[]): DecisionPredicate => ({ op: 'all', args })
const any = (args: DecisionPredicate[]): DecisionPredicate => ({ op: 'any', args })
const not = (arg: DecisionPredicate): DecisionPredicate => ({ op: 'not', args: [arg] })
function compare(op: 'eq' | 'gt' | 'gte' | 'lt' | 'lte', name: string, value: DecisionLiteral): DecisionPredicate {
	return { op, args: [{ input: name } as DecisionExpression, value] } as DecisionPredicate
}

function condition(name: string, type: DecisionTableType, item: DecisionTableCondition): DecisionPredicate {
	if (typeof item !== 'object')
		return compare('eq', name, literal(type, item))
	// 這裡的表沒有 `optional` 的欄，條件只有值和區間。
	const interval = item as DecisionTableInterval
	return all((['gt', 'gte', 'lt', 'lte'] as const).filter(op => interval[op] !== undefined)
		.map(op => compare(op, name, literal(type, interval[op]!))))
}

function cell(name: string, type: DecisionTableType, value: DecisionTableCell): DecisionPredicate {
	return any((Array.isArray(value) ? value as readonly DecisionTableCondition[] : [value as DecisionTableCondition]).map(item => condition(name, type, item)))
}

export function whenPredicate(table: DecisionTable, when: DecisionTableWhen | undefined): DecisionPredicate {
	return all(Object.entries(when ?? {})
		.map(([name, value]) => cell(name, table.inputs[name]!, value)))
}

function sameOutputs(table: DecisionTable, a: DecisionTableRule, b: DecisionTableRule): boolean {
	return Object.entries(table.outputs)
		.every(([name, type]) => {
			const x = a.then[name]!
			const y = b.then[name]!
			return type.type === 'boolean' || type.type === 'enum' ? x === y : scaled(x as string) === scaled(y as string)
		})
}

function denies(table: DecisionTable, rule: DecisionTableRule): boolean {
	const deny = table.deny
	if (!deny)
		return false
	const type = table.outputs[deny.output]!
	return deny.values.some(value => type.type === 'boolean' || type.type === 'enum' ? value === rule.then[deny.output] : scaled(value as string) === scaled(rule.then[deny.output] as string))
}

function graph(table: DecisionTable, exclude: readonly DecisionTableWhen[], cases: DecisionPredicate[]): DecisionDefinition {
	const constraints: DecisionPredicate[] = []
	for (const [name, type] of Object.entries(table.inputs)) {
		if ('min' in type && type.min !== undefined)
			constraints.push(compare('gte', name, literal(type, type.min)))
		if ('max' in type && type.max !== undefined)
			constraints.push(compare('lte', name, literal(type, type.max)))
	}
	for (const when of [...(table.infeasible ?? []).map(entry => entry.when), ...exclude])
		constraints.push(not(whenPredicate(table, when)))
	return {
		inputs: Object.fromEntries(Object.entries(table.inputs)
			.map(([name, type]) => [name, domain(type)])),
		output: { type: 'boolean' },
		...(constraints.length ? { constraints } : {}),
		entry: 'entry',
		nodes: {
			// 空的 any 是 false：沒有 case 時 hit 永遠到不了。
			entry: { kind: 'branch', cases: [{ condition: any(cases), then: 'hit' }], fallback: 'miss' },
			hit: { kind: 'result', value: { type: 'boolean', value: true } },
			miss: { kind: 'result', value: { type: 'boolean', value: false } },
		},
	} as DecisionDefinition
}

/** 缺口：沒有規則命中。 */
export function gapGraph(table: DecisionTable, exclude: readonly DecisionTableWhen[] = []): DecisionDefinition {
	return graph(table, exclude, [not(any(table.rules.map(rule => whenPredicate(table, rule.when))))])
}

/** 矛盾：決定結果的那組規則裡有兩條輸出不同，照 hit policy 的意思逐對列出。 */
export function contradictionGraph(table: DecisionTable, exclude: readonly DecisionTableWhen[] = []): DecisionDefinition {
	const cases: DecisionPredicate[] = []
	if (table.hitPolicy !== 'first') {
		const denying = table.rules.filter(rule => denies(table, rule))
		const noDeny = not(any(denying.map(rule => whenPredicate(table, rule.when))))
		for (const [i, a] of table.rules.entries()) {
			for (const b of table.rules.slice(i + 1)) {
				if (sameOutputs(table, a, b))
					continue
				const both = [whenPredicate(table, a.when), whenPredicate(table, b.when)]
				if (table.hitPolicy === 'unique' || (denies(table, a) && denies(table, b)))
					cases.push(all(both))
				else if (!denies(table, a) && !denies(table, b))
					cases.push(all([...both, noDeny]))
			}
		}
	}
	return graph(table, exclude, cases)
}
