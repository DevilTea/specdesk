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
import { claimGate } from '../src/platform/semantic/claim-plan'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { finalSubject } from '../src/platform/semantic/noun-state-check'
import { checkedStateModelViews, stateModelViews } from '../src/platform/semantic/state-model-views'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { revisionOf, write } from './support/expressions'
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

	// 名詞和 `creates` 的 Lifecycle 都沿 `per` 走到最後的主體，走到同一個就是建立它的結果（17 §1.1、§1.2、§9.4；D560 (2)、D563 (3)）。
	describe('建立它的主體的結果，沿 per 找', () => {
		const OWNED = ['byNoun', 'byAccount', 'bySession'] as const
		const account = (): readonly SemanticOperation[] => [
			FEATURE, noun('accountId', TEXT),
			lamp('account', { per: { nounId: 'accountId' } }), lamp('session', { per: { lifecycleId: 'tmp:account' } }),
			noun('byNoun', INTEGER, { per: { nounId: 'accountId' } }), noun('byAccount', INTEGER, { per: { lifecycleId: 'tmp:account' } }), noun('bySession', INTEGER, { per: { lifecycleId: 'tmp:session' } }),
		]
		const register = (key: string, creates?: string, sets: readonly string[] = OWNED): readonly SemanticOperation[] => [
			operation(key, [outcome('done', { ...(creates ? { creates: `tmp:${creates}` } : {}), changes: [...OWNED] })], ['accountId']),
			...sets.length > 0 ? [effect(`tmp:e-${key}`, key, 'done', Object.fromEntries(sets.map(name => [name, int(0)])))] : [],
		]
		const unknownOf = async (space: StateSpace, names: readonly string[] = OWNED) => {
			const index = await stateIndex(space)
			return names.filter(name => stateModelViews(index, { kind: 'noun', id: space.ids[`tmp:${name}`]! }).initialUnknown === true)
		}

		it('主體由名詞指出來：屬於那個名詞、那份 Lifecycle、跟著它開始的 Lifecycle，都是同一個主體', async () => {
			const space = await stateWorkspace(cleanup, [...account(), ...register('register', 'account')])
			expect((await findings(space)).filter(item => item.level === 'error')).toEqual([])
			expect(await unknownOf(space)).toEqual([])
		})

		it('有兩個建立的結果時，每一個都要寫', async () => {
			expect(await unknownOf(await stateWorkspace(cleanup, [...account(), ...register('register', 'account'), ...register('invite', 'account', ['byAccount'])]))).toEqual(['byNoun', 'bySession'])
		})

		it('沒有操作建立對應的 Lifecycle，或建立的是別的主體：照舊不知道', async () => {
			expect(await unknownOf(await stateWorkspace(cleanup, [...account(), ...register('register')]))).toEqual([...OWNED])
			expect(await unknownOf(await stateWorkspace(cleanup, [...account(), noun('otherId', TEXT), lamp('other', { per: { nounId: 'otherId' } }), ...register('register', 'other')]))).toEqual([...OWNED])
			// 整個系統只有一份的，一開始就在，不會由操作建立。
			const system = [FEATURE, lamp('mode', { per: 'system' }), noun('shared', INTEGER, { per: 'system' }), operation('start', [outcome('done', { creates: 'tmp:mode', changes: ['shared'] })]), effect('tmp:e', 'start', 'done', { shared: int(0) })]
			expect(await unknownOf(await stateWorkspace(cleanup, system), ['shared'])).toEqual(['shared'])
		})

		it('最後的主體：名詞、沒有寫 per 的 Lifecycle 自己、整個系統；沒有寫的說不出來', async () => {
			const space = await stateWorkspace(cleanup, [...account(), lamp('own'), lamp('with', { per: { lifecycleId: 'tmp:own' } }), lamp('mode', { per: 'system' })])
			const world = indexWorld(await stateIndex(space))
			const of = (name: string) => finalSubject(world, { lifecycleId: space.ids[`tmp:${name}`] })
			expect(['account', 'session', 'own', 'with', 'mode'].map(of)).toEqual([space.ids['tmp:accountId'], space.ids['tmp:accountId'], space.ids['tmp:own'], space.ids['tmp:own'], 'system'])
			expect(finalSubject(world, 'system')).toBe('system')
			expect(finalSubject(world, undefined)).toBeUndefined()
		})

		it('per 繞成圈時說不出屬於誰，照舊不知道', async () => {
			const space = await stateWorkspace(cleanup, [...account(), ...register('register', 'account')])
			await update(space, 'lifecycle', space.ids['tmp:account']!, { ...await read(space, space.ids['tmp:account']!), per: { lifecycleId: space.ids['tmp:session'] } })
			expect(await unknownOf(space)).toEqual([...OWNED])
			expect(finalSubject(indexWorld(await stateIndex(space)), { lifecycleId: space.ids['tmp:account'] })).toBeUndefined()
		})

		it('刪除的不算：指出主體的名詞、中間的 Lifecycle、建立它的操作', async () => {
			const remove = async (space: StateSpace, kind: string, alias: string) => {
				const id = space.ids[alias]!
				await write(space.engine, [{ op: 'delete', id }], { [id]: await revisionOf(space.engine, kind, id) })
				return unknownOf(space)
			}
			const both = (): Promise<StateSpace> => stateWorkspace(cleanup, [...account(), ...register('register', 'account'), ...register('invite', 'account', [])])
			expect(await unknownOf(await both())).toEqual([...OWNED])
			const one = await both()
			expect(await remove(one, 'operation', 'tmp:invite')).toEqual([])
			expect(await remove(one, 'lifecycle', 'tmp:session')).toEqual(['bySession'])
			expect(await remove(one, 'noun', 'tmp:accountId')).toEqual([...OWNED])
		})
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
		expect(claims).toEqual([{ id: expect.any(String), key: 'once', title: '不會進來兩次', kind: 'absence', checked: false, for: [{ id: space.ids['tmp:who'], key: 'who', title: 'who 的名稱' }], conditions: [
			{ field: 'after', text: 'enter has just happened with the outcome entered (person 的名稱 = who 的名稱)' },
			{ field: 'until', text: 'enter has just happened' },
			{ field: 'never', text: 'not lamp is in {on, off}' },
		] }])
		expect(stateModelViews(index, { kind: 'rule', id: space.ids['tmp:f']! })).toEqual({})
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: space.ids['tmp:c']!, gitCommit: 'c', threads: async () => [] })
		expect(context.nouns.map(item => item.key).sort()).toEqual(['count', 'person', 'who'])
		expect(context.definitions.map(item => item.key)).toEqual(['enter'])
		expect(context.lifecycles.map(item => item.title)).toEqual(['lamp'])
		// 交接的全文也帶同一份句子，和檢查的結果（這裡是還沒寫 `per` 的沒有查完）。
		const checked = (await checkedStateModelViews(index, { kind: 'rule', id: space.ids['tmp:c']! }, claimGate('wait'))).claims!
		expect(checked).toEqual([{ ...claims![0], checked: true, result: expect.objectContaining({ conclusion: 'undecided' }) }])
		expect((await handoffContentReader(index)(space.ids['tmp:c']!))!.claims).toEqual(checked)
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

	it('沒有直接讀到、但是會影響主張的，另外標間接；和主張無關的不列', async () => {
		const space = await claimsWorkspace(cleanup, [
			FEATURE, noun('a', INTEGER, { initial: '0', per: 'system' }), noun('limit', INTEGER, { initial: '2', per: 'system' }), noun('b', INTEGER, { initial: '0', per: 'system' }),
			operation('add', [failure('full'), outcome('done', { changes: ['a'] })]), effect('tmp:set', 'add', 'done', { a: cmp('add', { noun: 'a' }, int(1)) }),
			rule('tmp:check', { expression: { predicates: { room: { predicate: cmp('lt', { noun: 'a' }, { noun: 'limit' }) } } }, anchors: [{ operationId: 'add', kind: 'condition', outcome: 'full', predicate: 'room' }] }),
			operation('bump', [outcome('done', { changes: ['b'] })]), effect('tmp:setB', 'bump', 'done', { b: int(0) }),
			operation('reset', [outcome('done', { changes: ['a'] })]),
			rule('tmp:c', { expression: { claims: { c: { kind: 'invariant', assert: cmp('lte', { noun: 'a' }, int(2)) } } } }),
		])
		const claimAfter = async (kind: string, alias: string, change: (before: Json) => Json) => {
			const id = space.ids[alias]!
			const base = await stateIndex(space)
			const original = await read(space, id)
			await update(space, kind, id, change(original))
			const found = computeImpact(await stateIndex(space), [id], PRODUCT_IMPACT_POLICY, new Set(), base).find(item => item.id === space.ids['tmp:c'])
			await update(space, kind, id, original)
			return found && [found.indirect ?? false, [...new Set(found.via.map(via => via.relation))]]
		}
		const indirect = [true, ['claim.indirect']]
		expect(await claimAfter('operation', 'tmp:add', before => ({ ...before, outcomes: [...before.outcomes as Json[], failure('other')] }))).toEqual(indirect)
		expect(await claimAfter('operation', 'tmp:add', before => ({ ...before, title: '別的名稱' }))).toBeUndefined()
		expect(await claimAfter('noun', 'tmp:limit', before => ({ ...before, initial: '3' }))).toEqual(indirect)
		expect(await claimAfter('rule', 'tmp:set', before => ({ ...before, expression: { effects: [{ ...(before.expression as { effects: Json[] }).effects[0], set: { a: cmp('add', { noun: 'a' }, int(2)) } }] } }))).toEqual(indirect)
		expect(await claimAfter('rule', 'tmp:set', before => ({ ...before, statement: '別的說明' }))).toBeUndefined()
		expect(await claimAfter('operation', 'tmp:bump', before => ({ ...before, outcomes: [...before.outcomes as Json[], failure('other')] }))).toBeUndefined()
		// 改完之後和主張無關的，改之前有關也算：拿掉會改它的操作。
		expect(await claimAfter('operation', 'tmp:reset', before => ({ ...before, outcomes: (before.outcomes as Json[]).map(item => ({ ...item, changes: [] })) }))).toEqual(indirect)
		expect((await claimAfter('noun', 'tmp:a', before => ({ ...before, initial: '1' })))?.[0]).toBe(false)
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

	const withoutClaim = () => base().filter(item => (item as { alias?: string }).alias !== 'tmp:c')
	const addClaim = async (space: StateSpace): Promise<string> => (await applySemanticBatch(space.engine, { operations: [rule('tmp:c', { ...(base().at(-1) as unknown as { data: Json }).data, parent: space.ids['tmp:f']! })], expectedRevisions: {} }, { claims: true })).aliases['tmp:c']!
	/** 從現在的內容分出兩個分支各改各的，再合併；回傳衝突的檔案，沒有衝突時工作目錄是合併後的內容。 */
	const merge = async (space: StateSpace, side: () => Promise<void>, main: () => Promise<void>): Promise<readonly string[]> => {
		const repo = dirname(space.root)
		const commit = (message: string) => { git(repo, 'add', '--', '.specdesk'); git(repo, 'commit', '-qm', message); return git(repo, 'rev-parse', 'HEAD').trim() }
		const branch = git(repo, 'branch', '--show-current').trim()
		const start = commit('base')
		git(repo, 'checkout', '-q', '-b', 'side')
		await side()
		const source = commit('side')
		git(repo, 'checkout', '-q', branch)
		clearDerivedIndexCache()
		await main()
		const target = commit('main')
		const directory = await makeDirectoryOutsideGit('specdesk-state-merge-')
		cleanup.push(directory)
		const { conflicts, merged } = await withGitSession({ kind: 'none' }, async (session) => {
			const plan = await planResourceMerge(session, repo, { target, source, bases: [start], workspacePath: '.specdesk' })
			return { conflicts: plan.conflicts, merged: plan.conflicts.length > 0 ? undefined : await mergeWorkspace(session, repo, { target, source, apply: plan.apply }) }
		}, { temporaryDirectory: directory })
		if (merged) git(repo, 'checkout', '-q', merged)
		clearDerivedIndexCache()
		return conflicts
	}

	it('一邊改名、補 initial，另一邊加主張和 whenExists：照資源合併之後引用的都還在，沒有多出診斷', async () => {
		const space = await claimsWorkspace(cleanup, withoutClaim())
		const operationId = space.ids['tmp:make']!
		let added = ''
		expect(await merge(space, async () => {
			const before = await read(space, operationId)
			await update(space, 'operation', operationId, { ...before, outcomes: (before.outcomes as Json[]).map(item => item.key === 'made' ? { ...item, whenExists: 'taken' } : item) })
			added = await addClaim(space)
		}, async () => {
			await update(space, 'noun', space.ids['tmp:count']!, { ...await read(space, space.ids['tmp:count']!), key: 'total', initial: '0' })
			await update(space, 'noun', space.ids['tmp:who']!, { ...await read(space, space.ids['tmp:who']!), key: 'person' })
		})).toEqual([])
		expect(await problems(space)).toEqual([])
		expect((await read(space, added)).expression).toMatchObject({ claims: { a: { for: ['person'], after: { happens: { with: { lampId: { noun: 'person' } } } }, never: { args: [{ noun: 'total' }, {}] } } } })
		expect((await read(space, operationId)).outcomes).toMatchObject([{ key: 'made', whenExists: 'taken' }, { key: 'taken' }])
		expect(await read(space, space.ids['tmp:count']!)).toMatchObject({ key: 'total', initial: '0', per: { lifecycleId: space.ids['tmp:lamp'] } })
	})

	it('兩邊各改同一個名詞的不同新欄位：以整個資源為單位，是衝突，不會只留下一邊', async () => {
		const space = await stateWorkspace(cleanup, [FEATURE, noun('count', INTEGER), operation('go', [outcome('done', { changes: ['count'] })])])
		const id = space.ids['tmp:count']!
		const add = (extra: Json) => async () => update(space, 'noun', id, { ...await read(space, id), ...extra })
		expect(await merge(space, add({ initial: '0' }), add({ per: 'system' }))).toEqual([`.specdesk/semantic/nouns/${id}.json`])
	})

	it('主張從合併進來時，產品的 validate 會擋：不會有沒檢查過、看起來沒有問題的主張', async () => {
		const space = await claimsWorkspace(cleanup, withoutClaim())
		expect(await merge(space, async () => { await addClaim(space) }, async () => update(space, 'noun', space.ids['tmp:count']!, { ...await read(space, space.ids['tmp:count']!), initial: '0' }))).toEqual([])
		const errors = async (at: StateSpace) => (await problems(at)).filter(([level]) => level === 'error')
		expect(await errors(space)).toEqual([])
		expect(await errors({ engine: space.engine, root: space.root, ids: space.ids })).toEqual([['error', 'semantic.not_supported_yet', '/expression/claims']])
	})
})
