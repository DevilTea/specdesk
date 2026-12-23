import { describe, expect, it } from 'vitest'
import { buildOutlineTree, cellText, filterGlossary, outlineFeatures, sortGlossary, cjkGap, decisionTableLayout, foldCopula, outlineNames, outlinePathsTo, relationLayout, relationNodeKind, relationPairs, RELATION_GRAPH_HEIGHT, RELATION_GRAPH_WIDTH, RELATION_KIND_ICONS, shortLabel, specNodeKind, tightenReplaced } from '../app/utils/spec-view'
import type { OutlineEntryView } from '../src/server/projects/semantic-views'

// 驗收依據（W-03i1，docs/plan/phase-1.md 的 W-03i1 列和 P1-26；11 §6、11 §8）。語意規格畫面把伺服器的資料排成畫面的純函式；
// 畫面本身（瀏覽器）在 workbench-spec-browser.test.ts。
// (1) 規格大綱（11 §6〔共識：D457、D460〕）：使用者目標區（Story → 它推動的 Feature）、正文照章的順序（章 → Feature → Rule，未分章最後），
//     Scenario 不在大綱裡；附錄 A 詞彙表（zh-TW 排序規則，同值照 key；篩選比對名稱和 key）、附錄 B 狀態模型。
// (2) 決策表：伺服器的 key 檢視排成一欄一個輸入、一欄一個輸出；沒寫的格是任何值；儲存格的區間和聯集寫得出來。
// (3) 局部關聯圖：同一對節點一條線；位置固定、落在圖裡、不重疊。

const rule = (id: string, statement: string, rank = 'a') => ({ id, rank, statement })
// 伺服器已經照章和 rank 排好 Feature（D460）：f3 在章 c1，f1 在章 c2，f2 沒有分章，f4 的章不在清單裡。
const ENTRIES: readonly OutlineEntryView[] = [
	{ kind: 'story', id: 'st1', title: '住戶進門', motivates: ['f1', 'gone', 'f1'] },
	{ kind: 'story', id: 'st2', title: '管理員巡邏', motivates: ['f1', 'f3'] },
	{ kind: 'feature', id: 'f3', title: '刷卡紀錄', chapter: 'c1', rules: [] },
	{ kind: 'feature', id: 'f1', title: '門禁', chapter: 'c2', rules: [rule('r1', '只有住戶能開門。'), rule('r2', '訪客不行。', 'b')] },
	{ kind: 'feature', id: 'f2', title: '訪客登記', rules: [] },
	{ kind: 'feature', id: 'f4', title: '舊章的功能', chapter: 'c-gone', rules: [] },
	{ kind: 'scenario', id: 's1', title: '住戶刷卡', demonstrates: ['r1', 'f1'] },
	{ kind: 'noun', id: 'n1', title: '角色', key: 'role' },
	{ kind: 'noun', id: 'n2', title: '住戶', key: 'resident' },
	{ kind: 'noun', id: 'n3', title: 'Card', key: 'card' },
	{ kind: 'noun', id: 'n4', title: '住戶', key: 'household' },
	{ kind: 'lifecycle', id: 'l1', title: '門' },
	{ kind: 'operation', id: 'o1', title: '關門', key: 'closeDoor' },
	{ kind: 'operation', id: 'o2', title: '開門', key: 'openDoor' },
]
const CHAPTERS = [{ id: 'c2', title: '開門' }, { id: 'c1', title: '紀錄' }, { id: 'c3', title: '空的章' }]

