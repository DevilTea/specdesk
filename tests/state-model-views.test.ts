import { rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { buildHandoffContext, handoffContentReader } from '../src/platform/handoff/context'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { mergeWorkspace, planResourceMerge } from '../src/platform/git/branch-merge'
import { withGitSession } from '../src/platform/git/isolated-git'
import { computeImpact } from '../src/platform/impact/impact'
import { nodeDigests, semanticDiff } from '../src/platform/impact/semantic-diff'
import { applySemanticBatch, type SemanticOperation } from '../src/platform/semantic/batch'
import { stateModelViews } from '../src/platform/semantic/state-model-views'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { git, makeDirectoryOutsideGit } from './support/git'
import { claimsWorkspace, cmp, effect, failure, FEATURE, findings, int, type Json, lamp, noun, operation, outcome, read, rule, stateIndex, type StateSpace, stateWorkspace, TEXT, update } from './support/state-model'

// 狀態模型的欄位在讀取、交接和 Impact 裡的樣子（17 §9.3、§9.4；D563）。答案照 17 章寫。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const INTEGER = { type: 'integer', min: '0', max: '9' }
const MAYBE = { ...INTEGER, optional: true }

/** 一個操作改很多名詞：一開始沒有值、有值、不知道、由外面決定，和建立的時候寫的。 */
const SPECS: readonly SemanticOperation[] = [
	FEATURE,
	lamp(),
	noun('lampId', TEXT),
	noun('none', MAYBE, { initial: null, per: 'system' }),
	noun('zero', INTEGER, { initial: '0', per: { nounId: 'lampId' } }),
	noun('unknown', INTEGER),
	noun('free', INTEGER, { outside: 'free' }),
	noun('fixed', INTEGER, { outside: 'fixed' }),
	noun('made', INTEGER, { per: { lifecycleId: 'tmp:lamp' } }),
	noun('half', INTEGER, { per: { lifecycleId: 'tmp:lamp' } }),
	noun('param', INTEGER),
	noun('twice', INTEGER, { definedBy: { formula: 'double' } }),
	rule('tmp:d', { expression: { formulas: { double: { type: INTEGER, expression: { noun: 'unknown' } } } } }),
	operation('touch', [
		outcome('made', { creates: 'tmp:lamp', changes: ['none', 'zero', 'unknown', 'made', 'half', 'twice'] }),
		outcome('madeToo', { creates: 'tmp:lamp', changes: ['made'] }),
	], ['param']),
	effect('tmp:e1', 'touch', 'made', { none: int(1), zero: int(1), unknown: { noun: 'param' }, made: int(1), half: int(1) }),
	effect('tmp:e2', 'touch', 'madeToo', { made: int(2) }),
]
const NAMES = ['none', 'zero', 'unknown', 'free', 'fixed', 'made', 'half', 'param', 'twice'] as const

describe('一開始的值：沒有值和不知道', () => {
	it('只有存下來、又看不出一開始是什麼的名詞帶 initialUnknown；建立主體的每一個結果都寫了 effect 的不帶', async () => {
		const space = await stateWorkspace(cleanup, SPECS)
		const index = await stateIndex(space)
		const unknown = NAMES.filter(name => stateModelViews(index, { kind: 'noun', id: space.ids[`tmp:${name}`]! }).initialUnknown === true)
		expect(unknown).toEqual(['unknown', 'half'])
	})

	it('交接的名詞分得出來：null、沒有寫、有值、由外面決定', async () => {
		const space = await stateWorkspace(cleanup, [...SPECS, rule('tmp:reads', { expression: { predicates: { all: { predicate: { op: 'all', args: ['none', 'zero', 'unknown', 'free', 'fixed'].map(name => ({ op: 'isPresent', args: [{ noun: name }] })) } } } } })])
		const index = await stateIndex(space)
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: space.ids['tmp:f']!, gitCommit: 'c', threads: async () => [] })
		const shown = Object.fromEntries(context.nouns.filter(item => ['none', 'zero', 'unknown', 'free', 'param'].includes(item.key)).map(({ key, per, initial, initialUnknown, initialText, outside }) => [key, { per, initial, initialUnknown, initialText, outside }]))
		expect(shown).toEqual({
			none: { per: 'system', initial: null, initialText: 'No value at first.' },
			zero: { per: { nounId: space.ids['tmp:lampId'] }, initial: '0' },
			unknown: { initialUnknown: true, initialText: 'The first value is not written (unknown).' },
			free: { outside: 'free' },
			param: {},
		})
		// `per` 指到的主體列得到參照。
		expect(context.references.find(item => item.ref === space.ids['tmp:lampId'])?.relations).toEqual(['noun.per'])
		const read = handoffContentReader(index)
		expect(await read(space.ids['tmp:unknown']!)).toMatchObject({ initialUnknown: true })
		const none = await read(space.ids['tmp:none']!)
		expect(none!.data.initial).toBeNull()
		expect(none).not.toHaveProperty('initialUnknown')
	})
})

