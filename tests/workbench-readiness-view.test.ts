import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { HandoffReadiness, ReadinessEntry } from '../src/platform/handoff/readiness'
import {
	entryKindKey,
	entryLocation,
	isFresh,
	liveOutline,
	nextBatch,
	READINESS_BATCH_SIZE,
	readinessGroups,
	readinessProgress,
	readinessScopes,
	summariseReadiness,
	type ReadinessResult,
} from '../app/utils/readiness-view'

// 驗收依據（P1-27；18 §2、§2.1，01 §3，11 §7.4，D84、D265）和 owner 2026-12-16 的決定（「選 1，按檢查才讀」）：
// 變更集頁從語意 diff 列出它碰到的交接範圍（Feature、Lifecycle；Rule、Scenario 和例子列算進所屬的 Feature，對不到時自己當範圍；
// 搬走的 Rule 兩個 Feature 都算；已刪除的不能當範圍，但這個變更集刪掉的 Rule、Scenario 算進還在的 Feature），
// 按「檢查」才讀交接，一次一批，變更集的版本變了結果就過期、不自動重讀。

const FEATURE = 'f-1'
const OTHER_FEATURE = 'f-2'
const outline = [
	{ kind: 'feature', id: FEATURE, title: 'Favourites', rules: [{ id: 'r-1', statement: 'At most ten.' }, { id: 'r-2', statement: 'Warn at the limit.' }] },
	{ kind: 'feature', id: OTHER_FEATURE, title: 'Archive', rules: [{ id: 'r-3', statement: 'Archived ones are hidden.' }] },
	{ kind: 'scenario', id: 's-feature', title: 'Pin one', demonstrates: [FEATURE] },
	{ kind: 'scenario', id: 's-rule', title: 'Hit the limit', demonstrates: ['r-2'] },
	{ kind: 'scenario', id: 's-two', title: 'Pin then archive', demonstrates: ['r-1', 'r-3'] },
	{ kind: 'scenario', id: 's-lost', title: 'Orphan', demonstrates: ['r-missing'] },
	{ kind: 'lifecycle', id: 'l-1', title: 'Order' },
] as const

const changed = (id: string, kind: string, status = 'modified', extra: Readonly<Record<string, unknown>> = {}) => ({ id, kind, status, deleted: status === 'deleted', ...extra })