describe('semantic spec outline (P1-26, 11 §6「規格大綱」, D457, D460)', () => {
	it('puts the user goals first: every Story links to the Features it motivates, once each', () => {
		const tree = buildOutlineTree(ENTRIES, CHAPTERS)
		expect(tree.goals.map(story => [story.id, story.features.map(feature => feature.id)])).toEqual([['st1', ['f1']], ['st2', ['f1', 'f3']]])
	})

	it('lays the body out as chapters → Feature → Rule in the chapter list\'s order, Ungrouped last (including a Feature whose chapter is gone), and leaves Scenarios out', () => {
		const tree = buildOutlineTree(ENTRIES, CHAPTERS)
		expect(tree.chapters.map(chapter => [chapter.title, chapter.features.map(feature => feature.id)])).toEqual([['開門', ['f1']], ['紀錄', ['f3']], ['空的章', []]])
		expect(tree.ungrouped.map(feature => feature.id)).toEqual(['f2', 'f4'])
		expect(tree.chapters[0]!.features[0]!.rules).toEqual([{ id: 'r1', statement: '只有住戶能開門。' }, { id: 'r2', statement: '訪客不行。' }])
		expect(JSON.stringify(tree)).not.toContain('s1')
		expect(outlineFeatures(tree).map(feature => feature.id)).toEqual(['f1', 'f3', 'f2', 'f4'])
		// 沒有章的清單：全部在未分章，照伺服器給的順序。
		expect(buildOutlineTree(ENTRIES).ungrouped.map(feature => feature.id)).toEqual(['f3', 'f1', 'f2', 'f4'])
	})

	it('sorts the glossary (appendix A) by title with the zh-TW collator, ties by key, and filters on title and key', () => {
		const tree = buildOutlineTree(ENTRIES, CHAPTERS)
		const collator = new Intl.Collator('zh-TW')
		const expected = ['n1', 'n2', 'n3', 'n4'].map(id => ENTRIES.find(entry => entry.id === id)!).sort((a, b) => collator.compare(a.title, b.title) || (a.key! < b.key! ? -1 : 1)).map(entry => entry.id)
		expect(tree.nouns.map(noun => noun.id)).toEqual(expected)
		// 同名的「住戶」照 key：household 在 resident 前面。
		expect(tree.nouns.map(noun => noun.id).indexOf('n4')).toBeLessThan(tree.nouns.map(noun => noun.id).indexOf('n2'))
		expect(filterGlossary(tree.nouns, '住戶').map(noun => noun.id)).toEqual(['n4', 'n2'])
		expect(filterGlossary(tree.nouns, 'ROLE').map(noun => noun.id)).toEqual(['n1'])
		expect(filterGlossary(tree.nouns, ' card ').map(noun => noun.id)).toEqual(['n3'])
		expect(filterGlossary(tree.nouns, '  ')).toBe(tree.nouns)
		expect(sortGlossary([{ id: 'b', title: '甲', key: 'k' }, { id: 'a', title: '甲', key: 'k' }]).map(noun => noun.id)).toEqual(['a', 'b'])
		expect(tree.lifecycles).toEqual([{ id: 'l1', title: '門' }])
	})

	it('lists operations in appendix C, sorted like the glossary (D463)', () => {
		const tree = buildOutlineTree(ENTRIES, CHAPTERS)
		const collator = new Intl.Collator('zh-TW')
		expect(tree.operations.map(operation => operation.id)).toEqual(['o1', 'o2'].sort((a, b) => collator.compare(ENTRIES.find(entry => entry.id === a)!.title, ENTRIES.find(entry => entry.id === b)!.title)))
		expect(tree.operations.find(operation => operation.id === 'o2')).toEqual({ id: 'o2', title: '開門', key: 'openDoor' })
		expect(outlineNames(ENTRIES).get('o1')).toEqual({ kind: 'operation', title: '關門' })
	})

	it('keeps deletion marks and survives an empty outline', () => {
		expect(buildOutlineTree([])).toEqual({ goals: [], chapters: [], ungrouped: [], nouns: [], lifecycles: [], operations: [] })
		const tree = buildOutlineTree([{ kind: 'feature', id: 'f', title: '舊功能', deleted: true, rules: [{ ...rule('r', '舊規則'), deleted: true }] }])
		expect(tree.ungrouped[0]).toMatchObject({ deleted: true, rules: [{ id: 'r', deleted: true }] })
	})

	it('names every node, Rules by their statement', () => {
		const names = outlineNames(ENTRIES)
		expect(names.get('r2')).toEqual({ kind: 'rule', title: '訪客不行。' })
		expect(names.get('l1')).toEqual({ kind: 'lifecycle', title: '門' })
		expect(names.has('gone')).toBe(false)
	})

	it('opens the Feature that holds a selected Rule', () => {
		const tree = buildOutlineTree(ENTRIES, CHAPTERS)
		expect(outlinePathsTo(tree, 'r2')).toEqual(['f1'])
		expect(outlinePathsTo(tree, 'f1')).toEqual([])
		expect(outlinePathsTo(tree, 'n1')).toEqual([])
	})


	it('maps unknown kinds to the missing kind', () => {
		expect(specNodeKind('rule')).toBe('rule')
		expect(specNodeKind('missing')).toBe('missing')
		expect(specNodeKind('toString')).toBe('missing')
		expect(specNodeKind('')).toBe('missing')
	})
})

