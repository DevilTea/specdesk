import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { checkChoice, choiceSubjects } from '../src/platform/semantic/choice-checks'
import { claimInSlice, clearClaimWorlds } from '../src/platform/semantic/claim-job'
import { claimsIn } from '../src/platform/semantic/claim-plan'
import { claimJob } from '../src/platform/semantic/claim-slice'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { replayClaim, replaySubject } from '../src/platform/semantic/replay'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusalOf, revisionOf, validate, write } from './support/expressions'

// 驗收依據：設計 docs/rfc/research/logic-extension.md §4.3、§17.1 排程 58、協作 84、電商 91（操作的部分）、§17.2 第 3 組的反例；11 §2、§6、§7.3、§7.4〔共識：D524〕，沿用 D360、D464、D499、D505、D515、D523。
// (1) 存成 `[{ noun, fresh? }]`，至少一個、不重複；MCP 可以簡寫成名詞。
// (2) `fresh` 和直接拿它當識別值的清單不同；看不出來的要提醒，不能默默當成沒有限制或多給限制。識別值用滿也是挑不到。
// (3) `choice` 一定要有 `predicate`。 (4) 挑不到證得出來是已知矛盾，查不完是檢查沒有完成。
// (5) `choice` 要讀到挑的名詞，每個挑的名詞要有限制；夾帶前提不能默默排除輸入。 (6) 挑的名詞不能同時是參數、會改的、回傳的，別的地方也不能讀。
// (7) 例子列寫實際挑到的值，用不到時寫 `null`。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearClaimWorlds()
	setCheckLimits(undefined)
})