describe('the scopes a change set touches (P1-27; 18 §2 scope kinds, owner decision 2026-12-16)', () => {
	it('lists a changed Feature and Lifecycle as scopes of their own, with their outline titles', () => {
		const { scopes, deleted } = readinessScopes([changed(FEATURE, 'feature'), changed('l-1', 'lifecycle', 'added')], outline)
		expect(scopes).toEqual([
			{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: true, rules: 0, scenarios: 0 },
			{ id: 'l-1', kind: 'lifecycle', title: 'Order', changed: true, rules: 0, scenarios: 0 },
		])
		expect(deleted).toBe(0)
	})

	it('counts a changed Rule toward the Feature it belongs to, not as a scope of its own', () => {
		const { scopes } = readinessScopes([changed('r-1', 'rule'), changed('r-2', 'rule', 'added')], outline)
		expect(scopes).toEqual([{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: false, rules: 2, scenarios: 0 }])
	})

	it('counts a changed Scenario toward the Feature it demonstrates, or the Feature of each Rule it demonstrates', () => {
		expect(readinessScopes([changed('s-feature', 'scenario')], outline).scopes).toEqual([{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: false, rules: 0, scenarios: 1 }])
		expect(readinessScopes([changed('s-rule', 'scenario')], outline).scopes.map(scope => scope.id)).toEqual([FEATURE])
		// 示範兩個 Feature 的 Rule：兩個 Feature 都算。
		const two = readinessScopes([changed('s-two', 'scenario')], outline).scopes
		expect(two.map(scope => [scope.id, scope.scenarios])).toEqual([[OTHER_FEATURE, 1], [FEATURE, 1]])
	})

	it('lists a Rule or Scenario that cannot be placed under a Feature as its own scope', () => {
		const { scopes } = readinessScopes([changed('r-orphan', 'rule'), changed('s-lost', 'scenario'), changed('s-unknown', 'scenario')], outline)
		expect(scopes).toEqual([
			{ id: 'r-orphan', kind: 'rule', changed: true, rules: 0, scenarios: 0 },
			{ id: 's-lost', kind: 'scenario', title: 'Orphan', changed: true, rules: 0, scenarios: 0 },
			{ id: 's-unknown', kind: 'scenario', changed: true, rules: 0, scenarios: 0 },
		])
	})

	it('merges a changed Feature with its changed Rules and Scenarios into one scope', () => {
		const { scopes } = readinessScopes([changed('r-1', 'rule'), changed(FEATURE, 'feature'), changed('s-rule', 'scenario'), changed('r-1', 'rule')], outline)
		expect(scopes).toEqual([{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: true, rules: 1, scenarios: 1 }])
	})

	it('leaves deleted nodes out and counts them, and leaves other kinds out without counting them', () => {
		const { scopes, deleted } = readinessScopes([
			changed(FEATURE, 'feature', 'deleted'),
			changed('r-3', 'rule', 'removed'),
			changed('l-1', 'lifecycle', 'restored'),
			changed('n-1', 'noun'),
			changed('n-2', 'noun', 'deleted'),
			changed('story-1', 'story'),
		], outline)
		expect(scopes.map(scope => scope.id)).toEqual(['l-1'])
		expect(deleted).toBe(2)
	})

	it('counts a change set that only edits example rows toward the rows\' Scenario, and that Scenario\'s Feature (W-03f, D357)', () => {
		const { scopes, deleted } = readinessScopes([changed('row-1', 'exampleRow', 'modified', { holder: 's-rule' }), changed('row-2', 'exampleRow', 'added', { holder: 's-rule' }), changed('row-3', 'exampleRow', 'added', { holder: 's-lost' })], outline)
		expect(scopes).toEqual([
			{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: false, rules: 0, scenarios: 1 },
			{ id: 's-lost', kind: 'scenario', title: 'Orphan', changed: true, rules: 0, scenarios: 0 },
		])
		expect(deleted).toBe(0)
	})

	it('treats a row removed from a Scenario that still exists as a change of that Scenario, not as a deleted scope', () => {
		// 拿掉的列：`status: 'removed'`、`deleted: false`，`holder` 是 base 的 Scenario。
		const { scopes, deleted } = readinessScopes([changed('row-1', 'exampleRow', 'removed', { holder: 's-feature' })], outline)
		expect(scopes).toEqual([{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: false, rules: 0, scenarios: 1 }])
		expect(deleted).toBe(0)
		// Scenario 本身也不在了：列跟著它，不列也不數（Scenario 自己數一次）。
		const gone = readinessScopes([changed('s-gone', 'scenario', 'removed'), changed('row-2', 'exampleRow', 'removed', { holder: 's-gone' }), changed('row-3', 'exampleRow', 'deleted', { holder: 's-feature' })], outline)
		expect(gone.scopes).toEqual([])
		expect(gone.deleted).toBe(1)
	})

	it('counts a Rule moved to another Feature toward both Features (21 §5 movedFrom)', () => {
		// 搬到 OTHER_FEATURE 底下（head 的大綱），原本在 FEATURE；內容沒變，`status` 是 `unchanged`。
		const moved = [{ kind: 'feature', id: FEATURE, title: 'Favourites', rules: [] }, { kind: 'feature', id: OTHER_FEATURE, title: 'Archive', rules: [{ id: 'r-1', statement: 'At most ten.' }] }]
		const { scopes } = readinessScopes([changed('r-1', 'rule', 'unchanged', { movedFrom: FEATURE })], moved)
		expect(scopes).toEqual([
			{ id: OTHER_FEATURE, kind: 'feature', title: 'Archive', changed: false, rules: 1, scenarios: 0 },
			{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: false, rules: 1, scenarios: 0 },
		])
		// 原本的 Feature 已經不在大綱裡（刪除了）：只算現在的。
		expect(readinessScopes([changed('r-1', 'rule', 'unchanged', { movedFrom: 'f-gone' })], moved).scopes.map(scope => scope.id)).toEqual([OTHER_FEATURE])
	})

	it('leaves a node out and counts it when it is modified but soft-deleted in head (for example inside a soft-deleted Feature)', () => {
		const { scopes, deleted } = readinessScopes([changed('r-3', 'rule', 'modified', { deleted: true }), changed('s-two', 'scenario', 'modified', { deleted: true }), changed('l-1', 'lifecycle')], outline)
		expect(scopes.map(scope => scope.id)).toEqual(['l-1'])
		expect(deleted).toBe(2)
	})

	it('leaves out changes that cannot change readiness: notes only or order only; a source change still counts', () => {
		const { scopes } = readinessScopes([
			changed(FEATURE, 'feature', 'unchanged', { notesChanged: true }),
			changed('r-1', 'rule', 'unchanged', { reordered: true }),
			changed('l-1', 'lifecycle', 'unchanged', { sourceChanged: true }),
		], outline)
		expect(scopes.map(scope => scope.id)).toEqual(['l-1'])
	})

	it('leaves out a Feature that only moved to another chapter and the chapter list: neither changes the handoff (D477)', () => {
		const { scopes, deleted } = readinessScopes([
			changed(FEATURE, 'feature', 'unchanged', { movedFrom: null, reordered: true }),
			changed('chapters', 'chapters', 'modified', { chapterChanges: { added: [], removed: ['c0'], renamed: [], reordered: false } }),
		], outline)
		expect(scopes).toEqual([])
		expect(deleted).toBe(0)
	})

	it('orders Features, Lifecycles, Rules, then Scenarios, each by title and then ID', () => {
		const { scopes } = readinessScopes([changed('s-lost', 'scenario'), changed('r-orphan', 'rule'), changed('l-1', 'lifecycle'), changed('r-1', 'rule'), changed(OTHER_FEATURE, 'feature')], outline)
		expect(scopes.map(scope => scope.id)).toEqual([OTHER_FEATURE, FEATURE, 'l-1', 'r-orphan', 's-lost'])
	})
})