describe('decision table layout (P1-26, 11 §8)', () => {
	const TABLE = {
		id: 't', key: 'access', hitPolicy: 'unique',
		inputs: [{ id: 'c1', source: 'role' }, { id: 'c2', source: { noun: '01a2755a-0000-7000-8000-000000000001' } }, { id: 'c3', source: { lifecycleId: 'l1', member: ['door', 'lock'] } }],
		outputs: [{ id: 'o1', key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }, { id: 'o2', key: 'fee', title: '費用' }],
		rules: [
			{ id: 'x1', key: 'admin', title: '管理員', when: { role: 'admin', 'door.lock': ['open', 'closed'] }, then: { allowed: 'yes', fee: '0' } },
			{ id: 'x2', key: 'guest', when: { ROLE: 'guest', c2: { gte: '1', lt: '5' } }, then: { allowed: 'no' } },
			{ id: 'x3', key: 'rest', then: { allowed: 'no' } },
		],
	}

	it('lays out one column per input and output, matching when keys by display name or column ID', () => {
		const layout = decisionTableLayout(TABLE)!
		expect(layout).toMatchObject({ key: 'access', hitPolicy: 'unique' })
		expect(layout.inputs).toEqual([{ id: 'c1', label: 'role' }, { id: 'c2', label: '01a2755a-0000-7000-8000-000000000001' }, { id: 'c3', label: 'door.lock', lifecycleId: 'l1' }])
		expect(layout.outputs).toEqual([{ key: 'allowed' }, { key: 'fee', title: '費用' }])
		expect(layout.rows.map(row => [row.key, row.title, row.when, row.then])).toEqual([
			['admin', '管理員', ['admin', undefined, ['open', 'closed']], ['yes', '0']],
			// 顯示名稱不分大小寫；也可以寫欄的 ID。
			['guest', undefined, ['guest', { gte: '1', lt: '5' }, undefined], ['no', undefined]],
			// 沒有 when：每一格都是任何值。
			['rest', undefined, [undefined, undefined, undefined], ['no', undefined]],
		])
	})

	it('names a root-FSM Lifecycle column from the server\'s column names, and does not guess without them', () => {
		// 根是 FSM 的 Lifecycle 欄：顯示名稱（根機器的 key）不在表的資料裡，伺服器另外給。
		const one = { key: 'k', hitPolicy: 'first', inputs: [{ id: 'c1', source: { lifecycleId: 'l1' } }], outputs: [{ key: 'out' }], rules: [{ key: 'a', when: { Door: 'opened' }, then: { out: true } }] }
		const single = decisionTableLayout(one, [{ id: 'c1', key: 'door', display: 'door' }])!
		expect(single.inputs).toEqual([{ id: 'c1', label: 'door', lifecycleId: 'l1' }])
		expect(single.rows[0]!.when).toEqual(['opened'])
		// 顯示名稱和別的欄撞在一起時伺服器用欄的 ID 當 key：欄頭照樣寫顯示名稱。
		const byId = decisionTableLayout({ ...one, rules: [{ key: 'a', when: { c1: 'opened' }, then: { out: true } }] }, [{ id: 'c1', key: 'c1', display: 'door' }])!
		expect(byId.inputs).toEqual([{ id: 'c1', label: 'door', lifecycleId: 'l1' }])
		expect(byId.rows[0]!.when).toEqual(['opened'])
		// 沒有伺服器給的名稱：就算只有一欄、只有一個對不上的 key 也不猜。
		expect(decisionTableLayout(one)!.inputs).toEqual([{ id: 'c1', label: '', lifecycleId: 'l1' }, { id: 'Door', label: 'Door' }])
		// 兩欄沒有名稱、只有一個對不上的 key：不猜是哪一欄，另外列成一欄。
		const unclear = decisionTableLayout({ key: 'k', hitPolicy: 'first', inputs: [{ id: 'c1', source: { lifecycleId: 'l1' } }, { id: 'c2', source: { lifecycleId: 'l2' } }], outputs: [{ key: 'out' }], rules: [{ key: 'a', when: { door: 'opened' }, then: { out: true } }] })!
		expect(unclear.inputs).toEqual([{ id: 'c1', label: '', lifecycleId: 'l1' }, { id: 'c2', label: '', lifecycleId: 'l2' }, { id: 'door', label: 'door' }])
		expect(unclear.rows[0]!.when).toEqual([undefined, undefined, 'opened'])
	})

	it('never puts a value under the wrong Lifecycle column: without the server\'s column names it does not guess, with them every key lands on its column', () => {
		// 兩個根是 FSM 的 Lifecycle 欄；規則裡 key 第一次出現的順序（gate、door）和欄的順序（door、gate）相反。
		const table = {
			key: 'k',
			hitPolicy: 'first',
			inputs: [{ id: 'c1', source: { lifecycleId: 'l-door' } }, { id: 'c2', source: { lifecycleId: 'l-gate' } }],
			outputs: [{ key: 'out' }],
			rules: [{ key: 'a', when: { gate: 'open' }, then: { out: true } }, { key: 'b', when: { door: 'closed', gate: 'closed' }, then: { out: false } }],
		}
		const blind = decisionTableLayout(table)!
		expect(blind.inputs).toEqual([{ id: 'c1', label: '', lifecycleId: 'l-door' }, { id: 'c2', label: '', lifecycleId: 'l-gate' }, { id: 'gate', label: 'gate' }, { id: 'door', label: 'door' }])
		expect(blind.rows.map(row => row.when)).toEqual([[undefined, undefined, 'open', undefined], [undefined, undefined, 'closed', 'closed']])
		const named = decisionTableLayout(table, [{ id: 'c1', key: 'door', display: 'door' }, { id: 'c2', key: 'gate', display: 'gate' }])!
		expect(named.inputs).toEqual([{ id: 'c1', label: 'door', lifecycleId: 'l-door' }, { id: 'c2', label: 'gate', lifecycleId: 'l-gate' }])
		expect(named.rows.map(row => row.when)).toEqual([[undefined, 'open'], ['closed', 'closed']])
	})

	it('accepts a bare source as a column and refuses a malformed table', () => {
		const bare = decisionTableLayout({ key: 'k', hitPolicy: 'unique', inputs: ['role'], outputs: [], rules: [{ key: 'a', when: { role: 'x' }, then: {} }, 'junk'] })!
		expect(bare.inputs).toEqual([{ id: '0', label: 'role' }])
		expect(bare.rows).toEqual([{ id: '0', key: 'a', when: ['x'], then: [] }])
		for (const broken of [undefined, null, 'text', [], {}, { inputs: [], outputs: [] }, { inputs: {}, outputs: [], rules: [] }]) expect(decisionTableLayout(broken)).toBeUndefined()
	})

	it('writes cells the way a reader expects (11 §8)', () => {
		const ZH = { or: '或', none: '沒有值', some: '有值' }
		const EN = { or: 'or', none: 'no value', some: 'has a value' }
		expect(cellText('admin', ZH)).toBe('admin')
		expect(cellText(true, ZH)).toBe('true')
		expect(cellText(['admin', 'guest'], ZH)).toBe('admin 或 guest')
		expect(cellText({ gte: '1', lt: '5' }, EN)).toBe('[1, 5)')
		expect(cellText({ gt: '1', lte: '5' }, EN)).toBe('(1, 5]')
		expect(cellText({ gte: '18' }, EN)).toBe('≥ 18')
		expect(cellText({ gt: '18' }, EN)).toBe('> 18')
		expect(cellText({ lte: '9.5' }, EN)).toBe('≤ 9.5')
		expect(cellText({ lt: '0' }, EN)).toBe('< 0')
		expect(cellText([{ lt: '0' }, { gte: '10' }], EN)).toBe('< 0 or ≥ 10')
		// 有沒有值（D498 (1)）。
		expect(cellText({ absent: true }, ZH)).toBe('沒有值')
		expect(cellText([{ absent: false }], EN)).toBe('has a value')
		expect(cellText([{ absent: true }, { lt: '50' }], ZH)).toBe('沒有值 或 < 50')
		// 看不懂的形狀照 JSON 寫出來，不吞掉。
		expect(cellText({ odd: 1 }, EN)).toBe('{"odd":1}')
	})
})