describe('交接帶新欄位', () => {
	it('Lifecycle 的 per，和它指到的主體', async () => {
		const space = await stateWorkspace(cleanup, [FEATURE, noun('lampId', TEXT), lamp('lamp', { per: { nounId: 'lampId' } }), rule('tmp:r', { anchors: [{ lifecycleId: 'tmp:lamp', kind: 'invariant', state: 'on' }] })])
		const context = await buildHandoffContext({ index: await stateIndex(space), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: space.ids['tmp:f']!, gitCommit: 'c', threads: async () => [] })
		expect(context.lifecycles.map(item => item.per)).toEqual([{ nounId: space.ids['tmp:lampId'] }])
		expect(context.references.find(item => item.ref === space.ids['tmp:lampId'])?.relations).toEqual(['lifecycle.per'])
	})
})

describe('主張的文字', () => {
	it('每一個條件的文字，和 for 的名詞；happens、state 寫得出名稱', async () => {
		const space = await claimsWorkspace(cleanup, [
			FEATURE, lamp(), noun('person', TEXT), noun('who', TEXT), noun('count', INTEGER, { initial: '0' }),
			operation('enter', [outcome('entered', { changes: ['count'] }), failure('full')], ['person']),
			rule('tmp:c', { expression: { claims: {
				once: { title: '不會進來兩次', kind: 'absence', for: ['who'], after: { happens: { operationId: 'enter', outcome: 'entered', with: { person: { noun: 'who' } } } }, until: { happens: { operationId: 'enter' } }, never: { op: 'not', args: [{ state: { lifecycleId: 'tmp:lamp' }, in: ['on', 'off'] }] } },
			} } }),
		])
		const index = await stateIndex(space)
		const { claims } = stateModelViews(index, { kind: 'rule', id: space.ids['tmp:c']! })
		expect(claims).toEqual([{ id: expect.any(String), key: 'once', title: '不會進來兩次', kind: 'absence', for: [{ id: space.ids['tmp:who'], key: 'who', title: 'who 的名稱' }], conditions: [
			{ field: 'after', text: 'enter has just happened with the outcome entered (person 的名稱 = who 的名稱)' },
			{ field: 'until', text: 'enter has just happened' },
			{ field: 'never', text: 'not lamp is in {on, off}' },
		] }])
		expect(stateModelViews(index, { kind: 'rule', id: space.ids['tmp:f']! })).toEqual({})
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: space.ids['tmp:c']!, gitCommit: 'c', threads: async () => [] })
		expect(context.nouns.map(item => item.key).sort()).toEqual(['count', 'person', 'who'])
		expect(context.definitions.map(item => item.key)).toEqual(['enter'])
		expect(context.lifecycles.map(item => item.title)).toEqual(['lamp'])
	})
})