// 大綱照 `includeDeleted=true` 讀：已軟刪除的節點帶 `deleted: true`，已軟刪除的 Feature 帶著它的 Rule，帶刪除標記的 Rule 也列在所屬的 Feature 底下。
describe('deletions change the handoff of the Features that still exist (P1-27 review)', () => {
	const DELETED_FEATURE = 'f-3'
	const withDeleted = [
		{ kind: 'feature', id: FEATURE, title: 'Favourites', rules: [{ id: 'r-1', statement: 'At most ten.' }, { id: 'r-2', statement: 'Warn at the limit.', deleted: true }] },
		{ kind: 'feature', id: OTHER_FEATURE, title: 'Archive', rules: [{ id: 'r-3', statement: 'Archived ones are hidden.' }] },
		{ kind: 'feature', id: DELETED_FEATURE, title: 'Old', deleted: true, rules: [{ id: 'r-5', statement: 'Old rule.' }, { id: 'r-6', statement: 'Another old rule.' }] },
		{ kind: 'scenario', id: 's-del', title: 'Pin one (deleted)', deleted: true, demonstrates: [FEATURE] },
		{ kind: 'scenario', id: 's-del-rule', title: 'Archive one (deleted)', deleted: true, demonstrates: ['r-3'] },
		{ kind: 'scenario', id: 's-del-old', title: 'Old one (deleted)', deleted: true, demonstrates: [DELETED_FEATURE] },
		{ kind: 'scenario', id: 's-live', title: 'Live', demonstrates: [DELETED_FEATURE, 'r-5', 'r-2'] },
	]

	it('counts a deleted Scenario toward the live Feature it demonstrated, directly or through a Rule', () => {
		const { scopes, deleted } = readinessScopes([changed('s-del', 'scenario', 'deleted'), changed('s-del-rule', 'scenario', 'deleted')], withDeleted)
		expect(scopes).toEqual([
			{ id: OTHER_FEATURE, kind: 'feature', title: 'Archive', changed: false, rules: 0, scenarios: 1 },
			{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: false, rules: 0, scenarios: 1 },
		])
		expect(deleted).toBe(2)
		// 只示範已刪除的 Feature：不列，只數。檔案移除的 Scenario 不在大綱裡，對不到 Feature（已知的限制）。
		const none = readinessScopes([changed('s-del-old', 'scenario', 'deleted'), changed('s-file-gone', 'scenario', 'removed')], withDeleted)
		expect(none).toEqual({ scopes: [], deleted: 2 })
	})

	it('counts a deleted or removed Rule toward its live parent Feature', () => {
		const { scopes, deleted } = readinessScopes([changed('r-2', 'rule', 'deleted', { parent: FEATURE }), changed('r-4', 'rule', 'removed', { parent: OTHER_FEATURE })], withDeleted)
		expect(scopes).toEqual([
			{ id: OTHER_FEATURE, kind: 'feature', title: 'Archive', changed: false, rules: 1, scenarios: 0 },
			{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: false, rules: 1, scenarios: 0 },
		])
		expect(deleted).toBe(2)
	})

	it('counts a Rule moved into a soft-deleted Feature toward the Feature it left', () => {
		const { scopes, deleted } = readinessScopes([changed('r-1', 'rule', 'deleted', { parent: DELETED_FEATURE, movedFrom: FEATURE })], withDeleted)
		expect(scopes).toEqual([{ id: FEATURE, kind: 'feature', title: 'Favourites', changed: false, rules: 1, scenarios: 0 }])
		expect(deleted).toBe(1)
	})

	it('lists nothing for a Feature deleted with its Rules, and counts only the Feature', () => {
		const { scopes, deleted } = readinessScopes([
			changed(DELETED_FEATURE, 'feature', 'deleted'),
			changed('r-5', 'rule', 'deleted', { parent: DELETED_FEATURE }),
			changed('r-6', 'rule', 'deleted', { parent: DELETED_FEATURE }),
		], withDeleted)
		expect(scopes).toEqual([])
		expect(deleted).toBe(1)
	})

	it('never turns a deleted outline entry into a scope or a Rule\'s Feature', () => {
		// 已軟刪除的 Feature 和它的 Rule、帶刪除標記的 Rule 都對不到：還在的 Scenario 只能自己當範圍。
		expect(readinessScopes([changed('s-live', 'scenario')], withDeleted).scopes).toEqual([{ id: 's-live', kind: 'scenario', title: 'Live', changed: true, rules: 0, scenarios: 0 }])
		// 已軟刪除的 Rule 被改（在 base 就已經刪除）：不當範圍，也不算進任何 Feature。
		expect(readinessScopes([changed('r-5', 'rule', 'modified', { deleted: true, parent: DELETED_FEATURE }), changed('s-del', 'scenario', 'modified', { deleted: true })], withDeleted)).toEqual({ scopes: [], deleted: 2 })
		// 從已軟刪除的 Scenario 拿掉的列：Scenario 不算被改。
		expect(readinessScopes([changed('row-1', 'exampleRow', 'removed', { holder: 's-del' })], withDeleted)).toEqual({ scopes: [], deleted: 0 })
	})

	it('drops deleted entries and deleted Rules from the outline used for names', () => {
		expect(liveOutline(withDeleted).map(entry => [entry.id, (entry.rules ?? []).map(rule => rule.id)])).toEqual([
			[FEATURE, ['r-1']],
			[OTHER_FEATURE, ['r-3']],
			['s-live', []],
		])
	})
})