describe('local relation graph layout (P1-26, 11 §6, D142)', () => {
	const edge = (from: string, to: string, relation = 'demonstrates') => ({ from, to, relation, category: 'relation' as const })

	it('draws one line per pair of nodes, whatever the direction', () => {
		const pairs = relationPairs([edge('a', 'b'), edge('b', 'a', 'derivedFrom'), edge('a', 'c'), edge('a', 'b', 'constrains')])
		expect(pairs.map(pair => [pair.a, pair.b, pair.edges.map(item => item.relation)])).toEqual([['a', 'b', ['demonstrates', 'derivedFrom', 'constrains']], ['a', 'c', ['demonstrates']]])
		expect(relationPairs([])).toEqual([])
	})

	it('puts the centre in the middle and every node inside the picture, without overlap', () => {
		const nodes = [{ id: 'c', distance: 0 }, ...Array.from({ length: 8 }, (_, index) => ({ id: `n${index}`, distance: 1 })), ...Array.from({ length: 12 }, (_, index) => ({ id: `m${index}`, distance: 2 }))]
		const edges = [...Array.from({ length: 8 }, (_, index) => edge(`n${index}`, 'c')), ...Array.from({ length: 12 }, (_, index) => edge(`m${index}`, `n${index % 8}`))]
		const points = relationLayout('c', nodes, edges)
		expect(points.get('c')).toEqual({ x: RELATION_GRAPH_WIDTH / 2, y: RELATION_GRAPH_HEIGHT / 2 })
		expect(points.size).toBe(21)
		const seen = new Set<string>()
		for (const [id, point] of points) {
			expect(point.x, id).toBeGreaterThanOrEqual(20)
			expect(point.x, id).toBeLessThanOrEqual(RELATION_GRAPH_WIDTH - 20)
			expect(point.y, id).toBeGreaterThanOrEqual(20)
			// 標籤在節點下面，底下要留位置。
			expect(point.y, id).toBeLessThanOrEqual(RELATION_GRAPH_HEIGHT - 30)
			seen.add(`${point.x},${point.y}`)
		}
		expect(seen.size).toBe(points.size)
		// 同樣的輸入算出同樣的位置。
		expect([...relationLayout('c', nodes, edges)]).toEqual([...points])
	})

	it('uses the whole picture when there is only one ring, and stands alone with no neighbours', () => {
		const alone = relationLayout('c', [{ id: 'c', distance: 0 }], [])
		expect([...alone.keys()]).toEqual(['c'])
		const ring = relationLayout('c', [{ id: 'c', distance: 0 }, { id: 'a', distance: 1 }, { id: 'b', distance: 1 }], [edge('a', 'c'), edge('c', 'b')])
		expect(ring.get('a')).toEqual({ x: RELATION_GRAPH_WIDTH / 2, y: RELATION_GRAPH_HEIGHT / 2 - 150 })
		expect(ring.get('b')).toEqual({ x: RELATION_GRAPH_WIDTH / 2, y: RELATION_GRAPH_HEIGHT / 2 + 150 })
	})

	it('tells spec nodes from other resources and from targets that do not exist (11 §6: which resources a node touches)', () => {
		// 語意規格的節點照自己的種類；別的有索引的資源（fixture 這些）是「其他資源」；不存在的目標不管伺服器寫它是什麼種類都是「找不到」。
		expect(relationNodeKind({ kind: 'rule' })).toBe('rule')
		expect(relationNodeKind({ kind: 'lifecycle' })).toBe('lifecycle')
		expect(relationNodeKind({ kind: 'fixture' })).toBe('other')
		expect(relationNodeKind({ kind: 'view' })).toBe('other')
		expect(relationNodeKind({ kind: 'missing' })).toBe('other')
		expect(relationNodeKind({ kind: 'rule', missing: true })).toBe('missing')
		expect(relationNodeKind({ kind: 'toString' })).toBe('other')
		for (const kind of ['rule', 'fixture', 'toString'] as const) expect(RELATION_KIND_ICONS[relationNodeKind({ kind })]).toMatch(/^i-lucide-/u)
	})

	it('shortens long labels by character, not by code unit', () => {
		expect(shortLabel('門禁')).toBe('門禁')
		expect(shortLabel('一二三四五六七八九十一二三四')).toBe('一二三四五六七八九十一二三四')
		expect(shortLabel('一二三四五六七八九十一二三四五')).toBe('一二三四五六七八九十一二三…')
		expect(shortLabel('😀😀😀😀', 3)).toBe('😀😀…')
	})
})

