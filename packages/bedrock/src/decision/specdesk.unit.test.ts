import type { DecisionAssertion, DecisionDefinition, DecisionExpression, DecisionLiteral, DecisionPredicate, DecisionScalarDomain, DecisionValue } from './index'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { analyzeDecision, compareDecisions, defineDecision, evaluateDecision, flattenDecision, optimizeDecision } from './index'

interface Table {
	conditions: { name: string, domain?: string[], member?: string }[]
	outputs: { name: string, domain: string[] }[]
	rules: { id: string, when?: Record<string, string | string[]>, then: Record<string, string> }[]
	infeasible?: { when: Record<string, string | string[]> }[]
}
interface Fixture { table: Table, lifecycleStates?: Record<string, string[]> }
const e = (value: string): DecisionLiteral => ({ type: 'enum', value })
const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const all = (...args: DecisionPredicate[]): DecisionPredicate => ({ op: 'all', args })
const any = (...args: DecisionPredicate[]): DecisionPredicate => ({ op: 'any', args })
const not = (arg: DecisionPredicate): DecisionPredicate => ({ op: 'not', args: [arg] })
function match(when: Table['rules'][number]['when']): DecisionPredicate {
	return all(...Object.entries(when ?? {})
		.map(([name, value]): DecisionPredicate => ({
			op: 'in',
			args: [{ input: name }, (Array.isArray(value) ? value : [value]).map(e)],
		})))
}
function load(filename: string) {
	const fixture = JSON.parse(readFileSync(new URL(`../../fixtures/decision/specdesk/${filename}.json`, import.meta.url), 'utf8')) as Fixture
	const table = fixture.table
	const domains = table.conditions.map(c => [c.name, c.domain ?? fixture.lifecycleStates![c.member!]!] as const)
	const inputs: Record<string, DecisionScalarDomain> = Object.fromEntries(domains.map(([name, values]) => [name, { type: 'enum', values }]))
	const assignments = domains.reduce<Record<string, string>[]>((rows, [name, values]) => rows.flatMap(row => values.map(value => ({ ...row, [name]: value }))), [{}])
	const inputRecord = (row: Record<string, string>) => Object.fromEntries(Object.entries(row)
		.map(([name, value]) => [name, e(value)]))
	const matches = (row: Record<string, string>, when: Table['rules'][number]['when']) => Object.entries(when ?? {})
		.every(([name, value]) => Array.isArray(value) ? value.includes(row[name]!) : row[name] === value)
	const infeasible = any(...(table.infeasible ?? []).map(item => match(item.when)))
	const predicates = table.rules.map(rule => match(rule.when))
	const raw = assignments.map(row => ({ inputs: inputRecord(row), infeasible: (table.infeasible ?? []).some(item => matches(row, item.when)), hits: table.rules.map(rule => matches(row, rule.when)) }))
	return { table, inputs, infeasible, predicates, raw }
}
function validated(d: DecisionDefinition) {
	const result = defineDecision(d)
	expect(result)
		.toMatchObject({ valid: true, status: 'valid', diagnostics: [] })
	if (!result.valid)
		throw new Error(JSON.stringify(result))
	return result.data
}