const READINESS: HandoffReadiness = { blocking: [], advisory: [] }
const scopes = Array.from({ length: 45 }, (_, index) => ({ id: `scope-${String(index).padStart(2, '0')}` }))
const ok = (version: string): ReadinessResult<string> => ({ version, readiness: READINESS })
const failed = (version: string): ReadinessResult<string> => ({ version, error: 'boom' })

describe('checking in batches, and results going out of date (owner decision 2026-12-16)', () => {
	it('checks at most a fixed number of scopes per press', () => {
		expect(READINESS_BATCH_SIZE).toBe(20)
		expect(nextBatch(scopes, new Map(), 'v1')).toEqual(scopes.slice(0, 20))
	})

	it('offers the next batch after the checked ones, and says how many are left', () => {
		const results = new Map(scopes.slice(0, 20).map(scope => [scope.id, ok('v1')]))
		expect(nextBatch(scopes, results, 'v1')).toEqual(scopes.slice(20, 40))
		expect(readinessProgress(scopes, results, 'v1')).toEqual({ fresh: 20, stale: 0, remaining: 25 })
		const all = new Map(scopes.map(scope => [scope.id, ok('v1')]))
		expect(nextBatch(scopes, all, 'v1')).toEqual([])
		expect(readinessProgress(scopes, all, 'v1')).toEqual({ fresh: 45, stale: 0, remaining: 0 })
	})

	it('marks results read at another version as out of date and checks them again first', () => {
		const results = new Map(scopes.slice(0, 3).map(scope => [scope.id, ok('v1')]))
		expect(isFresh(results.get(scopes[0]!.id), 'v1')).toBe(true)
		expect(isFresh(results.get(scopes[0]!.id), 'v2')).toBe(false)
		expect(isFresh(undefined, 'v1')).toBe(false)
		expect(readinessProgress(scopes.slice(0, 5), results, 'v2')).toEqual({ fresh: 0, stale: 3, remaining: 5 })
		expect(nextBatch(scopes.slice(0, 5), results, 'v2', 2)).toEqual(scopes.slice(0, 2))
	})

	it('tries a scope whose read failed again, without counting it as checked', () => {
		const results = new Map([[scopes[0]!.id, failed('v1')], [scopes[1]!.id, ok('v1')]])
		expect(nextBatch(scopes.slice(0, 3), results, 'v1')).toEqual([scopes[0], scopes[2]])
		expect(readinessProgress(scopes.slice(0, 3), results, 'v1')).toEqual({ fresh: 1, stale: 0, remaining: 2 })
	})
})