type Json = Readonly<Record<string, unknown>>
const noun = (key: string, type: unknown, extra: Json = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra } } as unknown as SemanticOperation)
const field = (key: string, type: unknown) => ({ key, type })
const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }
const outcome = (key: string, extra: Json = {}) => ({ key, code: key.toUpperCase(), title: key, kind: 'success', ...extra })
const FULL = outcome('full', { kind: 'failure' })
const operation = (key: string, outcomes: readonly unknown[], params: readonly string[] = []): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, ...(params.length === 0 ? {} : { params }), outcomes } } as unknown as SemanticOperation)
const rule = (alias: string, data: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias}。`, ...data } } as unknown as SemanticOperation)
const effect = (alias: string, set: Json, key = 'done', expression: Json = {}) => rule(alias, { anchors: [{ operationId: 'go', kind: 'effect', outcome: key }], expression: { ...expression, effects: [{ outcome: key, set }] } })
const predicated = (kind: string, at: string) => (alias: string, predicate: unknown, key = at) => rule(alias, { anchors: [{ operationId: 'go', kind, outcome: key, predicate: alias.slice(4) }], expression: { predicates: { [alias.slice(4)]: { predicate } } } })
const condition = predicated('condition', 'full')
const invariant = predicated('invariant', 'done')
const choice = predicated('choice', 'done')
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const yes = (node: unknown) => ({ op: 'eq', args: [node, { literal: { type: 'boolean', value: true } }] })
const cmp = (op: string, left: unknown, right: unknown) => ({ op, args: [left, right] })
const eq = (left: unknown, right: unknown) => cmp('eq', left, right)
const plus = (left: unknown, right: unknown = int(1)) => cmp('add', left, right)
const not = (value: unknown) => ({ op: 'not', args: [value] })
const all = (...args: readonly unknown[]) => ({ op: 'all', args })
const any = (...args: readonly unknown[]) => ({ op: 'any', args })
const given = (node: unknown) => ({ op: 'isPresent', args: [node] })
const of = (name: string, key: string) => ({ field: key, of: name })
const some = (list: string, as: string, holds: unknown) => ({ op: 'exists', list, as, holds })
const every = (list: string, as: string, holds: unknown) => ({ op: 'forall', list, as, holds })
const count = (list: string) => ({ op: 'count', list })
const TEXT = { type: 'text' }

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, operations)).aliases }
}
type Space = Awaited<ReturnType<typeof workspace>>
const refused = async (operations: readonly SemanticOperation[]) => {
	const { engine } = await expressionWorkspace(cleanup)
	return refusalOf(write(engine, operations))
}
const WATCHED = /^(?:operation\.(?:choice|fresh|changes_chosen)|anchor\.(?:choice|operation_reads|effect_breaks|invariant)|effect\.|example\.)/u
/** 有關的診斷：等級（建議性的是種類）、代碼和位置。 */
const found = async ({ engine }: Space, codes: RegExp = WATCHED) => (await validate(engine)).filter(item => item.level === 'error' || codes.test(item.code)).map(item => `${item.level === 'advisory' ? item.kind : item.level} ${item.code} ${item.path}`).sort()
const only = async ({ engine }: Space, code: string): Promise<readonly ValidationDiagnostic[]> => (await validate(engine)).filter(item => item.code === code)
async function choiceOf({ engine, ids }: Space, key = 'go') {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const [subject] = choiceSubjects(world, ids[`tmp:${key}`]!)
	return (await checkChoice(world, subject!, indexLifecycleResolver(index))).verdict
}
async function invariantOf({ engine, ids }: Space, alias: string) {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	return (await checkOperationInvariant(world, invariantSubject(world, ids[alias]!, 0)!, indexLifecycleResolver(index))).verdict
}
function affectedSince(base: DerivedIndex, head: DerivedIndex): readonly string[] {
	const { nodes } = semanticDiff(base, head, PRODUCT_IMPACT_POLICY)
	return computeImpact(head, nodes.filter(node => node.affectsReferrers).map(node => node.id), PRODUCT_IMPACT_POLICY, new Set(nodes.map(node => node.id)), base).map(item => item.id)
}
async function replayed({ engine }: Space, code: string) {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const item = (await validate(engine)).find(entry => entry.code === code)!
	return replayClaim(world, replaySubject(item, world, world)!, () => indexLifecycleResolver(index))
}
const scenario = (inputs: readonly string[], expects: readonly unknown[], rows: readonly Json[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', given: [], when: ['做 {{ref:go}}'], then: ['完成'], demonstrates: ['tmp:f'], examples: { inputs, expects, rows: rows.map(row => ({ source: 'requirement', ...row })) } } } as unknown as SemanticOperation)

// ---- 排程 58：最久沒被預約的不只一人時，選哪一個都對 ----
const HOSTS = noun('hosts', { type: 'list', identity: 'name', maxItems: 3, fields: [field('name', TEXT), field('available', { type: 'boolean' }), field('last', { type: 'instant', optional: true })] })
const CHOSEN = noun('chosen', TEXT)
const ASSIGNED = noun('assigned', { type: 'text', optional: true })
const free = (as: string) => yes(of(as, 'available'))
const someFree = condition('tmp:someFree', some('hosts', 'h', free('h')))
const assign = effect('tmp:e', { assigned: { noun: 'chosen' } })
const pickedHost = (more: readonly unknown[] = []) => some('hosts', 'h', all(eq(of('h', 'name'), { noun: 'chosen' }), free('h'), ...more))
const LEAST = every('hosts', 'o', any(not(free('o')), not(given(of('h', 'last'))), all(given(of('o', 'last')), cmp('lte', of('h', 'last'), of('o', 'last')))))
const booking = (holds: unknown = pickedHost([LEAST]), extra: readonly SemanticOperation[] = [], hosts = HOSTS) => [hosts, CHOSEN, ASSIGNED, FEATURE, operation('go', [FULL, outcome('done', { changes: ['assigned'], choices: [{ noun: 'chosen' }] })]), someFree, assign, choice('tmp:next', holds), ...extra]
const host = (name: string, available: boolean, last?: string) => ({ name, available, ...(last === undefined ? {} : { last }) })

// ---- 協作 84：存新版本，最多留幾版 ----
const VERSIONS = (number: Json = {}, maxItems = 5) => noun('versions', { type: 'list', identity: 'number', maxItems, fields: [field('number', { type: 'integer', min: '1', ...number }), field('size', { type: 'integer', min: '0' })] })
const NUMBER = (type: Json = {}) => noun('newNumber', { type: 'integer', min: '1', ...type })
const add = effect('tmp:e', { versions: { edit: { add: [{ record: { number: { noun: 'newNumber' }, size: int(0) } }] } } })
const room = condition('tmp:room', cmp('lt', count('versions'), int(5)))
const newest = every('versions', 'v', cmp('gt', { noun: 'newNumber' }, of('v', 'number')))
const save = (extra: Json = {}) => operation('go', [FULL, outcome('done', { changes: ['versions'], choices: [{ noun: 'newNumber', ...extra }] })])

describe('the stored form (1), (3), (6)', () => {
	const go = (choices: unknown, extra: Json = {}, params: readonly string[] = []) => [CHOSEN, ASSIGNED, FEATURE, operation('go', [outcome('done', { choices, ...extra })], params)]

	it('takes a noun name or an object, stores objects, and reads them back with the key', async () => {
		const { engine, ids } = await workspace([CHOSEN, noun('other', TEXT), FEATURE, operation('go', [outcome('done', { choices: ['chosen', { noun: 'other', fresh: true }] })])])
		const stored = (await indexOf(engine)).resources.find(item => item.id === ids['tmp:go'])!.data as { outcomes: { choices: unknown }[] }
		expect(stored.outcomes[0]!.choices).toEqual([{ noun: ids['tmp:chosen'] }, { noun: ids['tmp:other'], fresh: true }])
		const view = (await readSemanticNodeById(engine, ids['tmp:go']!)).view!.node
		expect((view.data as unknown as { outcomes: { choices: unknown }[] }).outcomes[0]!.choices).toEqual([{ noun: { id: ids['tmp:chosen'], key: 'chosen' } }, { noun: { id: ids['tmp:other'], key: 'other' }, fresh: true }])
		// 讀回的內容原樣寫回去。
		await write(engine, [{ op: 'update', id: ids['tmp:go'], data: view.data } as never], { [ids['tmp:go']!]: await revisionOf(engine, 'operation', ids['tmp:go']!) })
		const again = (await indexOf(engine)).resources.find(item => item.id === ids['tmp:go'])!.data as { outcomes: { choices: unknown }[] }
		expect(again.outcomes[0]!.choices).toEqual(stored.outcomes[0]!.choices)
	})

	it.each([
		['an empty list', [], {}, [], 'semantic.required'],
		['the same noun twice', ['chosen', { noun: 'chosen', fresh: true }], {}, [], 'semantic.duplicate_relation'],
		['another field', [{ noun: 'chosen', from: 'hosts' }], {}, [], 'semantic.unknown_field'],
		['fresh: false', [{ noun: 'chosen', fresh: false }], {}, [], 'semantic.invalid_value'],
		['a noun that is a param', ['chosen'], {}, ['chosen'], 'semantic.operation_choice_conflict'],
		['a noun it changes', ['chosen'], { changes: ['chosen'] }, [], 'semantic.operation_choice_conflict'],
		['a noun it returns', ['chosen'], { returns: ['chosen'] }, [], 'semantic.operation_choice_conflict'],
	] as const)('refuses %s', async (_, choices, extra, params, code) => {
		const diagnostics = await refused(go(choices, extra, params))
		expect(diagnostics.map(item => item.code)).toEqual([code])
		expect(diagnostics[0]!.path).toContain('/outcomes/0/choices')
	})

	it('refuses a choice anchor without a Predicate or an outcome', async () => {
		const anchored = (anchor: Json) => refused([...go(['chosen']), rule('tmp:r', { anchors: [{ operationId: 'go', kind: 'choice', ...anchor }] })])
		expect((await anchored({ outcome: 'done' })).map(item => item.code)).toEqual(['semantic.anchor_choice_predicate'])
		expect((await anchored({})).map(item => item.code)).toContain('semantic.anchor_outcome_required')
	})

	it('does not call another order of the same choices a change', async () => {
		const nouns = [CHOSEN, noun('other', TEXT), FEATURE]
		const { engine, ids } = await workspace([...nouns, operation('go', [outcome('done', { choices: ['chosen', 'other'] })]), choice('tmp:r', eq({ noun: 'chosen' }, { noun: 'other' }))])
		const base = await indexOf(engine)
		const view = (await readSemanticNodeById(engine, ids['tmp:go']!)).view!.node
		const rewrite = async (choices: readonly unknown[]) => {
			const data = structuredClone(view.data) as unknown as { outcomes: { choices: unknown }[] }
			data.outcomes[0]!.choices = choices
			await write(engine, [{ op: 'update', id: ids['tmp:go'], data } as never], { [ids['tmp:go']!]: await revisionOf(engine, 'operation', ids['tmp:go']!) })
			return affectedSince(base, await indexOf(engine))
		}
		expect(await rewrite(['other', 'chosen'])).toEqual([])
		expect(await rewrite(['other', { noun: 'chosen', fresh: true }])).toContain(ids['tmp:r'])
	})
})

describe('what blocks the merge (5), (6)', () => {
	const go = (extra: readonly SemanticOperation[], choices: readonly unknown[] = ['chosen'], outcomes: readonly unknown[] = []) => [CHOSEN, ASSIGNED, noun('amount', { type: 'integer', min: '0', max: '9' }), FEATURE, operation('go', [FULL, outcome('done', { choices, changes: ['assigned'] }), ...outcomes], ['amount']), ...extra]
	const limit = choice('tmp:limit', eq({ noun: 'chosen' }, { literal: { type: 'text', value: 'a' } }))

	it('asks for a limit on every picked noun, and a choice that reads one', async () => {
		expect(await found(await workspace(go([])))).toEqual(['error operation.choice_unconstrained /outcomes/1/choices/0/noun'])
		expect(await found(await workspace(go([limit])))).toEqual([])
		expect(await found(await workspace(go([limit, choice('tmp:other', cmp('gt', { noun: 'amount' }, int(5)))])))).toEqual(['error anchor.choice_reads_no_choice /anchors/0/predicate'])
	})

	it('takes a limit that reads the noun through a formula', async () => {
		const through = rule('tmp:t', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'same' }], expression: { formulas: { shown: { type: TEXT, expression: { noun: 'chosen' } } }, predicates: { same: { predicate: eq({ formula: 'shown' }, { literal: { type: 'text', value: 'a' } }) } } } })
		expect(await found(await workspace(go([through])))).toEqual([])
	})

	it('does not let conditions, permissions or outcomes that do not pick it read it', async () => {
		const reads = eq({ noun: 'chosen' }, { literal: { type: 'text', value: 'a' } })
		expect(await found(await workspace(go([limit, condition('tmp:c', reads)])))).toContain('error anchor.operation_reads_chosen_noun /anchors/0/predicate')
		expect(await found(await workspace(go([limit, effect('tmp:e', { assigned: { noun: 'chosen' } })])))).toEqual([])
		const other = await found(await workspace([CHOSEN, ASSIGNED, FEATURE, operation('go', [outcome('full', { kind: 'failure', changes: ['assigned'] }), outcome('done', { choices: ['chosen'] })]), limit, effect('tmp:e', { assigned: { noun: 'chosen' } }, 'full')]))
		expect(other.filter(item => item.startsWith('error')).map(item => item.split(' ')[1])).toEqual(['effect.reads_unpicked_noun'])
	})

	it('does not let another operation change it, or a definition compute it', async () => {
		const other = await workspace([...go([limit]), operation('store', [outcome('ok', { changes: ['chosen'] })])])
		expect((await found(other)).sort()).toEqual(['error operation.changes_chosen_noun /outcomes/0/changes/0', 'error operation.changes_chosen_noun /outcomes/1/choices/0/noun'])
		expect(await found(await workspace([...go([limit]), operation('use', [outcome('ok')], ['chosen'])]))).toEqual([])
		const computed = await workspace([...go([rule('tmp:d', { expression: { formulas: { made: { type: TEXT, expression: { literal: { type: 'text', value: 'a' } } } } } }), limit]).filter(item => item !== CHOSEN), noun('chosen', TEXT, { definedBy: { formula: 'made' } })])
		expect(await found(computed)).toContain('error operation.choice_computed /outcomes/1/choices/0/noun')
	})
})

describe('fresh (2)', () => {
	it('differs from the identities of the list it is added to, and may meet a choice as well', async () => {
		const space = await workspace([VERSIONS(), NUMBER(), FEATURE, save({ fresh: true }), add, room])
		expect(await found(space)).toEqual([])
		expect(await choiceOf(space)).toEqual({ status: 'proved' })
		// 沒有 `fresh` 時加進去的識別值可能重複。
		const loose = await workspace([VERSIONS(), NUMBER(), FEATURE, save(), add, room, choice('tmp:low', cmp('gte', { noun: 'newNumber' }, int(1)))])
		expect(await found(loose)).toEqual(['knownContradiction effect.result_out_of_range /outcomes/1'])
	})

	it('cannot be picked when every identity the type allows is used up', async () => {
		const used = await workspace([VERSIONS({ max: '3' }), NUMBER({ max: '3' }), FEATURE, save({ fresh: true }), add, room])
		expect(await found(used, /^operation\.choice/u)).toEqual(['knownContradiction operation.choice_impossible /outcomes/1/choices'])
		const [item] = await only(used, 'operation.choice_impossible')
		expect((item!.sampling!.inputs![used.ids['tmp:versions']!] as { number: string }[]).map(row => row.number).sort()).toEqual(['1', '2', '3'])
		expect(await replayed(used, 'operation.choice_impossible')).toBe('broken')
		const enough = await workspace([VERSIONS({ max: '5' }), NUMBER({ max: '5' }), FEATURE, save({ fresh: true }), add, room])
		expect(await found(enough)).toEqual([])
	})

	it('keeps two fresh identities added to the same list apart', async () => {
		const both = (max: string) => workspace([VERSIONS({ max }, 4), NUMBER({ max }), noun('second', { type: 'integer', min: '1', max }), FEATURE, operation('go', [FULL, outcome('done', { changes: ['versions'], choices: [{ noun: 'newNumber', fresh: true }, { noun: 'second', fresh: true }] })]), condition('tmp:room', cmp('lte', count('versions'), int(2))),
			effect('tmp:e', { versions: { edit: { add: ['newNumber', 'second'].map(key => ({ record: { number: { noun: key }, size: int(0) } })) } } })])
		expect(await found(await both('4'))).toEqual([])
		expect(await found(await both('3'), /^operation\.choice/u)).toEqual(['knownContradiction operation.choice_impossible /outcomes/1/choices'])
	})

	it.each([
		['the identity is computed from it', { versions: { edit: { add: [{ record: { number: plus({ noun: 'newNumber' }), size: int(0) } }] } } }],
		['only an if branch is it', { versions: { edit: { add: [{ record: { number: { op: 'if', condition: cmp('gt', count('versions'), int(2)), then: { noun: 'newNumber' }, else: int(1) }, size: int(0) } }] } } }],
		['it is not an identity', { versions: { edit: { add: [{ record: { number: int(1), size: { noun: 'newNumber' } } }] } } }],
	])('says it was not compared when %s, and does not assume it differs', async (_, set) => {
		const space = await workspace([VERSIONS(), NUMBER(), FEATURE, save({ fresh: true }), effect('tmp:e', set), room])
		const items = await found(space)
		expect(items).toContain('unfinished operation.fresh_not_compared /outcomes/1/choices/0/fresh')
		// 沒有多給限制：識別值可能重複還是找得到。
		expect(items).toContain('knownContradiction effect.result_out_of_range /outcomes/1')
	})

	it('knows a formula that only passes it on', async () => {
		const passed = effect('tmp:e', { versions: { edit: { add: [{ record: { number: { formula: 'same' }, size: int(0) } }] } } }, 'done', { formulas: { same: { type: { type: 'integer', min: '1' }, expression: { noun: 'newNumber' } } } })
		expect(await found(await workspace([VERSIONS(), NUMBER(), FEATURE, save({ fresh: true }), passed, room]))).toEqual([])
	})

	it.each([['optional', { type: 'integer', min: '1', optional: true }], ['an enum', { type: 'enum', values: ['A', 'B'] }], ['a decimal', { type: 'decimal', scale: 1 }]])('takes only a text or integer that always has a value: %s', async (_, type) => {
		expect(await found(await workspace([noun('newNumber', type), VERSIONS(), FEATURE, operation('go', [outcome('done', { choices: [{ noun: 'newNumber', fresh: true }] })])]), /^operation\.fresh_type/u)).toEqual(['error operation.fresh_type /outcomes/0/choices/0/fresh'])
	})
})

describe('nothing to pick (4)', () => {
	it('finds inputs that select the outcome and leave no value, replays them, and is proved once a condition rules them out', async () => {
		const open = await workspace([...booking().filter(item => item !== someFree)])
		expect(await found(open)).toEqual(['knownContradiction operation.choice_impossible /outcomes/1/choices'])
		const [item] = await only(open, 'operation.choice_impossible')
		expect(item).toMatchObject({ level: 'advisory', node: open.ids['tmp:go'], target: open.ids['tmp:chosen'], sampling: { claim: 'choice' } })
		expect(item!.message).toContain('no value of chosen meets its limits')
		expect(await replayed(open, 'operation.choice_impossible')).toBe('broken')
		const guarded = await workspace(booking())
		expect(await found(guarded)).toEqual([])
		expect(await choiceOf(guarded)).toEqual({ status: 'proved' })
	})

	it('is not proved on a list without maxItems, and says nothing when every try found a value', async () => {
		const unbounded = noun('hosts', { type: 'list', identity: 'name', fields: [field('name', TEXT), field('available', { type: 'boolean' }), field('last', { type: 'instant', optional: true })] })
		const space = await workspace(booking(undefined, [], unbounded))
		expect(await choiceOf(space)).toMatchObject({ status: 'sampled' })
		expect(await found(space)).toEqual([])
	}, 20_000)

	it.each([['equals', eq({ noun: 'newNumber' }, int(7))], ['does not differ from', not(cmp('neq', { noun: 'newNumber' }, int(7)))]])('does not miss a value between the numbers it is compared with: %s', async (_, seven) => {
		const space = await workspace([NUMBER(), VERSIONS(), FEATURE, operation('go', [outcome('done', { choices: ['newNumber'] })]), choice('tmp:r', all(cmp('gt', { noun: 'newNumber' }, int(3)), cmp('lt', { noun: 'newNumber' }, int(10)), seven))])
		expect(await found(space, /^operation\.choice_impossible/u)).toEqual([])
		const none = await workspace([NUMBER(), VERSIONS(), FEATURE, operation('go', [outcome('done', { choices: ['newNumber'] })]), choice('tmp:r', all(cmp('gt', { noun: 'newNumber' }, int(3)), cmp('lt', { noun: 'newNumber' }, int(4))))])
		expect(await found(none)).toEqual(['knownContradiction operation.choice_impossible /outcomes/0/choices'])
	})

	it('knows that a value above, below or unlike everything it is compared with may conform', async () => {
		const other = noun('other', TEXT)
		const picks = (key: string, extra: readonly SemanticOperation[], holds: unknown) => workspace([...extra, FEATURE, operation('go', [outcome('done', { choices: [key] })]), choice('tmp:r', holds)])
		// 等於藏在 `not` 裡，看不出候選，要靠比過的值以外的那一個。
		expect(await found(await picks('chosen', [CHOSEN, other], not(any(eq({ noun: 'chosen' }, { noun: 'other' }), eq({ noun: 'chosen' }, { literal: { type: 'text', value: 'a' } })))), /^operation\.choice_impossible/u)).toEqual([])
		expect(await found(await picks('newNumber', [NUMBER(), noun('amount', { type: 'integer', min: '0' })], not(cmp('lte', { noun: 'newNumber' }, plus({ noun: 'amount' }, { noun: 'amount' })))), /^operation\.choice_impossible/u)).toEqual([])
	})

	it('says so when it cannot tell', async () => {
		// 挑的是一筆 record：別的輸入上該挑什麼還寫不出來。
		const pair = noun('pair', { type: 'record', fields: [field('a', { type: 'integer', min: '0' }), field('b', { type: 'integer', min: '0' })] })
		const space = await workspace([pair, noun('amount', { type: 'integer', min: '0' }), FEATURE, operation('go', [outcome('done', { choices: ['pair'] })], ['amount']), choice('tmp:r', eq({ op: 'add', args: [{ noun: 'pair', follow: ['a'] }, { noun: 'pair', follow: ['b'] }] }, { noun: 'amount' }))])
		expect(await found(space)).toEqual(['checkIncomplete operation.choice_check_incomplete /outcomes/0/choices'])
	})
})

describe('what the proofs assume (5)', () => {
	const AMOUNT = noun('amount', { type: 'integer', min: '0', max: '9' })
	const TOTAL = noun('total', { type: 'integer', min: '0', max: '9' })
	/** 操作把 `total` 改成 `amount`，所以「超過 5」要靠前提。 */
	const store = effect('tmp:t', { total: { noun: 'amount' } })
	const over = cmp('gt', { noun: 'total' }, int(5))
	const withAmount = (operations: readonly SemanticOperation[]) => [AMOUNT, TOTAL, ...operations.map(item => 'alias' in item && item.alias === 'tmp:go' ? operation('go', [FULL, outcome('done', { changes: ['assigned', 'total'], choices: ['chosen'] })], ['amount']) : item), store]
	const large = invariant('tmp:large', all(over, some('hosts', 'h', eq(of('h', 'name'), { op: 'coalesce', args: [{ noun: 'assigned' }, { literal: { type: 'text', value: '' } }] }))))

	it('holds for every pick that conforms: the assigned host is free', async () => {
		const booked = invariant('tmp:booked', some('hosts', 'h', all(eq(of('h', 'name'), { op: 'coalesce', args: [{ noun: 'assigned' }, { literal: { type: 'text', value: '' } }] }), free('h'))))
		const space = await workspace(booking(pickedHost(), [booked]))
		expect(await found(space)).toEqual([])
		expect(await invariantOf(space, 'tmp:booked')).toEqual({ status: 'proved' })
		// 少寫「有空」：有一種挑法不成立。
		const careless = await workspace(booking(some('hosts', 'h', eq(of('h', 'name'), { noun: 'chosen' })), [booked]))
		expect(await found(careless)).toEqual(['knownContradiction anchor.effect_breaks_invariant /anchors/0'])
	})

	it('reports a condition smuggled into the choice, and does not call what depends on it proved', async () => {
		const space = await workspace(withAmount(booking(all(pickedHost(), cmp('gt', { noun: 'amount' }, int(5))), [large])))
		const [impossible] = await only(space, 'operation.choice_impossible')
		expect(impossible).toMatchObject({ kind: 'knownContradiction', path: '/outcomes/1/choices' })
		expect(Number(impossible!.sampling!.inputs![space.ids['tmp:amount']!])).toBeLessThanOrEqual(5)
		// 「金額大於 5」只因為限制才成立：不能是已證明。
		expect(await invariantOf(space, 'tmp:large')).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('no value conforms (reported as operation.choice_impossible)') })
		expect(await found(space)).toEqual(['checkIncomplete anchor.invariant_proof_incomplete /anchors/0', 'knownContradiction operation.choice_impossible /outcomes/1/choices'])
	})

	it('says that the premise is open when whether there is a pick was not settled', async () => {
		const pair = noun('pair', { type: 'record', fields: [field('a', { type: 'integer', min: '0' }), field('b', { type: 'integer', min: '0' })] })
		const limit = all(eq({ op: 'add', args: [{ noun: 'pair', follow: ['a'] }, { noun: 'pair', follow: ['b'] }] }, { noun: 'amount' }), cmp('gt', { noun: 'amount' }, int(5)))
		const space = await workspace([pair, AMOUNT, TOTAL, noun('kept', { type: 'integer', min: '0' }), FEATURE, operation('go', [outcome('done', { choices: ['pair'], changes: ['kept', 'total'] })], ['amount']), store, effect('tmp:e', { kept: { noun: 'pair', follow: ['a'] } }), choice('tmp:r', limit), invariant('tmp:large', all(over, cmp('gte', { noun: 'kept' }, int(0))))])
		expect(await invariantOf(space, 'tmp:large')).toMatchObject({ status: 'incomplete', reason: expect.stringMatching(/choice_check_incomplete|choice_impossible/u) })
	})

	it('does not let a choice speak for a claim that reads nothing picked', async () => {
		const space = await workspace(withAmount(booking(all(pickedHost(), cmp('gt', { noun: 'amount' }, int(5))), [invariant('tmp:large', over)])))
		expect((await invariantOf(space, 'tmp:large')).status).toBe('counterexample')
	})

	it('does not ask another operation about the refs of what this one picks (D519, D520)', async () => {
		const ID = { type: 'integer', min: '1', max: '9' }
		const users = noun('users', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', ID)] })
		const team = noun('team', { type: 'set', maxItems: 2, of: { type: 'ref', list: 'tmp:users' } })
		const remove = rule('tmp:remove', { anchors: [{ operationId: 'leave', kind: 'effect', outcome: 'gone' }], expression: { effects: [{ outcome: 'gone', set: { users: { edit: { remove: { as: 'x', where: eq(of('x', 'id'), { noun: 'wanted' }) } } } } }] } })
		const leaving = (more: readonly SemanticOperation[]) => workspace([users, team, noun('wanted', ID), FEATURE, ...more, operation('leave', [outcome('gone', { changes: ['users'] })], ['wanted']), remove])
		const picks = await leaving([operation('go', [outcome('done', { choices: ['team'] })]), choice('tmp:r', some('users', 'u', cmp('contains', { noun: 'team' }, of('u', 'id'))))])
		expect(await found(picks, /^effect\./u)).toEqual([])
		// 對照：存著的同一種資料，移除使用者之後還指到他。
		const stores = await leaving([operation('go', [outcome('done', { changes: ['team'] })])])
		expect(await found(stores, /^effect\.ref/u)).toEqual(['knownContradiction effect.ref_target_missing /outcomes/0'])
	})

	it('takes a picked value as one of this call: a counterexample is a contradiction, unless stored data is read too (D525)', async () => {
		const small = cmp('lte', { noun: 'newNumber' }, int(5))
		// 條件讀存著的清單，不影響。
		const pick = (holds: unknown) => workspace([VERSIONS(), NUMBER({ max: '9' }), noun('limit', { type: 'integer', min: '0', max: '9' }), FEATURE, operation('go', [FULL, outcome('done', { choices: ['newNumber'] })]), room, choice('tmp:r', cmp('gte', { noun: 'newNumber' }, int(2))), invariant('tmp:i', holds)])
		expect(await found(await pick(small))).toEqual(['knownContradiction anchor.effect_breaks_invariant /anchors/0'])
		const stored = await pick(cmp('lte', { noun: 'newNumber' }, { noun: 'limit' }))
		expect(await invariantOf(stored, 'tmp:i')).toMatchObject({ status: 'incomplete', settled: true, reason: expect.stringContaining('the Predicate reads newNumber, which the operation picks and') })
		expect(await found(stored)).toEqual(['checkIncomplete anchor.invariant_proof_incomplete /anchors/0'])
	})

	it('does not prove an invariant that reads a noun only another outcome picks', async () => {
		const space = await workspace([...booking(), invariant('tmp:other', eq({ noun: 'chosen' }, { noun: 'chosen' }), 'full')])
		expect(await invariantOf(space, 'tmp:other')).toMatchObject({ status: 'skipped' })
	})
})

describe('scheduling 58, collaboration 84 and commerce 91', () => {
	const expects = [{ outcome: true }, { after: 'assigned' }]
	const Ann = host('Ann', true)
	const rows = [
		{ title: '兩人都沒被預約過，選 Ann', values: { hosts: [Ann, host('Bo', true), host('Cy', true, '2026-01-01T00:00:00Z')], chosen: 'Ann', assigned: null }, expect: { 'outcome': 'done', 'after.assigned': 'Ann' } },
		{ title: '選 Bo 也對', values: { hosts: [Ann, host('Bo', true)], chosen: 'Bo', assigned: null }, expect: { 'outcome': 'done', 'after.assigned': 'Bo' } },
		{ title: '沒有人有空', values: { hosts: [host('Ann', false)], chosen: null, assigned: null }, expect: { 'outcome': 'full', 'after.assigned': null } },
	]
	const table = (extra: readonly Json[], hosts: readonly SemanticOperation[] = booking()) => workspace([...hosts, scenario(['hosts', 'chosen', 'assigned'], expects, extra)])

	it('58: either host that ties is right, and a host booked later is not (7)', async () => {
		expect(await found(await table(rows))).toEqual([])
		const wrong = await table([...rows, { title: '選了後來才被預約的', values: { hosts: [Ann, host('Cy', true, '2026-01-01T00:00:00Z')], chosen: 'Cy', assigned: null }, expect: { 'outcome': 'done', 'after.assigned': 'Cy' } }])
		const [item] = await only(wrong, 'example.mismatch')
		expect(item!.path).toMatch(/^\/examples\/rows\/3\/values\//u)
		expect(item!.message).toContain('whose Predicate next is false for this row')
		expect(item!.example).toMatchObject({ layer: 'operation', rule: wrong.ids['tmp:next'] })
	})

	it('58: a rule that lets any free host be picked accepts the wrong host', async () => {
		// §17.2：寫成「可以選任何有空的人」時，選到後來才被預約的人也收：例子列看得出規則寫鬆了。
		const loose = await table([{ values: { hosts: [Ann, host('Cy', true, '2026-01-01T00:00:00Z')], chosen: 'Cy', assigned: null }, expect: { 'outcome': 'done', 'after.assigned': 'Cy' } }], booking(pickedHost()))
		expect(await found(loose)).toEqual([])
	})

	it('null is for rows whose outcome does not pick it (7)', async () => {
		const mismatches = async (row: Json) => (await only(await table([row]), 'example.mismatch')).map(item => item.message)
		expect(await mismatches({ values: { hosts: [host('Ann', false)], chosen: 'Ann', assigned: null }, expect: { outcome: 'full' } })).toEqual([expect.stringContaining('full, which does not pick chosen; write null')])
		expect(await mismatches({ values: { hosts: [Ann], chosen: null, assigned: null }, expect: { outcome: 'done' } })).toEqual([expect.stringContaining('done, which picks chosen; write the value it picks')])
	})

	it('asks for the column when an outcome picks a noun that is not one', async () => {
		const space = await workspace([...booking(), scenario(['hosts'], [{ outcome: true }], [{ values: { hosts: [Ann] }, expect: { outcome: 'done' } }, { values: { hosts: [host('Ann', false)] }, expect: { outcome: 'full' } }])])
		const items = (await validate(space.engine)).filter(item => item.code.startsWith('example.'))
		expect(items.map(item => [item.kind, item.code, item.path])).toEqual([['unfinished', 'example.not_evaluable', '/examples/inputs']])
		expect(items[0]!.message).toContain('One row gives an outcome that picks chosen')
	})

	/** 留下來的舊版本：不含要新增的這一版。 */
	const keep = (limit: unknown) => ({ formulas: { kept: { type: { noun: 'versions' }, expression: { op: 'collect', list: 'versions', as: 'v', orderBy: [{ by: of('v', 'number'), direction: 'desc' }], limit } } } })
	const LIMIT = noun('versionLimit', { type: 'integer', min: '1', max: '3' })
	const versionRules = (limit: unknown) => [VERSIONS({}, 4), NUMBER(), LIMIT, FEATURE, operation('go', [outcome('done', { changes: ['versions'], choices: [{ noun: 'newNumber' }] })]), choice('tmp:newest', newest),
		effect('tmp:e', { versions: { edit: { remove: { as: 'old', where: not(some({ formula: 'kept' } as never, 'k', eq(of('k', 'number'), of('old', 'number')))) }, add: [{ record: { number: { noun: 'newNumber' }, size: int(0) } }] } } }, 'done', keep(limit)),
		invariant('tmp:within', cmp('lte', count('versions'), { noun: 'versionLimit' }))]

	it('84: a new version number above all others can always be picked, and the versions stay within the limit', async () => {
		const right = await workspace(versionRules({ op: 'sub', args: [{ noun: 'versionLimit' }, int(1)] }))
		expect(await choiceOf(right)).toEqual({ status: 'proved' })
		expect((await found(right)).filter(item => !item.startsWith('checkIncomplete'))).toEqual([])
		// §17.2：先檢查上限再新增，實際留下的比上限多一版。
		const wrong = await workspace(versionRules({ noun: 'versionLimit' }))
		expect(await found(wrong)).toContain('knownContradiction anchor.effect_breaks_invariant /anchors/0')
	})

	it('84: the number runs out when its type has a largest value', async () => {
		const space = await workspace([VERSIONS({ max: '9' }), NUMBER({ max: '9' }), FEATURE, save(), add, room, choice('tmp:newest', newest)])
		const [item] = await only(space, 'operation.choice_impossible')
		expect(JSON.stringify(item!.sampling!.inputs)).toContain('"number":"9"')
	})

	it('91: a fresh refund id is never one that exists, and a row that reuses one is a mismatch', async () => {
		const REFUNDS = noun('refunds', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('amount', { type: 'integer', min: '0' })] })
		const base = [REFUNDS, noun('refundId', TEXT), noun('amount', { type: 'integer', min: '0' }), FEATURE, operation('go', [FULL, outcome('done', { changes: ['refunds'], choices: [{ noun: 'refundId', fresh: true }] })], ['amount']), condition('tmp:positive', cmp('gt', { noun: 'amount' }, int(0))), effect('tmp:e', { refunds: { edit: { add: [{ record: { id: { noun: 'refundId' }, amount: { noun: 'amount' } } }] } } })]
		const table = (chosen: string | null, outcome = 'done', amount = '5') => workspace([...base, scenario(['refunds', 'refundId', 'amount'], [{ outcome: true }, { after: 'refunds' }], [{ values: { refunds: [{ id: 'r1', amount: '3' }], refundId: chosen, amount }, expect: { outcome, 'after.refunds': [{ id: 'r1', amount: '3' }, ...(outcome === 'done' ? [{ id: chosen, amount }] : [])] } }])])
		const right = await table('r2')
		expect(await found(right)).toEqual([])
		expect(await choiceOf(right)).toEqual({ status: 'proved' })
		expect(await found(await table(null, 'full', '0'))).toEqual([])
		const again = (await only(await table('r1'), 'example.mismatch')).map(item => item.message)
		expect(again).toEqual([expect.stringContaining('which refunds already has as its id')])
	})
})

describe('the same answer everywhere', () => {
	const invariantRule = invariant('tmp:booked', some('hosts', 'h', eq(of('h', 'name'), { op: 'coalesce', args: [{ noun: 'assigned' }, { literal: { type: 'text', value: '' } }] })))
	const open = () => workspace(booking(undefined, [invariantRule]).filter(item => item !== someFree))

	it('is the same when only some resources are validated, and in the slice of every claim', async () => {
		const { engine } = await open()
		const full = await validate(engine)
		const index = await indexOf(engine)
		for (const file of new Set(index.resources.map(item => item.file))) {
			clearFocusedCache()
			expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full.filter(item => item.file === file))
		}
		const world = indexWorld(index)
		const subjects = claimsIn(world).map(item => item.subject)
		expect(subjects.filter(item => item.kind === 'choice').length).toBe(1)
		for (const subject of subjects) {
			if (subject.kind !== 'choice') continue
			expect(await claimInSlice(structuredClone(claimJob(world, subject)))).toEqual(await checkChoice(world, choiceSubjects(world, subject.operation)[0]!, indexLifecycleResolver(index)))
		}
	})

	it('counts as a claim, and says when it is over the limit', async () => {
		const { engine } = await open()
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, claims: 0 })
		clearDerivedIndexCache()
		expect((await validateDerivedIndex(await indexOf(engine))).filter(item => item.code.startsWith('operation.choice')).map(item => [item.code, item.sampling?.budgetExhausted])).toEqual([['operation.choice_check_incomplete', true]])
	})

	it('blocks the handoff of a Feature that only reaches the operation', async () => {
		const { engine, ids } = await workspace([...booking().filter(item => item !== someFree), { op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } }, { ...invariantRule, data: { ...(invariantRule as unknown as { data: Json }).data, parent: 'tmp:g' } } as never])
		const context = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:g']!, gitCommit: 'commit-1', threads: async () => [] })
		expect(context.readiness.blocking.map(item => [item.finding.code, item.finding.node])).toContainEqual(['operation.choice_impossible', ids['tmp:go']])
	})

	it('affects the effect and invariant Rules of the outcome when a choice Rule changes', async () => {
		const { engine, ids } = await workspace(booking(undefined, [invariantRule]))
		const base = await indexOf(engine)
		const view = (await readSemanticNodeById(engine, ids['tmp:next']!)).view!.node
		const data = structuredClone(view.data) as unknown as { expression: { predicates: Record<string, unknown> } }
		data.expression.predicates.next = { ...(data.expression.predicates.next as object), predicate: pickedHost() }
		await write(engine, [{ op: 'update', id: ids['tmp:next'], data } as never], { [ids['tmp:next']!]: await revisionOf(engine, 'rule', ids['tmp:next']!) })
		const changed = await indexOf(engine)
		expect(affectedSince(base, changed)).toEqual(expect.arrayContaining([ids['tmp:e'], ids['tmp:booked']]))
		// 只拿掉錨點也算：限制沒有了。
		const rest = Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'anchors'))
		await write(engine, [{ op: 'update', id: ids['tmp:next'], data: rest } as never], { [ids['tmp:next']!]: await revisionOf(engine, 'rule', ids['tmp:next']!) })
		expect(affectedSince(changed, await indexOf(engine))).toEqual(expect.arrayContaining([ids['tmp:e'], ids['tmp:booked']]))
	})
})