describe('specDesk consumer baseline at 66cb012d', () => {
	for (const filename of ['git-failure', 'project-state-ops']) {
		it(`${filename}: admits a single composed match-vector graph and agrees with independent enumeration`, () => {
			const { inputs, predicates, raw, infeasible } = load(filename)
			const allPredicates = [...predicates, infeasible]
			const names = allPredicates.map((_, i) => `r${i}`)
			const args = Object.fromEntries(Object.keys(inputs)
				.map(name => [name, { input: name }]))
			const defs = Object.fromEntries(names.map((name, i): [string, DecisionDefinition] => [name, {
				inputs,
				output: { type: 'boolean' },
				entry: 'check',
				nodes: {
					check: { kind: 'branch', cases: [{ condition: allPredicates[i]!, then: 'yes' }], fallback: 'no' },
					yes: { kind: 'result', value: b(true) },
					no: { kind: 'result', value: b(false) },
				},
			}]))
			const fields = Object.fromEntries(names.map(name => [name, { type: 'boolean' } as const]))
			const values: Record<string, DecisionExpression> = Object.fromEntries(names.map(name => [name, { op: 'call', decision: name, args }]))
			const definition: DecisionDefinition = { inputs, output: { type: 'record', fields }, defs, entry: 'end', nodes: { end: { kind: 'result', value: { record: values } } } }
			const graph = validated(definition)
			expect(raw.length)
				.toBe(filename === 'git-failure' ? 22 : 204)
			const assertMatchesOracle = (candidate: typeof graph) => {
				for (const row of raw) {
					const expected: DecisionValue = { type: 'record', fields: Object.fromEntries([...row.hits, row.infeasible].map((value, i) => [names[i]!, b(value)])) }
					const actual = evaluateDecision(candidate, row.inputs)
					expect(actual.success)
						.toBe(true)
					if (actual.success) {
						expect(actual.output)
							.toEqual(expected)
					}
				}
			}
			assertMatchesOracle(graph)
			const flat = flattenDecision(graph)
			if (flat.status !== 'complete')
				throw new Error(JSON.stringify(flat))
			assertMatchesOracle(flat.data)
			const optimized = optimizeDecision(flat.data)
			if (optimized.status !== 'complete')
				throw new Error(JSON.stringify(optimized))
			expect(optimized.stats.afterNodes)
				.toBeLessThanOrEqual(optimized.stats.beforeNodes)
			assertMatchesOracle(optimized.data)
			const reordered = validated({ ...definition, inputs: Object.fromEntries(Object.entries(inputs)
				.reverse()) })
			expect(compareDecisions(graph, reordered))
				.toMatchObject({ status: 'equivalent', complete: true })
			const edited = validated({ ...definition, nodes: { end: { kind: 'result', value: { record: { ...values, [names[0]!]: b(false) } } } } })
			const report = compareDecisions(graph, edited)
			const changed = raw.some(row => row.hits[0])
			expect(report)
				.toMatchObject({ status: changed ? 'different' : 'equivalent', complete: true })
			expect(report.results.map(item => item.verdict))
				.toEqual(['absent', 'absent', changed ? 'present' : 'absent'])
		}, 30000)
		it(`${filename}: answers gap and pair-conflict/overlap queries with independently confirmed witnesses`, () => {
			const { table, inputs, predicates, raw, infeasible } = load(filename)
			const signatures = table.rules.map(rule => JSON.stringify(table.outputs.map(output => rule.then[output.name])))
			const pairs = (different: boolean) => any(...predicates.flatMap((p, i) => predicates.slice(i + 1)
				.flatMap((q, j) => (signatures[i] !== signatures[i + j + 1]) === different ? [all(p, q)] : [])))
			const assertions: Record<string, DecisionAssertion> = {
				gap: { kind: 'exists', assert: not(any(...predicates)) },
				conflict: { kind: 'exists', assert: pairs(true) },
				overlap: { kind: 'exists', assert: pairs(false) },
			}
			const graph = validated({ inputs, constraints: [not(infeasible)], output: { type: 'boolean' }, entry: 'end', nodes: { end: { kind: 'result', value: b(true) } }, assertions })
			const legal = raw.filter(row => !row.infeasible)
			const oracle = (row: typeof legal[number], kind: string) => {
				const hits = row.hits.flatMap((hit, i) => hit ? [i] : [])
				if (kind === 'gap')
					return hits.length === 0
				return hits.some((i, j) => hits.slice(j + 1)
					.some(k => (signatures[i] !== signatures[k]) === (kind === 'conflict')))
			}
			const targets = Object.keys(assertions)
				.map(name => ({ path: ['assertions', name], invocationPath: [] }))
			const report = analyzeDecision(graph, { kind: 'assertion', targets })
			expect(report.status)
				.toBe('complete')
			expect(legal.length)
				.toBe(filename === 'git-failure' ? 17 : 170)
			for (const item of report.results) {
				const kind = item.target.path[1] as string
				expect(item.verdict)
					.toBe(legal.some(row => oracle(row, kind)) ? 'satisfied' : 'violated')
				if ('witness' in item && item.witness) {
					const witness = legal.find(row => Object.keys(row.inputs)
						.every(name => row.inputs[name]!.value === item.witness!.inputs[name]?.value))
					expect(witness && oracle(witness, kind))
						.toBe(true)
				}
			}
		}, 30000)
	}
})