const entry = (kind: ReadinessEntry['kind'], extra: Partial<ReadinessEntry> = {}): ReadinessEntry => ({ kind, finding: { code: `code.${kind}`, node: 'r-1', path: '/' }, message: kind, ...extra })

describe('summarising one scope\'s readiness (18 §2, 11 §7.4, D265)', () => {
	const readiness: HandoffReadiness = {
		blocking: [entry('knownContradiction'), entry('openBlockingThread', { thread: 't-1' })],
		advisory: [entry('knownContradiction', { waiver: 't-2' }), entry('coverageGap'), entry('unfinished')],
	}

	it('counts blocking and advisory entries, and the advisory ones a Decision waives', () => {
		expect(summariseReadiness(readiness)).toEqual({ blocking: 2, advisory: 3, waived: 1 })
		expect(summariseReadiness({ blocking: [], advisory: [] })).toEqual({ blocking: 0, advisory: 0, waived: 0 })
	})

	it('groups blocking before advisory, keeps the server\'s order, and leaves empty groups out', () => {
		expect(readinessGroups(readiness)).toEqual([{ severity: 'blocking', entries: readiness.blocking }, { severity: 'advisory', entries: readiness.advisory }])
		expect(readinessGroups({ blocking: [], advisory: readiness.advisory })).toEqual([{ severity: 'advisory', entries: readiness.advisory }])
	})

	it('labels each kind the server sends, and falls back for one it does not know yet', () => {
		for (const kind of ['knownContradiction', 'unfinished', 'checkIncomplete', 'coverageGap', 'openBlockingThread', 'danglingLink', 'validationError', 'information'] as const)
			expect(entryKindKey(kind)).toBe(kind)
		expect(entryKindKey('somethingNew')).toBe('other')
	})

	it('has a label for every kind and for both groups in both locales (the panel builds these keys at run time)', () => {
		for (const locale of ['en-US', 'zh-TW']) {
			const catalog = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'app', 'i18n', 'locales', `${locale}.json`), 'utf8')) as { changeSet: { readiness: { kind: Record<string, string>; group: Record<string, string>; groupHint: Record<string, string> } } }
			const { kind, group, groupHint } = catalog.changeSet.readiness
			expect(Object.keys(kind).sort(), locale).toEqual(['checkIncomplete', 'coverageGap', 'danglingLink', 'information', 'knownContradiction', 'openBlockingThread', 'other', 'unfinished', 'validationError'])
			expect(Object.keys(group).sort(), locale).toEqual(['advisory', 'blocking'])
			expect(Object.keys(groupHint).sort(), locale).toEqual(['advisory', 'blocking'])
		}
	})

	it('says in both locales that unreadable Workspace settings stop a formal handoff although they are advisory (D578 (1))', () => {
		for (const [locale, refused] of [['en-US', /unless[^.]*Workspace settings cannot be read/u], ['zh-TW', /讀不到 Workspace 設定[^。]*例外/u]] as const) {
			const catalog = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'app', 'i18n', 'locales', `${locale}.json`), 'utf8')) as { changeSet: { readiness: { groupHint: Record<string, string> } }; diagnostics: { handoff: Record<string, string> } }
			expect(catalog.changeSet.readiness.groupHint.advisory, locale).toMatch(refused)
			expect(catalog.diagnostics.handoff.settings_unreadable, locale).toMatch(locale === 'zh-TW' ? /不能正式交接/u : /formal handoff is refused/u)
		}
	})
})

// 18 §2、D483 (5)：readiness 的項目可以不屬於節點；面板顯示節點，沒有節點時顯示檔名。
describe('where an entry is shown (18 §2, D483 (5))', () => {
	it('shows the node of an entry on a node, and the file of one that is not on a node', () => {
		expect(entryLocation({ finding: { code: 'x', node: 'r-1', path: '/a' } })).toEqual({ node: 'r-1' })
		expect(entryLocation({ finding: { code: 'handoff.settings_unreadable', file: 'workspace.json', path: '/handoff/blockingCoverageGaps' } })).toEqual({ file: 'workspace.json' })
		expect(entryLocation({ finding: { code: 'x', path: '/' } })).toBeUndefined()
	})
})
