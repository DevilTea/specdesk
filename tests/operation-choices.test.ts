import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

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
import { setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { claimJob } from '../src/platform/semantic/claim-slice'
import { computeCoverage, OPERATION_INVARIANT_PICKS_ASSUMPTION } from '../src/platform/semantic/coverage'
import { operationValue } from '../src/platform/semantic/expression-impact'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { replayClaim, replaySubject } from '../src/platform/semantic/replay'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { keyViewOf } from './support/lifecycle-elements'
import { expressionWorkspace, indexOf, refusalOf, revisionOf, useSlicedClaims, validate, write } from './support/expressions'

// 驗收依據：設計 docs/rfc/research/logic-extension.md §4.3、§17.1 排程 58、協作 84、電商 91（操作的部分）、§17.2 第 3 組的反例；11 §2、§6、§7.3、§7.4〔共識：D524〕，沿用 D360、D464、D499、D505、D515、D523。
// (1) 存成 `[{ noun, fresh? }]`，至少一個、不重複；MCP 可以簡寫成名詞。
// (2) `fresh` 和直接拿它當識別值的清單不同；看不出來的要提醒，不能默默當成沒有限制或多給限制。識別值用滿也是挑不到。
// (3) `choice` 一定要有 `predicate`。 (4) 挑不到證得出來是已知矛盾，查不完是檢查沒有完成。
// (5) `choice` 要讀到挑的名詞，每個挑的名詞要有限制；夾帶前提不能默默排除輸入。 (6) 挑的名詞不能同時是參數、會改的、回傳的，別的地方也不能讀。
// (7) 例子列寫實際挑到的值，用不到時寫 `null`。

const OF_CHOICES = /^operation\.(?:choice|fresh)/u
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
const LAMP = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	return { engine, root, ids: (await write(engine, operations)).aliases }
}
type Space = Awaited<ReturnType<typeof workspace>>
/** 每個檔案各自驗證（寫入時的回應），答案和整個 Workspace 的一樣。 */
async function sameFocused({ engine }: Space) {
	const full = await validate(engine)
	for (const file of new Set((await indexOf(engine)).resources.map(item => item.file))) {
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file])), file).toEqual(full.filter(item => item.file === file))
	}
}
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

	it('looks for the conflict in every outcome, names the noun, and says how to fix that kind of conflict (6)', async () => {
		const conflict = async (outcomes: readonly unknown[], params: readonly string[] = [], at = 0) => {
			const diagnostics = await refused([CHOSEN, FEATURE, operation('go', outcomes, params)])
			expect(diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.operation_choice_conflict', `/operations/2/data/outcomes/${at}/choices/0/noun`]])
			expect(diagnostics[0]!.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/u)
			return diagnostics[0]!.message
		}
		const picks = outcome('done', { choices: ['chosen'] })
		expect(await conflict([outcome('full', { kind: 'failure', changes: ['chosen'] }), picks], [], 1)).toMatch(/pick chosen, which is also in the changes of full.*copy it into the stored one/u)
		expect(await conflict([outcome('full', { kind: 'failure', returns: ['chosen'] }), picks], [], 1)).toMatch(/pick chosen, which is also in the returns of full.*copy it into the returned one/u)
		const param = await conflict([picks], ['chosen'])
		expect(param).toMatch(/pick chosen, which is also a param.*if the caller gives the value, take it out of the choices/u)
		expect(param).not.toContain('stored one')
		// 已經存在的名詞：一邊用名稱、一邊用 ID。
		const { engine, ids } = await workspace([CHOSEN, FEATURE])
		const [mixed] = await refusalOf(write(engine, [operation('go', [outcome('done', { choices: [ids['tmp:chosen']] })], ['chosen'])]))
		expect(mixed).toMatchObject({ code: 'semantic.operation_choice_conflict', message: expect.stringContaining('pick chosen, which is also a param') })
	})

	it('says that choices name nouns when the name is not one', async () => {
		const [unknown] = await refused([FEATURE, operation('go', [outcome('done', { choices: [{ noun: 'chosn' }] })])])
		expect(unknown).toMatchObject({ code: 'semantic.ref_key_unresolved', path: '/operations/1/data/outcomes/0/choices/0/noun', message: expect.stringContaining('an outcome\'s choices name nouns') })
	})

	it('counts the choices as part of what the operation means', async () => {
		const read = async (choices: readonly unknown[]) => {
			const { engine, ids } = await workspace([CHOSEN, FEATURE, operation('go', [outcome('done')])])
			const base = await indexOf(engine)
			const view = (await readSemanticNodeById(engine, ids['tmp:go']!)).view!.node
			const data = structuredClone(view.data) as unknown as { outcomes: { choices?: unknown }[] }
			if (choices.length > 0) data.outcomes[0]!.choices = choices
			else (data as unknown as { title: string }).title = 'x'
			await write(engine, [{ op: 'update', id: ids['tmp:go'], data } as never], { [ids['tmp:go']!]: await revisionOf(engine, 'operation', ids['tmp:go']!) })
			return operationValue(base, ids['tmp:go']!) === operationValue(await indexOf(engine), ids['tmp:go']!)
		}
		expect(await read([])).toBe(true)
		expect(await read(['chosen'])).toBe(false)
	})

	it.each([
		['not a list', 'x'], ['an empty list', []], ['not an object', [null]], ['only the ID', ['ID']], ['a noun that is not an ID', [{ noun: 3 }]], ['fresh: false', [{ noun: 'ID', fresh: false }]], ['the same noun twice', [{ noun: 'ID' }, { noun: 'ID' }]],
	])('reports choices edited by hand that are %s, and still validates the rest', async (_, choices) => {
		const space = await workspace([...booking(pickedHost(), [invariant('tmp:i', given({ noun: 'assigned' }))]), scenario(['hosts', 'chosen'], [{ outcome: true }], [{ values: { hosts: [host('Ann', true)], chosen: 'Ann' }, expect: { outcome: 'done' } }])])
		const file = join(space.root, 'semantic', 'operations', `${space.ids['tmp:go']}.json`)
		const data = JSON.parse(await readFile(file, 'utf8')) as { outcomes: { choices: unknown }[] }
		data.outcomes[1]!.choices = JSON.parse(JSON.stringify(choices).replaceAll('"ID"', JSON.stringify(space.ids['tmp:chosen'])))
		await writeFile(file, JSON.stringify(data))
		clearDerivedIndexCache()
		const items = await validate(space.engine)
		expect(items.filter(item => item.level === 'error' && item.file === `semantic/operations/${space.ids['tmp:go']}.json` && item.path.startsWith('/outcomes/1/choices')).length).toBeGreaterThan(0)
		// 讀不懂挑了什麼，就不說證明成立，也不報推測出來的矛盾。
		expect(items.filter(item => (item as { kind?: string }).kind === 'knownContradiction')).toEqual([])
		if (typeof choices === 'string' || choices.some(item => item === null || typeof item === 'string' || typeof (item as { noun: unknown }).noun !== 'string')) expect(await invariantOf(space, 'tmp:i')).toMatchObject({ status: 'skipped' })
	})

	it('does not ask what a picked noun changes to when it is also in the changes by hand (D530)', async () => {
		const space = await workspace(booking())
		const file = join(space.root, 'semantic', 'operations', `${space.ids['tmp:go']}.json`)
		const data = JSON.parse(await readFile(file, 'utf8')) as { outcomes: { changes: string[] }[] }
		data.outcomes[1]!.changes.push(space.ids['tmp:chosen']!)
		await writeFile(file, JSON.stringify(data))
		clearDerivedIndexCache()
		const items = await validate(space.engine)
		expect(items.filter(item => item.level === 'error').map(item => item.code)).toEqual(['semantic.operation_choice_conflict'])
		expect(items.filter(item => item.code === 'operation.change_not_computed')).toEqual([])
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

	it('does not let a choice read what only another outcome picks, or what the operation returns', async () => {
		const two = [CHOSEN, noun('second', TEXT), noun('receipt', TEXT), FEATURE]
		const same = (other: string) => choice('tmp:limit', eq({ noun: 'chosen' }, { noun: other }))
		const other = await workspace([...two, operation('go', [outcome('full', { kind: 'failure', choices: ['second'] }), outcome('done', { choices: ['chosen'] })]), same('second'), choice('tmp:s', eq({ noun: 'second' }, { literal: { type: 'text', value: 'a' } }), 'full')])
		expect(await found(other)).toEqual(['checkIncomplete operation.choice_check_incomplete /outcomes/1/choices', 'error anchor.operation_reads_chosen_noun /anchors/0/predicate'])
		const returned = await workspace([...two, operation('go', [outcome('done', { choices: ['chosen'], returns: ['receipt'] })]), same('receipt'), effect('tmp:e', { receipt: { noun: 'chosen' } })])
		expect(await found(returned)).toEqual(['checkIncomplete effect.result_check_incomplete /outcomes/0', 'checkIncomplete operation.choice_check_incomplete /outcomes/0/choices', 'error anchor.operation_reads_returned_noun /anchors/0/predicate'])
	})

	it('lets a choice read the state before the operation of a Lifecycle it triggers, and not of one it creates', async () => {
		const lamp = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP } as unknown as SemanticOperation
		const on = choice('tmp:limit', any({ state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }, eq({ noun: 'chosen' }, { literal: { type: 'text', value: 'a' } })))
		const lit = (extra: Json) => workspace([lamp, CHOSEN, FEATURE, operation('go', [FULL, outcome('done', { choices: ['chosen'], ...extra })]), on])
		const triggers = await lit({ events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'full' }] })
		expect(await found(triggers)).toEqual([])
		expect(await choiceOf(triggers)).toEqual({ status: 'proved' })
		expect((await found(await lit({ creates: 'tmp:lamp' }))).filter(item => item.startsWith('error'))).toEqual(['error anchor.operation_reads_created_state /anchors/0/predicate'])
	})

	it('does not let an invariant read what only another outcome picks, also through a definition', async () => {
		const space = await workspace([...booking(), invariant('tmp:other', eq({ noun: 'chosen' }, { noun: 'chosen' }), 'full')])
		// 已經報了讀不到，不再報沒有查（D530）。
		expect((await validate(space.engine)).filter(item => item.node === space.ids['tmp:other'] && item.kind !== 'information').map(item => item.code)).toEqual(['anchor.operation_reads_chosen_noun'])
		expect(await found(space)).toEqual(['error anchor.operation_reads_chosen_noun /anchors/0/predicate'])
		const [item] = await only(space, 'anchor.operation_reads_chosen_noun')
		expect(item).toMatchObject({ node: space.ids['tmp:other'], target: space.ids['tmp:chosen'], message: expect.stringContaining('This invariant of the outcome full reads chosen, which the system picks only in the outcome done') })
		const shown = rule('tmp:shown', { expression: { formulas: { shown: { type: TEXT, expression: { noun: 'chosen' } } } } })
		const through = await workspace([...booking(), shown, noun('label', TEXT, { definedBy: { formula: 'shown' } }), invariant('tmp:other', eq({ noun: 'label' }, { noun: 'label' }), 'full')])
		expect((await only(through, 'anchor.operation_reads_chosen_noun')).map(item => item.message)).toEqual([expect.stringContaining('reads label, which is computed from chosen')])
		// 挑它的結果可以讀。
		expect(await found(await workspace([...booking(), invariant('tmp:own', eq({ noun: 'chosen' }, { noun: 'chosen' }))]))).toEqual([])
	})

	describe('a noun only another operation picks has no value here (D528)', () => {
		const TEXT_A = { literal: { type: 'text', value: 'a' } }
		const on = (kind: string, outcomeKey: string, holds: unknown = eq({ noun: 'chosen' }, TEXT_A)) => rule('tmp:reader', { anchors: [{ operationId: 'use', kind, outcome: outcomeKey, predicate: 'reader' }], expression: { predicates: { reader: { predicate: holds } } } })
		const use = (extra: Json = {}, params: readonly string[] = []) => operation('use', [FULL, outcome('ok', { changes: ['assigned'], ...extra })], params)
		const copies = rule('tmp:reader', { anchors: [{ operationId: 'use', kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: { assigned: { noun: 'chosen' } } }] } })
		const reader = async (reads: SemanticOperation, using: SemanticOperation = use(), more: readonly SemanticOperation[] = []) => {
			const space = await workspace([CHOSEN, ASSIGNED, FEATURE, operation('go', [outcome('done', { choices: ['chosen'] })]), limit, using, reads, ...more])
			await sameFocused(space)
			return space
		}
		const errors = async (space: Space) => (await found(space)).filter(item => item.startsWith('error'))
		const other = noun('own', TEXT)
		const picksOwn = use({ choices: ['own'] })

		it.each([
			['a condition', on('condition', 'full'), use(), [], 'anchor.operation_reads_unsourced_noun /anchors/0/predicate'],
			['a permission', on('permission', 'full'), use(), [], 'anchor.operation_reads_unsourced_noun /anchors/0/predicate'],
			['an invariant', on('invariant', 'ok'), use(), [], 'anchor.operation_reads_unsourced_noun /anchors/0/predicate'],
			['a choice', on('choice', 'ok', eq({ noun: 'own' }, { noun: 'chosen' })), picksOwn, [other], 'anchor.operation_reads_unsourced_noun /anchors/0/predicate'],
			['an effect', copies, use(), [], 'effect.reads_unsourced_noun /expression/effects/0/set/'],
		] as const)('is an error when %s reads it', async (_, reads, using, more, where) => {
			const space = await reader(reads, using, more)
			expect(await errors(space)).toEqual([expect.stringContaining(where)])
			const [item] = (await validate(space.engine)).filter(entry => entry.level === 'error')
			expect(item).toMatchObject({ node: space.ids['tmp:reader'], target: space.ids['tmp:chosen'], message: expect.stringMatching(/reads chosen, which only the operation go lets the system pick.*in the operation use/u) })
		})

		it('follows definitions, formulas and a table that decides the outcome', async () => {
			const shown = rule('tmp:shown', { expression: { formulas: { shown: { type: TEXT, expression: { noun: 'chosen' } } } } })
			const label = noun('label', TEXT, { definedBy: { formula: 'shown' } })
			const through = await reader(on('invariant', 'ok', eq({ noun: 'label' }, TEXT_A)), use(), [shown, label])
			expect((await only(through, 'anchor.operation_reads_unsourced_noun')).map(item => item.message)).toEqual([expect.stringContaining('reads label, which is computed from chosen')])
			expect(await errors(await reader(on('condition', 'full', eq({ formula: 'shown' }, TEXT_A)), use(), [shown]))).toEqual(['error anchor.operation_reads_unsourced_noun /anchors/0/predicate'])
		})

		it.each([
			['a param', use({}, ['chosen']), []],
			['picked here too', use({ choices: [{ noun: 'chosen' }] }), [rule('tmp:again', { anchors: [{ operationId: 'use', kind: 'choice', outcome: 'ok', predicate: 'again' }], expression: { predicates: { again: { predicate: eq({ noun: 'chosen' }, TEXT_A) } } } })]],
			['returned here', use({ returns: ['chosen'] }), [rule('tmp:gives', { anchors: [{ operationId: 'use', kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: { chosen: TEXT_A } }] } })]],
		] as const)('is fine when the noun is %s', async (_, using, more) => {
			expect(await errors(await reader(on('invariant', 'ok'), using, more))).toEqual([])
		})

		it('does not add to the error about a noun that a definition computes', async () => {
			// 讀它的地方照定義算，不必有來源。
			const fixed = rule('tmp:fixed', { expression: { formulas: { fixed: { type: TEXT, expression: TEXT_A } } } })
			const space = await workspace([noun('chosen', TEXT, { definedBy: { formula: 'fixed' } }), fixed, ASSIGNED, FEATURE, operation('go', [outcome('done', { choices: ['chosen'] })]), limit, use(), on('condition', 'full')])
			expect(await errors(space)).toEqual(['error operation.choice_computed /outcomes/0/choices/0/noun'])
		})

		it('does not add to the error about a noun that is stored somewhere', async () => {
			// 有操作把它列在 `changes`：那裡已經報了，讀它的地方有存著的值。
			const space = await reader(on('condition', 'full'), use(), [operation('store', [outcome('stored', { changes: ['chosen'] })])])
			expect(await errors(space)).toEqual(['error operation.changes_chosen_noun /outcomes/0/changes/0', 'error operation.changes_chosen_noun /outcomes/0/choices/0/noun'])
		})

		it('is not proof in the coverage', async () => {
			const row = scenario(['chosen'], [{ outcome: true }], [{ values: { chosen: 'a' }, expect: { outcome: 'ok' } }]) as unknown as { data: Json }
			const space = await reader(on('invariant', 'ok', eq({ noun: 'chosen' }, { noun: 'chosen' })), use(), [{ ...row, data: { ...row.data, when: ['做 {{ref:use}}'], demonstrates: ['tmp:reader'] } } as never])
			expect((await invariantOf(space, 'tmp:reader')).status).toBe('proved')
			const coverage = await computeCoverage(await indexOf(space.engine))
			expect(coverage.rows.find(item => item.nodeId === space.ids['tmp:reader'])!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level)).toEqual(['examples'])
		})
	})

	it.each(['go', 'use'])('does not count a proof of the operation %s about a noun that is picked and also computed by a definition (D523 (2), D528)', async (reads) => {
		const A = { literal: { type: 'text', value: 'a' } }
		const fixed = rule('tmp:fixed', { expression: { formulas: { fixed: { type: TEXT, expression: A } } } })
		const label = rule('tmp:shown', { expression: { formulas: { shown: { type: TEXT, expression: { noun: 'chosen' } } } } })
		const levels = async (definedBy: Json, picks: boolean, read: string) => {
			const row = scenario(['assigned'], [{ outcome: true }], [{ values: { assigned: 'z' }, expect: { outcome: 'ok' } }]) as unknown as { data: Json }
			const space = await workspace([
				noun('chosen', TEXT, definedBy), noun('label', TEXT, { definedBy: { formula: 'shown' } }), noun('own', TEXT), fixed, label, ASSIGNED, FEATURE,
				operation('go', [outcome('ok', { changes: ['assigned'], ...(picks ? { choices: ['chosen'] } : {}) })]), operation('use', [outcome('ok', { changes: ['assigned'] })]),
				rule('tmp:reader', { anchors: [{ operationId: reads, kind: 'invariant', outcome: 'ok', predicate: 'reader' }], expression: { predicates: { reader: { predicate: eq({ noun: read }, { noun: read }) } } } }),
				{ ...row, data: { ...row.data, when: [`做 {{ref:${reads}}}`], demonstrates: ['tmp:reader'] } } as never,
			])
			const coverage = await computeCoverage(await indexOf(space.engine))
			return coverage.rows.find(item => item.nodeId === space.ids['tmp:reader'])!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level)
		}
		const computed = { definedBy: { formula: 'fixed' } }
		// 沒有操作挑它：照定義算，證明算數。
		expect(await levels(computed, false, 'chosen')).toEqual(['proved'])
		expect(await levels(computed, true, 'chosen')).toEqual(['examples'])
		// 經過另一個名詞的定義讀到也一樣。
		expect(await levels(computed, true, 'label')).toEqual(['examples'])
	})

	it.each(['go', 'use'])('nor a proof of the operation %s that reads such a noun through an effect or a condition of that outcome (D577)', async (reads) => {
		const A = { literal: { type: 'text', value: 'a' } }
		const levels = async (picks: boolean, by: 'effect' | 'condition' | 'otherOutcome') => {
			const row = scenario(['assigned'], [{ outcome: true }], [{ values: { assigned: 'a' }, expect: { outcome: 'ok' } }]) as unknown as { data: Json }
			const at = by === 'otherOutcome' ? 'no' : 'ok'
			const sets = (outcome: string, value: Json) => rule(`tmp:sets-${outcome}`, { anchors: [{ operationId: reads, kind: 'effect', outcome }], expression: { effects: [{ outcome, set: { assigned: value } }] } })
			const outcomes = (extra: Json = {}) => [outcome('ok', { changes: ['assigned'], ...extra }), outcome('no', { kind: 'failure', changes: ['assigned'] })]
			const space = await workspace([
				noun('chosen', TEXT, { definedBy: { formula: 'fixed' } }), noun('own', TEXT), rule('tmp:fixed', { expression: { formulas: { fixed: { type: TEXT, expression: A } } } }), ASSIGNED, FEATURE,
				operation('go', outcomes(picks ? { choices: ['chosen'] } : {})), operation('use', outcomes()),
				...(by === 'condition' ? [sets('ok', A), rule('tmp:when', { anchors: [{ operationId: reads, kind: 'condition', outcome: 'no', predicate: 'when' }], expression: { predicates: { when: { predicate: eq({ noun: 'chosen' }, A) } } } })] : [sets(at, { noun: 'chosen' }), ...(at === 'no' ? [sets('ok', A)] : [])]),
				rule('tmp:reader', { anchors: [{ operationId: reads, kind: 'invariant', outcome: 'ok', predicate: 'reader' }], expression: { predicates: { reader: { predicate: eq({ noun: 'assigned' }, A) } } } }),
				{ ...row, data: { ...row.data, when: [`做 {{ref:${reads}}}`], demonstrates: ['tmp:reader'] } } as never,
			])
			const coverage = await computeCoverage(await indexOf(space.engine))
			return coverage.rows.find(item => item.nodeId === space.ids['tmp:reader'])!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level)
		}
		expect(await levels(false, 'effect')).toEqual(['proved'])
		expect(await levels(true, 'effect')).toEqual(['examples'])
		expect(await levels(false, 'condition')).toEqual(['proved'])
		expect(await levels(true, 'condition')).toEqual(['examples'])
		// 只有別的結果的 `effect` 讀到：和這個結果的結論無關。
		expect(await levels(true, 'otherOutcome')).toEqual(['proved'])
	})

	it.each(['effect', 'predicate'])('still drops the evidence when there is a counterexample beside such a noun, read by the %s (D355 (3), D577)', async (by) => {
		const INTEGER = { type: 'integer' }
		const int = (value: string) => ({ literal: { type: 'integer', value } })
		const evidence = async (picks: boolean) => {
			const read = by === 'effect' ? 'stored' : 'chosen'
			const row = scenario(['stored', 'n', 'q'], [{ outcome: true }], [{ values: { stored: '1', n: '1', q: '1' }, expect: { outcome: 'ok' } }]) as unknown as { data: Json }
			const space = await workspace([
				noun('chosen', INTEGER, { definedBy: { formula: 'one' } }), noun('stored', INTEGER), noun('n', INTEGER), noun('q', INTEGER), FEATURE,
				rule('tmp:one', { expression: { formulas: { one: { type: INTEGER, expression: int('1') } } } }),
				operation('go', [outcome('ok', { changes: ['stored', 'n'], ...(picks ? { choices: ['chosen'] } : {}) })], ['q']),
				rule('tmp:sets', { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: { stored: by === 'effect' ? { noun: 'chosen' } : int('1'), n: { noun: 'q' } } }] } }),
				rule('tmp:reader', { anchors: [{ operationId: 'go', kind: 'invariant', outcome: 'ok', predicate: 'reader' }], expression: { predicates: { reader: { predicate: all(eq({ noun: read }, int('1')), cmp('lte', { noun: 'n' }, int('5'))) } } } }),
				{ ...row, data: { ...row.data, demonstrates: ['tmp:reader'] } } as never,
			])
			const index = await indexOf(space.engine)
			const node = space.ids['tmp:reader']
			return [
				(await validateDerivedIndex(index)).some(item => item.node === node && item.code === 'anchor.effect_breaks_invariant'),
				(await computeCoverage(index)).rows.find(item => item.nodeId === node)!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level),
			]
		}
		// `q` 可以大於 5：有反例，挑不挑都不是依據。
		expect(await evidence(false)).toEqual([true, []])
		expect(await evidence(true)).toEqual([true, []])
	})

	it.each([false, true])('drops the evidence when the premise never holds beside such a noun that an effect reads, as validate reports (D579 (4), picked: %s)', async (picks) => {
		const INTEGER = { type: 'integer' }
		const int = (value: string) => ({ literal: { type: 'integer', value } })
		// n 不到 5 才選得到 ok，所以操作前「n 至少 5」永遠不成立；從 4 開始的那一列之後是 5，列上成立。
		const row = scenario(['n'], [{ outcome: true }], [{ values: { n: '4' }, expect: { outcome: 'ok' } }]) as unknown as { data: Json }
		const space = await workspace([
			noun('chosen', INTEGER, { definedBy: { formula: 'one' } }), noun('n', INTEGER), FEATURE,
			rule('tmp:one', { expression: { formulas: { one: { type: INTEGER, expression: int('1') } } } }),
			operation('go', [outcome('ok', { changes: ['n'], ...(picks ? { choices: ['chosen'] } : {}) }), outcome('no', { kind: 'failure' })]),
			rule('tmp:when', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'no', predicate: 'when' }], expression: { predicates: { when: { predicate: cmp('lte', { noun: 'n' }, int('4')) } } } }),
			rule('tmp:sets', { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: { n: { op: 'add', args: [{ noun: 'n' }, { noun: 'chosen' }] } } }] } }),
			rule('tmp:reader', { anchors: [{ operationId: 'go', kind: 'invariant', outcome: 'ok', predicate: 'reader' }], expression: { predicates: { reader: { predicate: cmp('gte', { noun: 'n' }, int('5')) } } } }),
			{ ...row, data: { ...row.data, demonstrates: ['tmp:reader'] } } as never,
		])
		const index = await indexOf(space.engine)
		const node = space.ids['tmp:reader']
		expect((await validateDerivedIndex(index)).some(item => item.node === node && item.code === 'anchor.invariant_vacuous')).toBe(true)
		const coverage = await computeCoverage(index)
		// 有落在範圍裡的列，不是因為範圍是空的。
		expect(coverage.findings.filter(item => item.nodeId === node).map(item => item.code)).not.toContain('anchor.invariant_examples_empty')
		expect(coverage.rows.find(item => item.nodeId === node)!.evidence.filter(item => item.kind === 'invariant_anchor')).toEqual([])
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
		// 看不出來的是哪一份清單。
		if (_ !== 'it is not an identity') expect((await only(space, 'operation.fresh_not_compared')).map(item => item.target)).toEqual([space.ids['tmp:versions']])
		// 沒有多給限制：識別值可能重複還是找得到。
		expect(items).toContain('knownContradiction effect.result_out_of_range /outcomes/1')
	})

	it.each<[string, Json, Json]>([
		['a formula replaces the whole list', { versions: { formula: 'rebuilt' } }, { formulas: { rebuilt: { type: { noun: 'versions' }, expression: { op: 'collect', list: 'versions', as: 'v', of: { record: { number: plus(of('v', 'number'), { noun: 'newNumber' }), size: of('v', 'size') } } } } } }],
		['the identity of an item is changed to it', { versions: { edit: { change: { as: 'v', where: eq(of('v', 'number'), int(1)), set: { number: { noun: 'newNumber' } } } } } }, {}],
		['another added item computes its identity from it', { versions: { edit: { add: [{ record: { number: { noun: 'newNumber' }, size: int(0) } }, { record: { number: plus({ noun: 'newNumber' }), size: int(0) } }] } } }, {}],
	])('says which list it could not compare it with when %s', async (_, set, expression) => {
		const space = await workspace([VERSIONS(), NUMBER(), FEATURE, save({ fresh: true }), effect('tmp:e', set, 'done', expression), condition('tmp:room', cmp('lt', count('versions'), int(4)))])
		expect((await validate(space.engine)).filter(item => item.level === 'error')).toEqual([])
		expect((await only(space, 'operation.fresh_not_compared')).map(item => item.target)).toEqual([space.ids['tmp:versions']])
	})

	it('says so when the identity has a type it cannot be compared with', async () => {
		const space = await workspace([VERSIONS(), noun('newNumber', TEXT), FEATURE, save({ fresh: true }), add, room])
		expect((await only(space, 'operation.fresh_not_compared')).map(item => [item.target, item.message.includes('have another type')])).toEqual([[space.ids['tmp:versions'], true]])
	})

	it('knows a formula that only passes it on', async () => {
		const passed = effect('tmp:e', { versions: { edit: { add: [{ record: { number: { formula: 'same' }, size: int(0) } }] } } }, 'done', { formulas: { same: { type: { type: 'integer', min: '1' }, expression: { noun: 'newNumber' } } } })
		expect(await found(await workspace([VERSIONS(), NUMBER(), FEATURE, save({ fresh: true }), passed, room]))).toEqual([])
	})

	it.each([['optional', { type: 'integer', min: '1', optional: true }], ['an optional enum', { type: 'enum', values: ['A', 'B'], optional: true }], ['a decimal', { type: 'decimal', scale: 1 }]])('takes only a text, integer, enum or boolean that always has a value: %s', async (_, type) => {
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

	const Q = (max = '4') => noun('q', { type: 'integer', min: '1', max })
	const HALF = { literal: { type: 'decimal', value: '0.5' } }
	const times = (left: unknown, right: unknown) => cmp('mul', left, right)
	/** 挑 `pick`、存進 `kept`；`holds` 是限制。 */
	const picking = (type: Json, holds: unknown, extra: readonly SemanticOperation[], more: readonly SemanticOperation[] = [], params: readonly string[] = ['q']) => workspace([...extra, noun('pick', type), ...(type.type === 'enum' ? [] : [noun('kept', type), effect('tmp:e', { kept: { noun: 'pick' } })]), FEATURE, operation('go', [FULL, outcome('done', { ...(type.type === 'enum' ? {} : { changes: ['kept'] }), choices: ['pick'] })], params), choice('tmp:r', holds), ...more])
	const IMPOSSIBLE = 'knownContradiction operation.choice_impossible /outcomes/1/choices'
	const UNSETTLED = 'checkIncomplete operation.choice_check_incomplete /outcomes/1/choices'

	const ONE_PLACE = { type: 'decimal', scale: 1, min: '0', max: '99' }

	it.each<[string, Json, unknown, SemanticOperation]>([
		['half of an integer is not always an integer', { type: 'integer', min: '0', max: '9' }, times({ noun: 'q' }, HALF), Q()],
		['a quarter takes two places', ONE_PLACE, times({ noun: 'q' }, { literal: { type: 'decimal', value: '0.25' } }), Q()],
		['one more than a value with two places', ONE_PLACE, plus({ noun: 'q' }), noun('q', { type: 'decimal', scale: 2, min: '1', max: '4' })],
		['a noun with more places', ONE_PLACE, { noun: 'q' }, noun('q', { type: 'decimal', scale: 2, min: '1', max: '4' })],
		['above the range', { type: 'integer', min: '0', max: '3' }, plus({ noun: 'q' }), Q()],
		['below the range', { type: 'integer', min: '3', max: '9' }, plus({ noun: 'q' }), Q()],
	])('does not take a computed value that is not a value of the type for a pick: %s', async (_, type, value, input) => {
		// invariant 排除了挑不到的那些輸入：不能靠它說成已證明。
		const space = await picking(type, eq({ noun: 'pick' }, value), [input], [invariant('tmp:same', eq({ noun: 'kept' }, value))])
		expect(await found(space, OF_CHOICES)).toEqual([IMPOSSIBLE])
		expect(await replayed(space, 'operation.choice_impossible')).toBe('broken')
		expect(await invariantOf(space, 'tmp:same')).toMatchObject({ status: 'incomplete' })
	})

	it('does not take a product of two values with one place for a pick with one place', async () => {
		// 一位小數乘一位小數是兩位：1.1 × 1.1 = 1.21。
		const tenths = (key: string) => noun(key, { type: 'decimal', scale: 1, min: '1', max: '1.3' })
		const product = times({ noun: 'a' }, { noun: 'b' })
		const space = await picking(ONE_PLACE, eq({ noun: 'pick' }, product), [tenths('a'), tenths('b')], [], ['a', 'b'])
		// 兩個名詞相乘，證明還問不出來「沒有」：只到檢查沒有完成，不能說成每次都挑得到。
		expect(await found(space, OF_CHOICES)).toEqual([UNSETTLED])
	})

	it('does not call it proved from one input when the limits also read a decision table', async () => {
		// 挑的是 record，推廣不了；限制另外讀表的輸出，換一組輸入就挑不到。表的輸入只有條件讀，限制自己看不出來還讀了輸入。
		const pair = noun('pick', { type: 'record', fields: [field('a', { type: 'integer', min: '0', max: '3' })] })
		const table = rule('tmp:table', { decisionTable: { key: 'grade', inputs: [{ noun: 'q' }], outputs: [{ key: 'open', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'low', when: { q: { lte: '2' } }, then: { open: true } }, { key: 'high', when: {}, then: { open: false } }] } })
		const limits = all(cmp('gt', { noun: 'pick', follow: ['a'] }, int(0)), eq({ output: 'grade.open' }, { literal: { type: 'boolean', value: true } }))
		const space = await workspace([Q(), pair, table, FEATURE, operation('go', [FULL, outcome('done', { choices: ['pick'] })], ['q']), rule('tmp:not', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'full', predicate: 'not3' }], expression: { predicates: { not3: { predicate: not(eq({ noun: 'q' }, int(3))) } } } }), choice('tmp:limit', limits)])
		expect(await choiceOf(space)).toMatchObject({ status: 'incomplete' })
	})

	it('says to read the output of a table through a noun when it cannot tell, and can tell then', async () => {
		const table = rule('tmp:table', { decisionTable: { key: 'grade', inputs: [{ noun: 'q' }], outputs: [{ key: 'least', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'first', rules: [{ key: 'low', when: { q: { lte: '2' } }, then: { least: '3' } }, { key: 'high', when: {}, then: { least: '5' } }] } })
		const asked = async (read: unknown, max: string, more: readonly SemanticOperation[] = []) => {
			const space = await workspace([Q(), noun('pick', { type: 'integer', min: '0', max }), table, ...more, FEATURE, operation('go', [FULL, outcome('done', { choices: ['pick'] })], ['q']), choice('tmp:limit', all(cmp('gte', { noun: 'pick' }, read), cmp('lte', { noun: 'pick' }, read)))])
			return choiceOf(space)
		}
		const least = noun('least', { type: 'integer', min: '0', max: '9' }, { definedBy: { output: 'grade.least' } })
		for (const max of ['9', '4']) {
			expect(await asked({ output: 'grade.least' }, max)).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('read the output through a noun whose definedBy is that output') })
			expect(await asked({ noun: 'least' }, max, [least])).toMatchObject({ status: max === '9' ? 'proved' : 'counterexample' })
		}
	})

	it('names the state of a Lifecycle in its messages, not what it is compiled to', async () => {
		const lamp = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP } as unknown as SemanticOperation
		const isOn = { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }
		const size = { type: 'integer', min: '0', max: '9' }
		const space = await workspace([lamp, noun('pick', size), noun('kept', size), FEATURE, operation('go', [FULL, outcome('done', { choices: ['pick'], changes: ['kept'] })]), effect('tmp:e', { kept: { noun: 'pick' } }),
			choice('tmp:limit', all(isOn, cmp('gt', { noun: 'pick' }, int(0)))), invariant('tmp:when', any(isOn, eq({ noun: 'kept' }, int(0))))])
		const [impossible] = await only(space, 'operation.choice_impossible')
		expect(impossible!.message).toContain('for {"state of lamp":"off"}')
		// 診斷的輸入照舊是重放用的寫法。
		expect(Object.keys(impossible!.sampling!.inputs!)).toEqual([expect.stringContaining('lifecycleState')])
		const free = await workspace([lamp, noun('pick', size), noun('kept', size), FEATURE, operation('go', [FULL, outcome('done', { choices: ['pick'], changes: ['kept'] })]), effect('tmp:e', { kept: { noun: 'pick' } }),
			choice('tmp:limit', cmp('gt', { noun: 'pick' }, int(0))), invariant('tmp:when', any(isOn, eq({ noun: 'kept' }, int(0))))])
		const [broken] = await only(free, 'anchor.effect_breaks_invariant')
		expect(broken!.message).toContain('"state of lamp":"off"')
		for (const item of [...await validate(space.engine), ...await validate(free.engine)]) expect(item.message).not.toMatch(/lifecycleState|x[0-9a-f]{32}/u)
	})

	it.each<[string, Json, unknown, SemanticOperation]>([
		['twice an integer', { type: 'integer', min: '0', max: '9' }, times({ noun: 'q' }, int(2)), Q()],
		['half of an integer with one place', ONE_PLACE, times({ noun: 'q' }, HALF), Q()],
		['rounded', { type: 'integer', min: '0', max: '9' }, { op: 'round', arg: times({ noun: 'q' }, HALF), scale: 0, rounding: 'up' }, Q()],
	])('takes one that is: %s', async (_, type, value, input) => {
		expect(await choiceOf(await picking(type, eq({ noun: 'pick' }, value), [input]))).toEqual({ status: 'proved' })
	})

	it('does not count inputs where the value it equals cannot be computed as ones with a pick', async () => {
		// q 是 0 時除不出來：符不符合限制不知道，不是挑不到，也不是挑得到。
		const divided = { op: 'div', args: [int(6), { noun: 'q' }], scale: 1, rounding: 'down' }
		expect(await found(await picking({ type: 'integer', min: '0', max: '9' }, eq({ noun: 'pick' }, divided), [noun('q', { type: 'integer', min: '0', max: '3' })]), OF_CHOICES)).toEqual([UNSETTLED])
		// 先找到挑得到的輸入，再來才輪到除不出來的那一個。
		const later = { op: 'div', args: [int(6), cmp('sub', int(3), { noun: 'q' })], scale: 1, rounding: 'down' }
		expect(await found(await picking({ type: 'integer', min: '0', max: '9' }, eq({ noun: 'pick' }, later), [Q('3')]), OF_CHOICES)).toEqual([UNSETTLED])
		expect(await found(await picking({ type: 'integer', min: '0', max: '9' }, cmp('gte', { noun: 'pick' }, divided), [noun('q', { type: 'integer', min: '0', max: '3' })]), OF_CHOICES)).toEqual([UNSETTLED])
	})

	it('tries every value of a small type when the proof cannot tell', async () => {
		const both = [Q('3'), noun('w', { type: 'integer', min: '1', max: '3' })]
		const product = times({ noun: 'q' }, { noun: 'w' })
		const small = { type: 'integer', min: '0', max: '3' }
		expect(await found(await picking(small, eq(product, plus({ noun: 'pick' }, int(4))), both, [], ['q', 'w']), OF_CHOICES)).toEqual([IMPOSSIBLE])
		const undefinedAtOne = { op: 'div', args: [product, cmp('sub', { noun: 'q' }, int(1))], scale: 0, rounding: 'down' }
		expect(await found(await picking(small, eq(undefinedAtOne, plus({ noun: 'pick' }, int(20))), [noun('q', { type: 'integer', min: '1', max: '1' }), both[1]!], [], ['q', 'w']), OF_CHOICES)).toEqual([UNSETTLED])
	})

	it.each<[string, Json, string]>([
		['longer than it may be', { type: 'text', maxLength: 2 }, IMPOSSIBLE],
		['not of its pattern', { type: 'text', pattern: '[a-z]+' }, IMPOSSIBLE],
		// 長度超過樣式問得出來的上限：問不出來，也不能當成挑得到。
		['longer than can be asked', { type: 'text', maxLength: 200 }, UNSETTLED],
	])('does not take another text for a pick when it may be %s', async (_, type, expected) => {
		expect(await found(await picking(type, eq({ noun: 'pick' }, { noun: 'q' }), [noun('q', TEXT)]), OF_CHOICES)).toEqual([expected])
	})

	it('takes a text that always fits', async () => {
		expect(await choiceOf(await picking({ type: 'text', maxLength: 5 }, eq({ noun: 'pick' }, { noun: 'q' }), [noun('q', { type: 'text', maxLength: 5 })]))).toEqual({ status: 'proved' })
		expect(await choiceOf(await picking({ type: 'text', maxLength: 200, pattern: 'a.*' }, eq({ noun: 'pick' }, { literal: { type: 'text', value: 'abc' } }), [Q()]))).toEqual({ status: 'proved' })
	})

	it.each<[string, Json]>([['a value', { type: 'integer', min: '1', max: '3' }], ['a ref', { type: 'ref', list: 'users' }]])('does not leave out inputs whose items lack the field it takes %s from', async (_, type) => {
		const users = noun('users', { type: 'list', identity: 'id', maxItems: 2, fields: [field('id', { type: 'integer', min: '1', max: '3' })] })
		const slots = noun('slots', { type: 'list', identity: 'id', maxItems: 2, fields: [field('id', { type: 'integer', min: '1', max: '3' }), field('kind', { type: 'enum', values: ['A', 'B'] }), field('slot', { ...type, onlyIf: { kind: ['A'] } })] })
		const typed = some('slots', 's', all(eq(of('s', 'kind'), { literal: { type: 'enum', value: 'A' } }), eq(of('s', 'slot'), { noun: 'pick' })))
		expect(await found(await picking({ type: 'integer', min: '1', max: '3' }, all(cmp('gte', { noun: 'pick' }, int(1)), typed), [users, slots], [condition('tmp:any', cmp('gt', count('slots'), int(0)))], []), OF_CHOICES)).toEqual([IMPOSSIBLE])
	})

	it('compares enum values that are written out (2)', async () => {
		const TIER = { type: 'enum', values: ['A', 'B'] }
		const VIP = noun('q', { type: 'boolean' })
		const is = (value: string) => eq({ noun: 'pick' }, { literal: { type: 'enum', value } })
		const vip = yes({ noun: 'q' })
		const amongAB = { op: 'in', args: [{ noun: 'pick' }, ['A', 'B'].map(value => ({ literal: { type: 'enum', value } }))] }
		expect(await choiceOf(await picking(TIER, any(all(vip, is('A')), all(not(vip), is('B'))), [VIP]))).toEqual({ status: 'proved' })
		expect(await choiceOf(await picking(TIER, any(cmp('neq', { noun: 'pick' }, { literal: { type: 'enum', value: 'A' } }), vip), [VIP]))).toEqual({ status: 'proved' })
		expect(await choiceOf(await picking({ type: 'enum', values: ['A', 'B', 'C'] }, any(all(vip, amongAB), all(not(vip), not(amongAB))), [VIP]))).toEqual({ status: 'proved' })
		const never = await picking(TIER, all(vip, is('A')), [VIP])
		expect(await found(never, OF_CHOICES)).toEqual([IMPOSSIBLE])
	})

	it('does not call it sampled when only the inputs it looked for were tried (3)', async () => {
		// 每一組都要挑別的值，看不出規律：試過的那幾組不算樣本。
		const space = await picking({ type: 'text', maxLength: 200 }, eq({ noun: 'pick' }, { noun: 'q' }), [noun('q', { type: 'text', pattern: '[a-z]{3}' })], [invariant('tmp:same', eq({ noun: 'kept' }, { noun: 'q' }))])
		const [item] = await only(space, 'operation.choice_check_incomplete')
		expect(item!.message).toContain('kept turning up')
		expect(await invariantOf(space, 'tmp:same')).toMatchObject({ status: 'incomplete' })
	})

	it('does not call it sampled when too few samples select the outcome (3)', async () => {
		// 證不出來（兩個名詞相乘），選到這個結果的輸入又只找得到幾種（D526）。
		const square = (node: unknown) => cmp('mul', node, node)
		const [q, w] = [{ noun: 'q' }, { noun: 'w' }]
		const few = condition('tmp:few', all(eq(cmp('mul', q, w), int(0)), cmp('lt', square(q), int(4)), cmp('lt', square(w), int(4))))
		const wide = [Q('100000'), ...['w', 'z'].map(key => noun(key, { type: 'integer', min: '0', max: '100000' }))]
		const rare = await picking({ type: 'integer', min: '0', max: '3' }, all(eq(square({ noun: 'pick' }), cmp('mul', q, w)), cmp('lte', { noun: 'pick' }, q)), wide, [few, invariant('tmp:below', all(cmp('lte', { noun: 'kept' }, q), cmp('gte', { noun: 'z' }, int(0))))])
		// 檢查到的都挑得到，只是太少：判斷新造成的矛盾時算查完了（D529）。用到限制才成立的主張也一樣（它另外讀 `z`，自己的樣本夠多）。
		expect(await only(rare, 'operation.choice_check_incomplete')).toEqual([expect.objectContaining({ kind: 'checkIncomplete', path: '/outcomes/1/choices', sampling: { claim: 'choice', settled: true }, message: expect.stringMatching(/only \d different valid inputs? .* at least 10 are needed/u) as unknown })])
		expect(await invariantOf(rare, 'tmp:below')).toMatchObject({ status: 'incomplete', settled: true, reason: expect.stringContaining('whether some value always conforms was not settled, so inputs') as unknown })
		// 清單沒有上限、要比大小：也證不出來，但符合的輸入找得到夠多種。
		const hosts = noun('hosts', { type: 'list', identity: 'name', fields: [field('name', TEXT), field('load', { type: 'integer', min: '0' })] })
		const least = some('hosts', 'h', all(eq(of('h', 'name'), { noun: 'pick' }), every('hosts', 'o', cmp('lte', of('h', 'load'), of('o', 'load')))))
		const usual = condition('tmp:usual', cmp('gt', count('hosts'), int(0)))
		expect(await choiceOf(await picking(TEXT, least, [hosts, Q('3')], [usual]))).toMatchObject({ status: 'sampled' })
	}, 20_000)

	it('finds the empty list when the list has no maxItems (6)', async () => {
		const hosts = noun('hosts', { type: 'list', identity: 'name', fields: [field('name', { type: 'integer', min: '1' }), field('available', { type: 'boolean' })] })
		const taken = some('hosts', 'h', all(eq(of('h', 'name'), { noun: 'second' }), free('h')))
		const picks = (...holds: readonly unknown[]) => workspace([hosts, noun('first', { type: 'integer', min: '1' }), noun('second', { type: 'integer', min: '1' }), FEATURE, operation('go', [outcome('done', { choices: ['first', 'second'] })]), choice('tmp:r', all(...holds)), choice('tmp:s', cmp('gte', { noun: 'first' }, int(1)))])
		const space = await picks(cmp('lt', { noun: 'first' }, { noun: 'second' }), taken)
		expect(await only(space, 'operation.choice_impossible')).toMatchObject([{ sampling: { inputs: { [space.ids['tmp:hosts']!]: [] } } }])
	})

	it('says it holds for every input when no input is read (6)', async () => {
		const none = await picking({ type: 'integer', min: '0', max: '9' }, cmp('gt', { noun: 'pick' }, int(9)), [], [], [])
		expect((await only(none, 'operation.choice_impossible'))[0]!.message).toContain('whatever the inputs are')
		// 限制不讀輸入：找得到一個就是每一組都有。
		const pair = noun('pair', { type: 'record', fields: [field('a', { type: 'integer', min: '0' }), field('b', { type: 'integer', min: '0' })] })
		const sum = eq({ op: 'add', args: [{ noun: 'pair', follow: ['a'] }, { noun: 'pair', follow: ['b'] }] }, int(5))
		expect(await choiceOf(await workspace([pair, Q(), FEATURE, operation('go', [FULL, outcome('done', { choices: ['pair'] })], ['q']), condition('tmp:c', eq({ noun: 'q' }, int(1))), choice('tmp:r', sum)]))).toEqual({ status: 'proved' })
	})

	it('does not take a value that conforms for one output of a table as one for all of them', async () => {
		// q 是 3 時表說不行：挑什麼都不符合。表的輸出跟著輸入變，找到一組挑得到不算每一組都挑得到。
		const table = rule('tmp:table', { decisionTable: { key: 'table', inputs: ['q'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'no', when: { q: { gte: '3' } }, then: { ok: false } }, { key: 'yes', when: { q: { lt: '3' } }, then: { ok: true } }] } })
		const pair = noun('pair', { type: 'record', fields: [field('a', { type: 'integer', min: '0' }), field('b', { type: 'integer', min: '0' })] })
		const sum = eq({ op: 'add', args: [{ noun: 'pair', follow: ['a'] }, { noun: 'pair', follow: ['b'] }] }, int(5))
		const space = await workspace([pair, Q(), FEATURE, table, operation('go', [FULL, outcome('done', { choices: ['pair'] })], ['q']), choice('tmp:r', all(sum, yes({ output: 'table.ok' })))])
		expect(await choiceOf(space)).toMatchObject({ status: 'incomplete' })
		expect((await only(space, 'operation.choice_check_incomplete'))[0]!.message).not.toContain('whatever the inputs are')
	})

	it('shows no compile error and no ID in what it could not settle (2)', async () => {
		const divided = { op: 'div', args: [int(6), { noun: 'q' }], scale: 1, rounding: 'down' }
		const space = await picking({ type: 'integer', min: '0', max: '9' }, eq({ noun: 'pick' }, divided), [noun('q', { type: 'integer', min: '0', max: '3' })])
		const many = Array.from({ length: 45 }, (_, at) => `V${at}`)
		const is = (value: string) => eq({ op: 'coalesce', args: [{ noun: 'pick' }, { literal: { type: 'enum', value: 'V0' } }] }, { literal: { type: 'enum', value } })
		const written = await picking({ type: 'enum', values: many, optional: true }, any(all(yes({ noun: 'q' }), is('V44')), all(not(yes({ noun: 'q' })), is('V43'))), [noun('q', { type: 'boolean' })])
		expect((await only(written, 'operation.choice_check_incomplete')).map(item => /[0-9a-f]{8}-[0-9a-f]{4}|compile/u.test(item.message))).toEqual([false])
		const [item] = await only(space, 'operation.choice_check_incomplete')
		expect(item!.message).toContain('the Predicate r of a choice Rule')
		expect(item!.message).toContain('for {"q":"0"}')
		expect(item!.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}|compile/u)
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
		expect(await invariantOf(space, 'tmp:booked')).toEqual({ status: 'proved', picks: { nouns: [space.ids['tmp:chosen']], rules: [{ rule: space.ids['tmp:next'], predicate: expect.any(String) }], fresh: [] } })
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
		expect((await only(space, 'anchor.operation_reads_chosen_noun')).map(item => item.level)).toEqual(['error'])
	})

	describe('what the coverage says about a proof that reads a pick', () => {
		const evidenceOf = async (space: Space, alias: string) => {
			const item = (await computeCoverage(await indexOf(space.engine))).rows.find(row => row.nodeId === space.ids[alias])!.evidence.find(entry => entry.kind === 'invariant_anchor')
			return item as Readonly<{ level: string; claim: string; assumptions: readonly string[] }>
		}
		const tested = (space: readonly SemanticOperation[], inputs: Json, demonstrates: readonly string[]) => {
			const row = scenario(Object.keys(inputs), [{ outcome: true }], [{ values: inputs, expect: { outcome: 'done' } }]) as unknown as { data: Json }
			return workspace([...space, { ...row, data: { ...row.data, demonstrates } } as never])
		}
		const nameOf = (key: string) => eq(of('h', 'name'), { op: 'coalesce', args: [{ noun: key }, { literal: { type: 'text', value: '' } }] })
		const Ann = { hosts: [host('Ann', true)], chosen: 'Ann', assigned: null }

		it('names the limits it relies on, also when the pick is read only through an effect', async () => {
			const space = await tested(booking(pickedHost(), [invariant('tmp:booked', some('hosts', 'h', all(nameOf('assigned'), free('h')))), invariant('tmp:direct', some('hosts', 'h', all(eq(of('h', 'name'), { noun: 'chosen' }), free('h'))))]), Ann, ['tmp:booked', 'tmp:direct'])
			for (const alias of ['tmp:booked', 'tmp:direct']) {
				const { level, claim, assumptions } = await evidenceOf(space, alias)
				expect(level).toBe('proved')
				expect(claim).toContain(`The system picks chosen, and this holds for every value that meets these limits; values that break them are not covered: the Predicate next of the choice Rule ${space.ids['tmp:next']} (D524).`)
				expect(assumptions).toContain(OPERATION_INVARIANT_PICKS_ASSUMPTION)
			}
		})

		it('names fresh and the lists it is compared with', async () => {
			const below = invariant('tmp:apart', every('versions', 'v', cmp('gte', of('v', 'number'), int(1))))
			const unique = invariant('tmp:in', some('versions', 'v', eq(of('v', 'number'), { noun: 'newNumber' })))
			const space = await tested([VERSIONS(), NUMBER(), FEATURE, save({ fresh: true }), add, room, below, unique], { versions: [], newNumber: '1' }, ['tmp:in'])
			expect((await evidenceOf(space, 'tmp:in')).claim).toContain('newNumber is fresh, so it differs from every identity versions already has')
		})

		it('says so when any value would do', async () => {
			// 沒有條件擋掉「沒有人有空」，所以有挑不到的輸入；和限制無關的主張不受影響。
			const ZOE = { literal: { type: 'text', value: 'Zoe' } }
			const space = await tested(booking(undefined, [invariant('tmp:same', any(eq({ noun: 'chosen' }, ZOE), not(eq({ noun: 'chosen' }, ZOE))))]).filter(item => item !== someFree), Ann, ['tmp:same'])
			expect((await choiceOf(space)).status).toBe('counterexample')
			const { level, claim, assumptions } = await evidenceOf(space, 'tmp:same')
			expect(level).toBe('proved')
			expect(claim).toContain('The system picks chosen, and this holds for every value it could pick, whether or not the value meets a limit')
			expect(assumptions).not.toContain(OPERATION_INVARIANT_PICKS_ASSUMPTION)
		})

		it('says what was only sampled when whether there is a pick was', async () => {
			// 名字都不是空的，所以「不是空的」不會讓人挑不到；清單沒有上限，挑不挑得到證不完。
			const unbounded = noun('hosts', { type: 'list', identity: 'name', fields: [field('name', { type: 'text', pattern: '[A-Za-z]+' }), field('available', { type: 'boolean' }), field('last', { type: 'instant', optional: true })] })
			const named = not(eq({ noun: 'chosen' }, { literal: { type: 'text', value: '' } }))
			const space = await tested(booking(all(pickedHost([LEAST]), named), [invariant('tmp:apart', named)], unbounded), Ann, ['tmp:apart'])
			expect(await invariantOf(space, 'tmp:apart')).toMatchObject({ status: 'sampled', picks: { reach: 'sampled' } })
			const { level, claim, assumptions } = await evidenceOf(space, 'tmp:apart')
			expect(['sampled', 'bounded']).toContain(level)
			expect(claim).toContain('but that there always is such a value was only sampled')
			expect(claim).toContain('this holds for every value that meets these limits; values that break them are not covered: the Predicate next of the choice Rule')
			expect(assumptions).toContain(OPERATION_INVARIANT_PICKS_ASSUMPTION)
		}, 60_000)

		it('says nothing about picks when none is read', async () => {
			const space = await tested([...booking(pickedHost(), [invariant('tmp:amounts', cmp('lte', count('hosts'), int(3)))])], Ann, ['tmp:amounts'])
			const { claim, assumptions } = await evidenceOf(space, 'tmp:amounts')
			expect(claim).not.toContain('The system picks')
			expect(assumptions).not.toContain(OPERATION_INVARIANT_PICKS_ASSUMPTION)
		})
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

	it('is the same when only one of two operations that share a picked noun is validated', async () => {
		const space = await workspace([CHOSEN, FEATURE, operation('go', [outcome('done', { choices: ['chosen'] })]), choice('tmp:limit', eq({ noun: 'chosen' }, { literal: { type: 'text', value: 'a' } })), operation('store', [outcome('stored', { changes: ['chosen'] })])])
		expect(await only(space, 'operation.changes_chosen_noun')).toHaveLength(2)
		// 不能列在那裡的名詞，不再叫人寫它改成什麼（D530）。
		expect(await only(space, 'operation.change_not_computed')).toEqual([])
		await sameFocused(space)
	})

	it('is the same when only some resources are validated, and in the slice of every claim', async () => {
		const space = await open()
		const { engine } = space
		await sameFocused(space)
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const subjects = claimsIn(world).map(item => item.subject)
		expect(subjects.filter(item => item.kind === 'choice').length).toBe(1)
		for (const subject of subjects) {
			if (subject.kind !== 'choice') continue
			const { job, labels } = claimJob(world, subject)
			expect(labels.revert(await claimInSlice(structuredClone(job)))).toEqual(await checkChoice(world, choiceSubjects(world, subject.operation)[0]!, indexLifecycleResolver(index)))
		}
	})

	it('relies on what the claim about the pick itself reports, and is settled only when that is (D526, D529)', async () => {
		const { engine, ids } = await workspace(booking(undefined, [invariantRule]))
		const said = async (verdict: Json) => {
			// 挑不挑得到的結果由測試給：兩個主張各自拿自己的內容算，讀到的一定要是那個主張自己的。
			setClaimExecutor(async (job) => {
				const value = structuredClone(await claimInSlice(structuredClone(job))) as { parts: { verdict: Json }[] }
				return job.subject.kind === 'choice' ? { ...value, parts: value.parts.map(part => ({ ...part, verdict })) } : value
			})
			clearDerivedIndexCache()
			clearClaimWorlds()
			return (await invariantOf({ engine, ids } as Space, 'tmp:booked')) as Json
		}
		try {
			expect(await said({ status: 'proved' })).toMatchObject({ status: 'proved' })
			expect(await said({ status: 'incomplete', reason: 'too few', settled: true })).toMatchObject({ status: 'incomplete', settled: true })
			const open = await said({ status: 'incomplete', reason: 'no result' })
			expect(open).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('whether some value always conforms was not settled') })
			expect(open).not.toHaveProperty('settled')
		}
		finally { useSlicedClaims() }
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

describe('choices edited by hand, and the budget of the proof', () => {
	it.each([
		['choices', (id: string) => [id]],
		['returns', (id: string) => ({ 0: id })],
	] as const)('does not say a noun has no source when the %s of the operation were edited by hand and cannot be read (D528)', async (key, broken) => {
		const TEXT_A = { literal: { type: 'text', value: 'a' } }
		const reader = rule('tmp:reader', { anchors: [{ operationId: 'use', kind: 'condition', outcome: 'full', predicate: 'reader' }], expression: { predicates: { reader: { predicate: eq({ noun: 'chosen' }, TEXT_A) } } } })
		const space = await workspace([CHOSEN, ASSIGNED, FEATURE, operation('go', [outcome('done', { choices: ['chosen'] })]), choice('tmp:limit', eq({ noun: 'chosen' }, TEXT_A)), operation('use', [FULL, outcome('ok', { changes: ['assigned'] })]), reader])
		expect((await found(space)).filter(item => item.startsWith('error'))).toEqual(['error anchor.operation_reads_unsourced_noun /anchors/0/predicate'])
		const file = join(space.root, 'semantic', 'operations', `${space.ids['tmp:use']}.json`)
		const data = JSON.parse(await readFile(file, 'utf8')) as { outcomes: Record<string, unknown>[] }
		data.outcomes[1]![key] = broken(space.ids['tmp:chosen']!)
		await writeFile(file, JSON.stringify(data))
		clearDerivedIndexCache()
		// 清單讀不懂，不知道有沒有列它：只報形狀不對。
		expect((await validate(space.engine)).filter(item => item.level === 'error').map(item => item.code)).toEqual(['semantic.invalid_value'])
	})

	it('spends an eighth of the proof budget when a list it reads can hold more than eight items', async () => {
		const least = some('hosts', 'h', all(eq(of('h', 'name'), { noun: 'chosen' }), every('hosts', 'o', cmp('lte', of('h', 'load'), of('o', 'load')))))
		const at = async (maxItems: number, proofCases: number) => {
			setCheckLimits({ ...CHECK_LIMITS_DEFAULT, proofCases })
			const hosts = noun('hosts', { type: 'list', identity: 'name', maxItems, fields: [field('name', TEXT), field('load', { type: 'integer', min: '0' })] })
			return (await choiceOf(await workspace([hosts, CHOSEN, FEATURE, operation('go', [FULL, outcome('done', { choices: ['chosen'] })]), condition('tmp:some', cmp('gt', count('hosts'), int(0))), choice('tmp:least', least)]))).status
		}
		expect([await at(8, 2048), await at(9, 2048), await at(9, 8 * 2048)]).toEqual(['proved', 'sampled', 'proved'])
	}, 20_000)

	it.each<[string, (ids: Json) => unknown]>([
		['the entries are only IDs', ids => [ids['tmp:chosen']]],
	])('only refuses the content when %s, and concludes nothing from what is left of the choices', async (_, broken) => {
		const is = (value: string) => eq({ noun: 'chosen' }, { literal: { type: 'text', value } })
		const space = await workspace([CHOSEN, noun('second', TEXT), FEATURE,
			operation('go', [FULL, outcome('done', { choices: ['chosen', 'second'] }), outcome('alt', { kind: 'failure', choices: ['chosen'] })]),
			choice('tmp:both', all(is('a'), is('b'))), choice('tmp:alt', is('a'), 'alt'), invariant('tmp:kept', is('a'))])
		const said = async () => (await validate(space.engine)).filter(item => item.level === 'error' || item.kind === 'knownContradiction').map(item => item.code).sort()
		// 讀得懂時：`second` 沒有限制，`chosen` 不可能同時是 a 和 b。
		expect(await said()).toEqual(['operation.choice_impossible', 'operation.choice_unconstrained'])
		const file = join(space.root, 'semantic', 'operations', `${space.ids['tmp:go']}.json`)
		const data = JSON.parse(await readFile(file, 'utf8')) as { outcomes: { choices: unknown }[] }
		data.outcomes[1]!.choices = broken(space.ids)
		await writeFile(file, JSON.stringify(data))
		clearDerivedIndexCache()
		expect(await said()).toEqual(['semantic.invalid_value'])
	})

	it('does not tell to write an effect for a noun that another operation lets the system pick (D524, D530)', async () => {
		const text = (value: string) => ({ literal: { type: 'text', value } })
		const reads = (alias: string, predicate: unknown) => rule(alias, { anchors: [{ operationId: 'use', kind: 'invariant', outcome: 'ok', predicate: alias.slice(4) }], expression: { predicates: { [alias.slice(4)]: { predicate } } } })
		const space = await workspace([CHOSEN, noun('stored', TEXT), FEATURE, operation('go', [outcome('done', { choices: ['chosen'] })]), choice('tmp:limit', eq({ noun: 'chosen' }, text('a'))),
			operation('use', [FULL, outcome('ok', { changes: ['chosen', 'stored'] })]),
			reads('tmp:one', eq({ noun: 'chosen' }, text('a'))), reads('tmp:both', eq({ noun: 'chosen' }, { noun: 'stored' })), reads('tmp:other', eq({ noun: 'stored' }, text('a')))])
		const messages = new Map((await only(space, 'anchor.invariant_not_checked')).map(item => [item.node, item.message]))
		const away = /Take chosen out of the changes: the system picks it in another operation.*Store the picked value in another noun there/u
		expect(messages.get(space.ids['tmp:one']!)).toMatch(away)
		expect(messages.get(space.ids['tmp:one']!)).not.toContain('expression.effects')
		expect(messages.get(space.ids['tmp:both']!)).toMatch(away)
		expect(messages.get(space.ids['tmp:both']!)).toContain('Set stored in expression.effects')
		expect(messages.get(space.ids['tmp:other']!)).toMatch(/Set stored in expression\.effects/u)
		expect(messages.get(space.ids['tmp:other']!)).not.toContain('chosen')
	})
})

describe('whether an input selects an outcome that picks a value (D531)', () => {
	const AMOUNT = noun('amount', { type: 'integer', min: '0', max: '9' })
	const amount = (op: string, value: number) => cmp(op, { noun: 'amount' }, int(value))
	const IS_A = eq({ noun: 'chosen' }, { literal: { type: 'text', value: 'a' } })
	const IS_B = eq({ noun: 'chosen' }, { literal: { type: 'text', value: 'b' } })
	const said = async (passes: unknown, limit: unknown, extra: readonly SemanticOperation[] = []) => {
		const space = await workspace([AMOUNT, CHOSEN, FEATURE, operation('go', [FULL, outcome('done', { choices: ['chosen'] })], ['amount']), condition('tmp:passes', passes), choice('tmp:limit', limit), ...extra])
		return (await validate(space.engine)).filter(item => item.kind !== 'information' && /^(?:operation|anchor|effect)\./u.test(item.code)).map(item => `${item.code} ${item.path}`).sort()
	}
	const NEVER = 'operation.outcome_never_selected /outcomes/1'
	const IMPOSSIBLE = 'operation.choice_impossible /outcomes/1/choices'

	it.each<[string, unknown, unknown, readonly string[]]>([
		['the conditions exclude each other', all(amount('gte', 5), amount('lte', 3)), IS_A, [NEVER]],
		['the conditions exclude each other, and no value conforms either', all(amount('gte', 5), amount('lte', 3)), all(IS_A, IS_B), [NEVER]],
		['no value conforms for any input', amount('gte', 5), all(IS_A, IS_B), [IMPOSSIBLE]],
		['no value conforms for some inputs', amount('gte', 5), all(IS_A, amount('gte', 7)), [IMPOSSIBLE]],
		['the limits admit only inputs that the conditions refuse', amount('gte', 5), all(IS_A, amount('lte', 3)), [IMPOSSIBLE]],
		['every input that selects it has a value', amount('gte', 5), IS_A, []],
	])('says one thing when %s', async (_, passes, limit, expected) => {
		expect(await said(passes, limit)).toEqual(expected)
	})

	it('does not take limits or conditions that cannot be settled for an outcome that nothing selects', async () => {
		const PRICE = noun('price', { type: 'integer', min: '0', max: '9' })
		const NUMBER_PICK = noun('number', { type: 'integer', min: '0', max: '99' })
		const total = { op: 'mul', args: [{ noun: 'amount' }, { noun: 'price' }] }
		// 限制是兩個名詞相乘，挑不挑得到查不完；選不選得到照樣看得出來。
		const space = async (passes: unknown, more: readonly SemanticOperation[] = []) => {
			const { engine } = await workspace([AMOUNT, PRICE, NUMBER_PICK, FEATURE, operation('go', [FULL, outcome('done', { choices: ['number'] })]), condition('tmp:passes', passes), choice('tmp:limit', eq({ noun: 'number' }, total)), ...more])
			return (await validate(engine)).filter(item => item.kind !== 'information' && /^operation\./u.test(item.code)).map(item => item.code).sort()
		}
		const about = (codes: readonly string[]) => codes.filter(code => code.startsWith('operation.outcome_never') || code.startsWith('operation.selection'))
		expect(about(await space(amount('gte', 5)))).toEqual([])
		expect(await space(all(amount('gte', 5), amount('lte', 3)))).toEqual(['operation.outcome_never_selected'])
		// 條件也查不完：另一個條件單獨就不可能時照樣說選不到，而且不說挑不到。
		const many = condition('tmp:many', cmp('gte', total, int(40)))
		expect(about(await space(amount('gte', 5), [many]))).not.toContain('operation.outcome_never_selected')
		expect(await space(all(amount('gte', 5), amount('lte', 3)), [many])).toEqual(['operation.outcome_never_selected'])
		// 條件是兩個沒有上限的名詞相乘時，挑不挑得到也查不完；證明了選不到，就沒有一次會挑，不另外說。
		const open = [noun('stock', { type: 'integer', min: '0' }), noun('rate', { type: 'integer', min: '0' }), condition('tmp:large', cmp('gte', { op: 'mul', args: [{ noun: 'stock' }, { noun: 'rate' }] }, int(40)))]
		expect(await space(all(amount('gte', 5), amount('lte', 3)), open)).toEqual(['operation.outcome_never_selected'])
	})

	it('still says so when an invariant reads the picked noun', async () => {
		expect(await said(all(amount('gte', 5), amount('lte', 3)), IS_A, [invariant('tmp:kept', IS_A)])).toEqual(['anchor.invariant_vacuous /anchors/0', NEVER])
		expect(await said(amount('gte', 5), all(IS_A, IS_B), [invariant('tmp:kept', IS_A)])).toEqual(['anchor.invariant_proof_incomplete /anchors/0', IMPOSSIBLE])
	})
})