describe('spacing between Chinese and Latin text in reading sentences (D435 (4))', () => {
	it('puts a space between CJK characters and letters or digits, never next to punctuation', () => {
		expect(cjkGap('是', '0')).toBe(true)
		expect(cjkGap('d', '時')).toBe(true)
		expect(cjkGap('0', '、')).toBe(false)
		expect(cjkGap('：', 'm')).toBe(false)
		expect(cjkGap('」', 'm')).toBe(false)
		expect(cjkGap('是', '是')).toBe(false)
		expect(cjkGap('a', 'b')).toBe(false)
		expect(cjkGap(undefined, '0')).toBe(false)
		expect(cjkGap('0', undefined)).toBe(false)
	})

	it('drops the space left for true or false once a filled boolean reads as 是 or 否, and keeps every other space', () => {
		expect(tightenReplaced(['這個分類的核准規則滿足是 ', '否', ' 。'], [false, true, false])).toEqual(['這個分類的核准規則滿足是', '否', '。'])
		expect(tightenReplaced(['satisfied is ', 'no', ' here'], [false, true, false])).toEqual(['satisfied is ', 'no', ' here'])
		expect(tightenReplaced(['狀態是 ', 'merged'], [false, true])).toEqual(['狀態是 ', 'merged'])
		expect(tightenReplaced(['需要 ', '核准數', ' 是 ', '否'], [false, false, false, true], [false, true, false, false])).toEqual(['需要 ', '核准數', ' 是', '否'])
		expect(tightenReplaced(['核准數', ' ', '否'], [false, false, true], [true, false, false])).toEqual(['核准數', '', '否'])
		expect(tightenReplaced(['是 ', '否'], [false, true], [true, false])).toEqual(['是 ', '否'])
	})

	it('writes the 是 before a filled boolean as a colon, so it does not read as the question word 是否', () => {
		expect(foldCopula(['這個分類的核准規則滿足是 ', '否', '。'], [false, true, false])).toEqual(['這個分類的核准規則滿足：', '否', '。'])
		expect(foldCopula(['滿足是', '是'], [false, true])).toEqual(['滿足：', '是'])
		expect(foldCopula(['需要 ', '核准數', ' 是 ', '否'], [false, false, false, true], [false, true, false, false])).toEqual(['需要 ', '核准數', '：', '否'])
		expect(foldCopula(['是 ', '否'], [false, true], [true, false])).toEqual(['是 ', '否'])
		expect(foldCopula(['狀態是 ', 'merged'], [false, false])).toEqual(['狀態是 ', 'merged'])
		expect(foldCopula(['satisfied is ', 'no'], [false, true])).toEqual(['satisfied is ', 'no'])
		const folded = foldCopula(['這個分類的核准規則滿足是 ', '否'], [false, true])
		expect(tightenReplaced(folded, [false, true]).join('')).toBe('這個分類的核准規則滿足：否')
	})
})