describe('Impact 和 digest', () => {
	const digestOf = async (space: StateSpace, alias: string) => nodeDigests(await stateIndex(space), PRODUCT_IMPACT_POLICY).get(space.ids[alias]!)!.digest

	it('每個新欄位都算進自己的資源的 digest；拿掉就回到原本的', async () => {
		const space = await claimsWorkspace(cleanup, [
			FEATURE, noun('id', TEXT), noun('n', INTEGER), lamp('lamp', { per: { nounId: 'id' } }), rule('tmp:c', { expression: { predicates: { ok: { predicate: cmp('gte', { noun: 'n' }, int(0)) } } } }),
			operation('make', [outcome('made', { creates: 'tmp:lamp', changes: ['n'] }), failure('taken')], ['id']), effect('tmp:e', 'make', 'made', { n: int(1) }),
		])
		const change = async (kind: string, alias: string, data: (before: Record<string, unknown>) => Json) => {
			const id = space.ids[alias]!
			const original = await read(space, id) as Record<string, unknown>
			const before = await digestOf(space, alias)
			await update(space, kind, id, data(original))
			expect(await digestOf(space, alias), `${alias} ${JSON.stringify(data({}))}`).not.toBe(before)
			await update(space, kind, id, original)
			expect(await digestOf(space, alias)).toBe(before)
		}
		for (const extra of [{ initial: '0' }, { outside: 'free' }, { per: 'system' }]) await change('noun', 'tmp:n', before => ({ ...before, ...extra }))
		await change('lifecycle', 'tmp:lamp', before => ({ ...before, per: 'system' }))
		await change('operation', 'tmp:make', before => ({ ...before, outcomes: ((before.outcomes ?? []) as Json[]).map(item => item.key === 'made' ? { ...item, whenExists: 'taken' } : item) }))
		await change('rule', 'tmp:c', before => ({ ...before, expression: { ...before.expression as Json, claims: { low: { kind: 'invariant', assert: cmp('gte', { noun: 'n' }, int(0)) } } } }))
	})

	it('只改 initial 時，只影響讀它的主張；改別的欄位照舊影響每一個引用方', async () => {
		const space = await claimsWorkspace(cleanup, [
			FEATURE, noun('n', INTEGER, { initial: '0' }), noun('m', INTEGER, { initial: '0' }),
			rule('tmp:reads', { expression: { formulas: { plus: { type: { type: 'integer' }, expression: cmp('add', { noun: 'n' }, int(1)) } } } }),
			rule('tmp:direct', { expression: { claims: { a: { kind: 'invariant', assert: cmp('lte', { noun: 'n' }, int(5)) } } } }),
			rule('tmp:through', { expression: { claims: { a: { kind: 'invariant', assert: cmp('lte', { formula: 'plus' }, int(5)) } } } }),
			rule('tmp:other', { expression: { claims: { a: { kind: 'invariant', assert: cmp('lte', { noun: 'm' }, int(5)) } } } }),
		])
		const affectedBy = async (extra: Json) => {
			const id = space.ids['tmp:n']!
			const base = await stateIndex(space)
			const original = await read(space, id)
			await update(space, 'noun', id, { ...original, ...extra })
			const head = await stateIndex(space)
			expect(semanticDiff(base, head, PRODUCT_IMPACT_POLICY).nodes.map(item => [item.id, item.status])).toEqual([[id, 'modified']])
			const found = computeImpact(head, [id], PRODUCT_IMPACT_POLICY, new Set(), base).map(item => Object.keys(space.ids).find(alias => space.ids[alias] === item.id)!).sort()
			await update(space, 'noun', id, original)
			return found
		}
		expect(await affectedBy({ initial: '3' })).toEqual(['tmp:direct', 'tmp:through'])
		// 沒有改過、只是指定要看的名詞：照舊列出每一個引用方。
		const same = await stateIndex(space)
		expect(computeImpact(same, [space.ids['tmp:n']!], PRODUCT_IMPACT_POLICY, new Set(), same).map(item => item.id).sort()).toEqual([space.ids['tmp:direct'], space.ids['tmp:reads']].sort())
		expect(await affectedBy({ initial: '3', notes: '改了' })).toEqual(['tmp:direct', 'tmp:through'])
		expect(await affectedBy({ title: '別的名稱' })).toEqual(['tmp:direct', 'tmp:reads'])
		expect(await affectedBy({ type: { ...INTEGER, max: '8' } })).toEqual(['tmp:direct', 'tmp:reads', 'tmp:through'])
	})

	it('主張寫的操作改了，持有主張的 Rule 受影響', async () => {
		const space = await claimsWorkspace(cleanup, [FEATURE, operation('go', [outcome('done')]), rule('tmp:c', { expression: { claims: { a: { kind: 'reachability', assert: { happens: { operationId: 'go' } } } } } })])
		const index = await stateIndex(space)
		expect(computeImpact(index, [space.ids['tmp:go']!], PRODUCT_IMPACT_POLICY).map(item => [item.id, item.via.map(via => via.relation)])).toEqual([[space.ids['tmp:c'], ['claim.happens']]])
	})
})


