import { rm } from 'node:fs/promises'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { isRecord, type JsonObject } from '../src/domain/validation'
import { DerivedIndex } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { boundarySuggestions, conditionInputs } from '../src/platform/semantic/boundary-suggestions'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { relabeled } from '../src/platform/semantic/claim-labels'
import { claimJob, type ClaimSubject } from '../src/platform/semantic/claim-slice'
import { sampleAnchor, samplePrepared } from '../src/platform/semantic/expression-sampling'
import { ExpressionWorld, type WorldResource } from '../src/platform/semantic/expression-world'
import { setGuardLimits } from '../src/platform/semantic/guard-limits'
import { indexLifecycleResolver } from '../src/platform/semantic/index-contributors'
import { checkEffectConflict, checkEffectValues, checkOperationInvariant, effectConflictSubjects, effectValueSubjects, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { checkOutcomeSelection, outcomeSelectionSubject } from '../src/platform/semantic/outcome-selection'
import { assessExpressions, assessTable } from '../src/platform/semantic/spec-mutants'
import { expressionWorkspace, indexOf, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { reissued } from './support/reissued'

// 主張讀得到的內容（D499，組 0a-1；設計 logic-extension.md §1.5「結果照主張讀到的定義快取」、§1.6「結果一定可以重現」）。驗收：
// (A1) 只拿切出來的內容算，結果（包括訊息和扣的預算）和拿整個 Workspace 算完全相同；內容的任何一處改掉之後也一樣。
// (A2) 主張讀到的每一種依賴改了，快取鍵就不同；檢查的設定不同也不同。
// (A3) 只改文字、改別的主張讀的東西，鍵不變。
// (A4) 全部的 ID 重新產生、順序打亂之後，鍵和結果都不變（20 §7「主張的結果」）。
// (A1) 加上「鍵是切出來的內容的雜湊」就保證不會拿到過期的結果：切不到的東西算不出來，算得出來的都在鍵裡。

const cleanup: string[] = []
afterEach(() => {
	setCheckLimits(undefined)
	setGuardLimits(undefined)
})

const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra })
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const bool = (value: boolean) => ({ literal: { type: 'boolean', value } })
const eq = (left: unknown, right: unknown) => ({ op: 'eq', args: [left, right] })
const small = { type: 'integer', min: '0', max: '9' }
const rule = (alias: string, data: Readonly<Record<string, unknown>>): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的說明。`, ...data } } as SemanticOperation)

const LAMP = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } }, broken: {} } } } as never)

/** 每一種主張和每一種依賴都有一份。 */
const WORKSPACE: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '下單。' } },
	{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: '別的', summary: '別的。' } },
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('itemCount', small) },
	{ op: 'create', kind: 'noun', alias: 'tmp:spare', data: noun('spare', small) },
	// 只有性質的 `followUp` 用它當欄位名稱（ID），別處都沒有引用。
	{ op: 'create', kind: 'noun', alias: 'tmp:goal', data: noun('goal', small) },
	{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('tier', { type: 'enum', values: ['gold', 'basic'] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:held', data: noun('heldTiers', { type: 'set', of: 'tier' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:apps', data: noun('apps', { type: 'list', maxItems: 2, identity: 'code', fields: [{ key: 'code', type: { type: 'enum', values: ['a', 'b'] } }, { key: 'weight', type: small }] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:views', data: noun('views', { type: 'list', maxItems: 2, fields: [{ key: 'app', type: { type: 'ref', list: 'apps' } }] }) },
	rule('tmp:base', { expression: { formulas: { base: { type: { type: 'integer', min: '0', max: '10' }, expression: { op: 'add', args: [{ noun: 'itemCount' }, int('1')] } } } } }),
	rule('tmp:over', { expression: { formulas: { over: { type: { type: 'integer', min: '0', max: '5' }, expression: { op: 'add', args: [{ formula: 'base' }, int('1')] } } } } }),
	rule('tmp:uses', { expression: { predicates: { enough: { predicate: { op: 'gte', args: [{ formula: 'over' }, int('1')] } } } } }),
	rule('tmp:prop', { expression: { properties: { bounded: { assume: { op: 'lte', args: [{ formula: 'base' }, int('4')] }, holds: { op: 'lte', args: [{ noun: 'itemCount' }, int('2')] } } } } }),
	rule('tmp:follow', { expression: { properties: { unrelated: { followUp: { goal: int('3') }, holds: { op: 'lte', args: [{ noun: 'itemCount' }, int('9')] } } } } }),
	// 文字的樣式和不分大小寫（D497）：型別的 `pattern`、`matches`、`foldCase`。
	{ op: 'create', kind: 'noun', alias: 'tmp:code', data: noun('orderCode', { type: 'text', maxLength: 6, pattern: '[A-Za-z]{2}[0-9]{1,3}' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:other', data: noun('otherCode', { type: 'text', maxLength: 6, pattern: '[a-z]{2}[0-9]{1,3}' }) },
	rule('tmp:codes', { expression: { predicates: { startsWithA: { predicate: { op: 'matches', args: [{ noun: 'orderCode' }], pattern: 'A.*' } } } } }),
	rule('tmp:sameCode', { expression: { predicates: { sameCode: { predicate: eq({ op: 'foldCase', arg: { noun: 'orderCode' }, letters: 'unicode' }, { op: 'foldCase', arg: { noun: 'otherCode' }, letters: 'unicode' }) } }, properties: {
		folded: { assume: { predicate: 'startsWithA' }, holds: { op: 'matches', args: [{ op: 'foldCase', arg: { noun: 'orderCode' }, letters: 'ascii' }], pattern: 'a.*' } },
		wrong: { holds: { predicate: 'startsWithA' } },
	} } }),
	rule('tmp:lists', { expression: { predicates: { heavy: { predicate: { op: 'exists', list: 'views', holds: { op: 'gte', args: [{ field: 'app', follow: ['weight'] }, int('3')] } } }, holdsGold: { predicate: { op: 'contains', args: [{ noun: 'heldTiers' }, { literal: { type: 'enum', value: 'gold' } }] } } } } }),
	rule('tmp:level', { decisionTable: { key: 'levelTable', inputs: ['tier'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'gold', when: { tier: 'gold' }, then: { vip: true } }, { key: 'basic', when: { tier: 'basic' }, then: { vip: false } }] } }),
	{ op: 'create', kind: 'noun', alias: 'tmp:isVip', data: noun('isVip', { type: 'boolean' }, { definedBy: { output: 'levelTable.vip' } }) },
	rule('tmp:vipRule', { expression: { predicates: { vipOrFew: { predicate: { op: 'any', args: [eq({ noun: 'isVip' }, bool(true)), { op: 'lt', args: [{ noun: 'itemCount' }, int('5')] }] } } } } }),
	{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'addItem', title: '加入', outcomes: [
		outcome('added', 'success', { changes: ['itemCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'dark' }] }),
		outcome('full', 'failure'),
		outcome('dark', 'failure'),
	] } },
	rule('tmp:room', { anchors: [{ operationId: 'addItem', kind: 'condition', outcome: 'full', predicate: 'hasRoom' }], expression: { predicates: { hasRoom: { predicate: { op: 'all', args: [{ op: 'lt', args: [{ noun: 'itemCount' }, int('6')] }, { predicate: 'vipOrFew' }] } } } } }),
	...(['1', '2'] as const).map(step => rule(`tmp:effect${step}`, { anchors: [{ operationId: 'addItem', kind: 'effect', outcome: 'added' }], expression: { effects: [{ outcome: 'added', set: { itemCount: { op: 'add', args: [{ noun: 'itemCount' }, int(step)] } } }] } })),
	{ op: 'create', kind: 'operation', alias: 'tmp:bump', data: { key: 'bump', title: '加一', outcomes: [outcome('bumped', 'success', { changes: ['itemCount'] })] } },
	rule('tmp:bumpEffect', { anchors: [{ operationId: 'bump', kind: 'effect', outcome: 'bumped' }], expression: { effects: [{ outcome: 'bumped', set: { itemCount: { op: 'add', args: [{ noun: 'itemCount' }, int('1')] } } }] } }),
	rule('tmp:keeps', { anchors: [{ operationId: 'bump', kind: 'invariant', outcome: 'bumped', predicate: 'below' }], expression: { predicates: { below: { predicate: { op: 'lte', args: [{ noun: 'itemCount' }, int('8')] } } } } }),
	rule('tmp:lit', { anchors: [{ lifecycleId: 'tmp:lamp', kind: 'invariant', state: 'on', predicate: 'below', assume: { op: 'lte', args: [{ formula: 'base' }, int('9')] } }] }),
	// 沒給的值（D498 (1)）：讀到它的定義，和同一個操作的 `effect` 會不會讀到它（condition 保證有時不會）。
	{ op: 'create', kind: 'noun', alias: 'tmp:coupon', data: noun('coupon', { ...small, optional: true }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:due', data: noun('amountDue', { type: 'integer' }) },
	{ op: 'create', kind: 'operation', alias: 'tmp:pay', data: { key: 'pay', title: '付款', outcomes: [outcome('paid', 'success', { changes: ['amountDue'] }), outcome('tooSmall', 'failure')] } },
	rule('tmp:payRule', { parent: 'tmp:g', anchors: [{ operationId: 'pay', kind: 'condition', outcome: 'tooSmall', predicate: 'dueLeft' }], expression: { predicates: { dueLeft: { predicate: { op: 'gt', args: [{ noun: 'amountDue' }, int('0')] } } } } }),
	rule('tmp:payEffect', { parent: 'tmp:g', anchors: [{ operationId: 'pay', kind: 'effect', outcome: 'paid' }], expression: { effects: [{ outcome: 'paid', set: { amountDue: { op: 'sub', args: [{ noun: 'amountDue' }, { noun: 'coupon' }] } } }] } }),
	rule('tmp:couponRule', { parent: 'tmp:g', expression: { predicates: { couponSmall: { predicate: { op: 'lt', args: [{ noun: 'coupon' }, int('5')] } } } } }),
	// 性質和錨點的 `assume` 讀決策表的輸出（D542）：那張表也決定一個操作的結果，少了它的錨點就編譯不了。
	{ op: 'create', kind: 'noun', alias: 'tmp:mark', data: noun('mark', small) },
	{ op: 'create', kind: 'operation', alias: 'tmp:grade', data: { key: 'grade', title: '評分', outcomes: [outcome('graded', 'success'), outcome('weak', 'failure')] } },
	rule('tmp:marks', { parent: 'tmp:g', anchors: [{ operationId: 'grade', kind: 'condition' }], decisionTable: { key: 'markTable', inputs: ['mark'], outputs: [{ key: 'result', type: { outcome: true } }, { key: 'good', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'high', when: { mark: { gte: '5' } }, then: { result: 'graded', good: true } }, { key: 'low', when: { mark: { lte: '4' } }, then: { result: 'weak', good: false } }] } }),
	rule('tmp:goodMarks', { parent: 'tmp:g', expression: { predicates: { half: { predicate: { op: 'gte', args: [{ noun: 'mark' }, int('5')] } } }, properties: { goodIsHalf: { assume: eq({ output: 'markTable.good' }, bool(true)), holds: { predicate: 'half' } } } } }),
	rule('tmp:dim', { parent: 'tmp:g', anchors: [{ lifecycleId: 'tmp:lamp', kind: 'invariant', state: 'off', predicate: 'half', assume: eq({ output: 'markTable.good' }, bool(false)) }] }),
	rule('tmp:apart', { parent: 'tmp:g', expression: { predicates: { spareLow: { predicate: { op: 'lt', args: [{ noun: 'spare' }, int('9')] } } } } }),
]

let resources: readonly WorldResource[]
let ids: Readonly<Record<string, string>>
let subjects: Readonly<Record<string, ClaimSubject>>

beforeAll(async () => {
	const { engine } = await expressionWorkspace(cleanup)
	ids = (await write(engine, WORKSPACE)).aliases
	resources = (await indexOf(engine)).resources
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	const world = new ExpressionWorld(resources)
	const definition = (key: string): ClaimSubject => ({ kind: 'definition', id: world.resolveName(key).status === 'found' ? (world.resolveName(key) as { id: string }).id : '' })
	const property = world.propertiesOf(ids['tmp:prop']!)[0]!.id
	const formula = world.definitionsOf(ids['tmp:over']!)[0]!
	const added = world.operation(ids['tmp:op']!)!.outcomes[0]!.id
	subjects = {
		base: definition('base'),
		over: definition('over'),
		enough: definition('enough'),
		heavy: definition('heavy'),
		holdsGold: definition('holdsGold'),
		vipOrFew: definition('vipOrFew'),
		spareLow: definition('spareLow'),
		couponSmall: definition('couponSmall'),
		pays: { kind: 'effectValues', rule: ids['tmp:payEffect']!, index: 0 },
		bounded: { kind: 'definition', id: property },
		startsWithA: definition('startsWithA'),
		sameCode: definition('sameCode'),
		...Object.fromEntries(world.propertiesOf(ids['tmp:sameCode']!).map(item => [item.element.key, { kind: 'definition' as const, id: item.id }])),
		codeMutants: { kind: 'expressionMutants', rule: ids['tmp:codes']!, definitions: [world.definitionsOf(ids['tmp:codes']!)[0]!.id], vectors: [], limit: 3 },
		unrelated: { kind: 'definition', id: world.propertiesOf(ids['tmp:follow']!)[0]!.id },
		lit: { kind: 'anchor', rule: ids['tmp:lit']!, index: 0 },
		goodIsHalf: { kind: 'definition', id: world.propertiesOf(ids['tmp:goodMarks']!)[0]!.id },
		dim: { kind: 'anchor', rule: ids['tmp:dim']!, index: 0 },
		conflict: { kind: 'effect', operation: ids['tmp:op']!, outcome: added, noun: ids['tmp:count']! },
		selected: { kind: 'outcomeSelection', operation: ids['tmp:op']! },
		keeps: { kind: 'invariant', rule: ids['tmp:keeps']!, index: 0 },
		end: { kind: 'boundary', rule: ids['tmp:over']!, missing: { kind: 'domainEnd', end: { kind: 'formula', target: formula.id, bound: 'max', value: '5', path: '' } } },
		few: { kind: 'condition', rule: ids['tmp:vipRule']!, target: { op: 'lt', args: [{ noun: ids['tmp:count']! }, int('2')] } },
		mutants: { kind: 'expressionMutants', rule: ids['tmp:base']!, definitions: [world.definitionsOf(ids['tmp:base']!)[0]!.id, formula.id], vectors: [], limit: 3 },
		cells: { kind: 'tableMutants', rule: ids['tmp:level']!, vectors: [], limit: 3 },
	}
}, 30_000)

/** 拿整個 Workspace 在這裡算（沒有快取、沒有切），ID 換成和切出來的那一份一樣的；主張不存在時是 `absent`。 */
async function whole(original: readonly WorldResource[], asked: ClaimSubject): Promise<unknown> {
	const { job: { subject }, labels } = claimJob(new ExpressionWorld(original), asked)
	const of = relabeled(original, labels)
	const world = new ExpressionWorld(of)
	const lifecycles = indexLifecycleResolver(new DerivedIndex({ nodes: [], references: [], resources: of.map(item => ({ ...item, file: item.file ?? '' })), diagnostics: [], config: { contributors: [] } }))
	switch (subject.kind) {
		case 'definition': return samplePrepared(world, subject.id, () => lifecycles)
		case 'anchor': return sampleAnchor(world, subject.rule, subject.index, () => lifecycles)
		case 'effect': {
			const found = effectConflictSubjects(world, subject.operation).find(item => item.outcome === subject.outcome && item.noun === subject.noun)
			return found ? checkEffectConflict(world, found, lifecycles, 'here') : 'absent'
		}
		case 'effectValues': {
			const found = effectValueSubjects(world, subject.rule).find(item => item.effect.index === subject.index)
			return found ? checkEffectValues(world, found, lifecycles, 'here') : 'absent'
		}
		case 'outcomeSelection': {
			const found = outcomeSelectionSubject(world, subject.operation)
			return found ? checkOutcomeSelection(world, found, lifecycles, 'here') : 'absent'
		}
		case 'invariant': {
			const found = invariantSubject(world, subject.rule, subject.index)
			return found ? checkOperationInvariant(world, found, lifecycles, 'here') : 'absent'
		}
		case 'boundary': return boundarySuggestions(world, subject.rule, subject.missing)
		case 'condition': return conditionInputs(world, subject.rule, subject.target)
		case 'expressionMutants': return assessExpressions(world, subject.rule, subject.definitions, subject.vectors, subject.limit)
		case 'tableMutants': return assessTable(world, subject.rule, subject.vectors, subject.limit, lifecycles)
	}
}
const sliced = (of: readonly WorldResource[], subject: ClaimSubject) => claimInSlice(structuredClone(claimJob(new ExpressionWorld(of), subject).job))
const keysOf = (of: readonly WorldResource[]) => {
	const world = new ExpressionWorld(of)
	return Object.fromEntries(Object.entries(subjects).map(([name, subject]) => [name, claimJob(world, subject).job.key]))
}

/** 換掉一個資源的內容（或整個拿掉）。 */
function edited(alias: string, change: (data: Record<string, unknown>) => unknown): readonly WorldResource[] {
	return resources.map(item => item.id === ids[alias] ? { ...item, data: (() => { const data = structuredClone(item.data) as Record<string, unknown>; change(data); return data as JsonObject })() } : item)
}
const flagged = (alias: string) => resources.map(item => item.id === ids[alias] ? { ...item, deleted: true } : item)
/** 把內容裡的一段文字換掉（照 JSON）。 */
const swapped = (alias: string, from: string, to: string) => {
	const at = resources.find(item => item.id === ids[alias])!
	expect(JSON.stringify(at.data)).toContain(from)
	return resources.map(item => item === at ? { ...at, data: JSON.parse(JSON.stringify(at.data).replaceAll(from, to)) as JsonObject } : item)
}
const changedKeys = (after: readonly WorldResource[]) => {
	const [before, now] = [keysOf(resources), keysOf(after)]
	return Object.keys(before).filter(name => before[name] !== now[name]).sort()
}

describe('a claim computed from its slice (D499, A1)', () => {
	it('gives exactly the result of the whole Workspace, for every kind of claim', async () => {
		const results: Record<string, unknown> = {}
		for (const [name, subject] of Object.entries(subjects)) {
			results[name] = await whole(resources, subject)
			expect(results[name], name).toBeDefined()
			expect(await sliced(resources, subject), name).toEqual(results[name])
		}
		// 每一種主張都真的有內容可以比，不是全部都空的。
		expect(results.over).toMatchObject({ claims: { range: { status: 'counterexample' } } })
		expect(results.bounded).toMatchObject({ claims: { property: { status: 'counterexample' } } })
		expect(results.conflict).toMatchObject({ verdict: { status: 'counterexample' } })
		expect(results.keeps).toMatchObject({ verdict: { status: 'counterexample' } })
		expect(results.lit).toMatchObject({ verdict: { status: 'passed' } })
		expect(results.goodIsHalf).toMatchObject({ claims: { property: { status: 'proved' } } })
		expect(results.dim).toMatchObject({ verdict: { status: 'counterexample' } })
		expect(results.pays).toMatchObject({ verdict: { status: 'counterexample' } })
		expect(results.couponSmall).toMatchObject({ findings: [{ code: 'formula.value_absent' }] })
		expect(results.unrelated).toMatchObject({ claims: { property: { status: 'proved' } } })
		expect(results.wrong).toMatchObject({ claims: { property: { status: 'counterexample' } } })
		expect(results.folded).toMatchObject({ claims: { property: { status: 'sampled' } } })
		expect(results.end).toMatchObject({ suggestions: [{ reason: 'boundary' }] })
		expect(results.few).toHaveProperty('inputs')
		expect((results.mutants as { mutants: unknown[] }).mutants).toHaveLength(2)
	}, 60_000)

	it('stays the same after every ID is generated again and the order changes', async () => {
		const before = new Map(await Promise.all(Object.entries(subjects).map(async ([name, subject]) => [name, await sliced(resources, subject)] as const)))
		for (const seed of [1, 2, 3]) {
			const other = reissued(resources, seed)
			for (const [name, subject] of Object.entries(subjects)) {
				const moved = other.renew(subject)
				expect(claimJob(new ExpressionWorld(other.resources), moved).job.key, name).toBe(claimJob(new ExpressionWorld(resources), subject).job.key)
				expect(await sliced(other.resources, moved), name).toEqual(before.get(name))
			}
		}
	}, 60_000)

	it('stays the same after any single value of the Workspace changes', async () => {
		// 證明的上限調小：比對的是兩邊相同，不是證不證得出。
		setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 32 })
		const before = keysOf(resources)
		const known = new Map<string, unknown>()
		let recomputed = 0
		for (const mutated of singleChanges()) {
			const world = new ExpressionWorld(mutated)
			for (const [name, subject] of Object.entries(subjects)) {
				const { job } = claimJob(world, subject)
				const expected = await whole(mutated, subject)
				if (job.key === before[name]) {
					// 鍵沒變時結果一定沒變。
					if (!known.has(name)) known.set(name, await whole(resources, subject))
					expect(expected, name).toEqual(known.get(name))
				}
				else if (expected !== 'absent') {
					recomputed++
					expect(await claimInSlice(structuredClone(job)), name).toEqual(expected)
				}
			}
		}
		expect(recomputed).toBeGreaterThan(100)
	}, 300_000)
})

/** 每個資源的每一個值各換一次（數字、boolean、名稱、ID），加上每個資源各自拿掉一次。 */
function* singleChanges(): Generator<readonly WorldResource[]> {
	for (const target of resources) {
		yield resources.filter(item => item !== target)
		for (const path of leaves(target.data)) {
			// 只給人讀的欄位另外測（「does not change with text」）。
			if (path.some(step => ['title', 'statement', 'definition', 'summary', 'code', 'narrative'].includes(step))) continue
			const data = structuredClone(target.data) as Record<string, unknown>
			let holder: Record<string, unknown> = data
			for (const step of path.slice(0, -1)) holder = holder[step] as Record<string, unknown>
			const last = path.at(-1)!
			const value = holder[last]
			holder[last] = typeof value === 'boolean' ? !value : typeof value === 'string' && /^\d$/u.test(value) ? String((Number(value) + 3) % 10) : typeof value === 'number' ? value + 1 : `${String(value).slice(0, -1)}${String(value).endsWith('a') ? 'b' : 'a'}`
			yield resources.map(item => item === target ? { ...target, data: data as JsonObject } : item)
		}
	}
}

function leaves(value: unknown, path: readonly string[] = []): readonly (readonly string[])[] {
	if (Array.isArray(value)) return value.flatMap((item, at) => leaves(item, [...path, String(at)]))
	if (isRecord(value)) return Object.entries(value).flatMap(([name, item]) => leaves(item, [...path, name]))
	return [path]
}

describe('the cache key of a claim (D499, A2 and A3)', () => {
	const conclusions = ['conflict', 'keeps']
	it.each<readonly [string, () => readonly WorldResource[], readonly string[]]>([
		['the formula itself, and everything that reads it', () => swapped('tmp:base', '"value":"1"', '"value":"2"'), ['base', 'bounded', 'enough', 'lit', 'over', 'end', 'mutants']],
		['a formula in the middle of the chain', () => swapped('tmp:over', '"max":"5"', '"max":"6"'), ['enough', 'over', 'end', 'mutants']],
		['a noun that only a followUp names, as a field name', () => swapped('tmp:goal', '"max":"9"', '"max":"8"'), ['unrelated']],
		['a property', () => swapped('tmp:prop', '"value":"4"', '"value":"3"'), ['bounded']],
		['a noun type', () => swapped('tmp:count', '"max":"9"', '"max":"8"'), ['base', 'bounded', 'conflict', 'selected', 'enough', 'keeps', 'lit', 'over', 'vipOrFew', 'end', 'few', 'mutants', 'unrelated']],
		['the key of a noun, which the messages show', () => swapped('tmp:spare', '"spare"', '"extra"'), ['spareLow']],
		['the pattern of a text noun', () => swapped('tmp:code', '{1,3}', '{1,2}'), ['codeMutants', 'folded', 'sameCode', 'startsWithA', 'wrong']],
		['the pattern of matches in a Predicate a property reads', () => swapped('tmp:codes', 'A.*', 'B.*'), ['codeMutants', 'folded', 'sameCode', 'startsWithA', 'wrong']],
		['the letters foldCase treats as equal', () => swapped('tmp:sameCode', '"ascii"', '"unicode"'), ['folded', 'sameCode', 'wrong']],
		['the enum a set names', () => swapped('tmp:tier', '"basic"', '"plain"'), ['conflict', 'selected', 'holdsGold', 'vipOrFew', 'heavy', 'cells', 'few']],
		['the list a ref names', () => swapped('tmp:apps', '"max":"9"', '"max":"8"'), ['heavy', 'holdsGold']],
		['the decision table behind a noun that a definition computes', () => swapped('tmp:level', '"hitPolicy":"unique"', '"hitPolicy":"first"'), ['conflict', 'selected', 'vipOrFew', 'cells', 'few']],
		['the decision table whose output a property reads', () => swapped('tmp:marks', '"gte":"5"', '"gte":"6"'), ['goodIsHalf', 'dim']],
		['the outcomes that table decides', () => edited('tmp:grade', (data) => { (data.outcomes as unknown[]).pop() }), ['goodIsHalf', 'dim']],
		['the definition a noun points at', () => edited('tmp:isVip', (data) => { delete data.definedBy }), ['conflict', 'selected', 'vipOrFew', 'few']],
		['whether a noun may be left out', () => edited('tmp:coupon', (data) => { delete (data.type as Record<string, unknown>).optional }), ['couponSmall', 'pays']],
		['the condition on the outcome of an effect', () => swapped('tmp:payRule', '"value":"0"', '"value":"1"'), ['pays']],
		['the assume of an anchor', () => swapped('tmp:lit', '"value":"9"', '"value":"8"'), ['lit']],
		['the outcomes of the operation', () => edited('tmp:op', (data) => { delete (data.outcomes as Record<string, unknown>[])[0]!.events }), ['conflict', 'selected']],
		['the Lifecycle an outcome triggers', () => swapped('tmp:lamp', '"開關燈"', '"開燈"'), ['conflict', 'selected', 'lit', 'dim']],
		['the condition of another Rule on the operation', () => swapped('tmp:room', '"value":"6"', '"value":"4"'), ['conflict', 'selected']],
		['another effect on the operation', () => swapped('tmp:effect2', '"value":"2"', '"value":"1"'), ['conflict', 'selected']],
		['one Rule less on the operation', () => resources.filter(item => item.id !== ids['tmp:room']), ['conflict', 'selected']],
		['one Rule more on the operation', () => [...resources, { ...resources.find(item => item.id === ids['tmp:bumpEffect'])!, id: '01900000-0000-7000-8000-000000000001', file: 'semantic/rules/01900000-0000-7000-8000-000000000001.json' }], ['keeps']],
		['a deleted Rule', () => flagged('tmp:base'), ['base', 'bounded', 'enough', 'lit', 'over', 'end', 'mutants']],
		['the deleted Feature of the Rules', () => flagged('tmp:f'), ['base', 'bounded', 'conflict', 'selected', 'enough', 'heavy', 'holdsGold', 'keeps', 'lit', 'over', 'vipOrFew', 'cells', 'end', 'mutants', 'unrelated', 'few', 'codeMutants', 'folded', 'sameCode', 'startsWithA', 'wrong']],
	])('changes with %s', (_, change, expected) => {
		expect(changedKeys(change())).toEqual([...expected].sort())
	})

	it('does not change with text, or with content no claim reads', () => {
		for (const alias of ['tmp:base', 'tmp:room', 'tmp:keeps']) expect(changedKeys(edited(alias, (data) => { data.statement = ['換過的說明。'] })), alias).toEqual([])
		expect(changedKeys(edited('tmp:count', (data) => { data.definition = ['換過的定義。'] }))).toEqual([])
		expect(changedKeys(edited('tmp:f', (data) => { data.summary = '換過的摘要。' }))).toEqual([])
		expect(changedKeys(edited('tmp:op', (data) => { data.title = '換過的名稱' }))).toEqual([])
		// 別的操作的 effect 不影響這個操作的主張。
		expect(conclusions.filter(name => changedKeys(swapped('tmp:bumpEffect', '"value":"1"', '"value":"2"')).includes(name))).toEqual(['keeps'])
	})

	it('changes with every limit the check runs under', () => {
		const before = keysOf(resources)
		const all = Object.keys(before)
		const differ = () => { const now = keysOf(resources); return all.filter(name => now[name] !== before[name]) }
		setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 1024 })
		expect(differ()).toEqual(all)
		setCheckLimits({ lifecycleWork: 3_999_999, proofCases: 4096 })
		expect(differ()).toEqual(all)
		setCheckLimits(undefined)
		expect(differ()).toEqual([])
		setGuardLimits({ combinations: 5, work: 50_000_000 })
		expect(differ()).toEqual(all)
		setGuardLimits({ combinations: 1_048_576, work: 5 })
		expect(differ()).toEqual(all)
	})
})