describe('複製和合併', () => {
	// `lamp` 沒有寫說明的提醒和這裡無關。
	const problems = async (space: StateSpace) => (await findings(space)).filter(item => !item.code.endsWith('_wording_missing')).map(item => [item.level, item.code, item.path])
	const base = (): readonly SemanticOperation[] => [
		FEATURE, noun('lampId', TEXT), lamp('lamp', { per: { nounId: 'lampId' } }), noun('who', TEXT), noun('count', INTEGER, { per: { lifecycleId: 'tmp:lamp' } }),
		operation('make', [outcome('made', { creates: 'tmp:lamp', changes: ['count'] }), failure('taken')], ['lampId']),
		effect('tmp:e', 'make', 'made', { count: int(1) }),
		rule('tmp:c', { expression: { claims: { a: { kind: 'absence', for: ['who'], after: { happens: { operationId: 'make', with: { lampId: { noun: 'who' } } } }, never: cmp('gt', { noun: 'count' }, int(5)) } } } }),
	]

	it('照讀回的內容另外建立一份：主張有自己的 ID，引用的東西相同', async () => {
		const space = await claimsWorkspace(cleanup, base())
		const { claims } = (await read(space, space.ids['tmp:c']!)).expression as { claims: Record<string, Record<string, unknown>> }
		const { id: original, ...copied } = claims.a!
		const before = await problems(space)
		const made = await applySemanticBatch(space.engine, { operations: [rule('tmp:copy', { parent: space.ids['tmp:f']!, expression: { claims: { a: copied } } })], expectedRevisions: {} }, { claims: true })
		const copy = ((await read(space, made.aliases['tmp:copy']!)).expression as typeof claims & { claims: typeof claims }).claims.a!
		expect(copy.id).not.toBe(original)
		expect({ ...copy, id: original }).toEqual(claims.a)
		expect(await problems(space)).toEqual(before)
	})

	it('一邊改名、補 initial，另一邊加主張和 whenExists：照資源合併之後引用的都還在，沒有多出診斷', async () => {
		const space = await claimsWorkspace(cleanup, base().filter(item => (item as { alias?: string }).alias !== 'tmp:c'))
		const repo = dirname(space.root)
		const commit = (message: string) => { git(repo, 'add', '--', '.specdesk'); git(repo, 'commit', '-qm', message); return git(repo, 'rev-parse', 'HEAD').trim() }
		const main = git(repo, 'branch', '--show-current').trim()
		const start = commit('base')
		git(repo, 'checkout', '-q', '-b', 'side')
		const operationId = space.ids['tmp:make']!
		const before = await read(space, operationId)
		await update(space, 'operation', operationId, { ...before, outcomes: (before.outcomes as Json[]).map(item => item.key === 'made' ? { ...item, whenExists: 'taken' } : item) })
		const added = await applySemanticBatch(space.engine, { operations: [rule('tmp:c', { ...(base().at(-1) as unknown as { data: Json }).data, parent: space.ids['tmp:f']! })], expectedRevisions: {} }, { claims: true })
		const source = commit('side')
		git(repo, 'checkout', '-q', main)
		clearDerivedIndexCache()
		await update(space, 'noun', space.ids['tmp:count']!, { ...await read(space, space.ids['tmp:count']!), key: 'total', initial: '0' })
		await update(space, 'noun', space.ids['tmp:who']!, { ...await read(space, space.ids['tmp:who']!), key: 'person' })
		const target = commit('main')
		const directory = await makeDirectoryOutsideGit('specdesk-state-merge-')
		cleanup.push(directory)
		const merged = await withGitSession({ kind: 'none' }, async (session) => {
			const plan = await planResourceMerge(session, repo, { target, source, bases: [start], workspacePath: '.specdesk' })
			expect(plan.conflicts).toEqual([])
			return mergeWorkspace(session, repo, { target, source, apply: plan.apply })
		}, { temporaryDirectory: directory })
		git(repo, 'checkout', '-q', merged)
		clearDerivedIndexCache()
		expect(await problems(space)).toEqual([])
		expect((await read(space, added.aliases['tmp:c']!)).expression).toMatchObject({ claims: { a: { for: ['person'], after: { happens: { with: { lampId: { noun: 'person' } } } }, never: { args: [{ noun: 'total' }, {}] } } } })
		expect((await read(space, operationId)).outcomes).toMatchObject([{ key: 'made', whenExists: 'taken' }, { key: 'taken' }])
		expect(await read(space, space.ids['tmp:count']!)).toMatchObject({ key: 'total', initial: '0', per: { lifecycleId: space.ids['tmp:lamp'] } })
	})
})
