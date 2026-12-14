import { describe, expect, it } from 'vitest'
import { STATE_NODE_HEIGHT, STATE_NODE_WIDTH, stateDiagramLayout, type DiagramState, type DiagramTransition } from '../app/utils/state-diagram'

// 驗收依據（W-03i2，docs/plan/phase-1.md 的 W-03i2 列和 P1-26；11 §7.5）。狀態圖的排版只算位置，不決定模型的意思：
// (1) 伺服器給的每個狀態都畫出來，初始狀態在最左邊並且標出來，結束狀態標出來；
// (2) 宣告的每個轉換都在某一條線上：同一對狀態、同一個方向收成一條線，事件不重複；來回兩條線不疊在一起；
// (3) 狀態不重疊、都落在圖裡；指到不存在的狀態的轉換不畫（那是診斷的事）；同樣的輸入算出同樣的結果。

const state = (id: string, final = false): DiagramState => ({ id, label: id, ...(final ? { final } : {}) })
const move = (source: string, label: string, target: string): DiagramTransition => ({ source, target, label })

const ORDER_STATES = [state('draft'), state('paid'), state('shipped'), state('cancelled', true), state('done', true)]
const ORDER_MOVES = [move('draft', 'pay', 'paid'), move('draft', 'cancel', 'cancelled'), move('paid', 'ship', 'shipped'), move('paid', 'refund', 'cancelled'), move('paid', 'void', 'cancelled'), move('shipped', 'receive', 'done'), move('shipped', 'return', 'paid'), move('paid', 'note', 'paid')]

const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => Math.abs(a.x - b.x) < STATE_NODE_WIDTH && Math.abs(a.y - b.y) < STATE_NODE_HEIGHT

describe('state diagram layout (P1-26, 11 §7.5)', () => {
	it('draws every state once, the initial one leftmost and marked, final ones marked', () => {
		const layout = stateDiagramLayout(ORDER_STATES, ORDER_MOVES, 'draft')
		expect(layout.nodes.map(node => node.id).sort()).toEqual(['cancelled', 'done', 'draft', 'paid', 'shipped'])
		expect(layout.nodes.filter(node => node.initial).map(node => node.id)).toEqual(['draft'])
		expect(layout.nodes.filter(node => node.final).map(node => node.id).sort()).toEqual(['cancelled', 'done'])
		const draft = layout.nodes.find(node => node.id === 'draft')!
		for (const node of layout.nodes) expect(node.x).toBeGreaterThanOrEqual(draft.x)
		// 初始狀態的箭頭停在初始狀態的左緣。
		expect(layout.start).toEqual({ x1: draft.x - STATE_NODE_WIDTH / 2 - 26, y1: draft.y, x2: draft.x - STATE_NODE_WIDTH / 2, y2: draft.y })
	})

	it('puts a state in the column of the fewest steps from the initial state', () => {
		const layout = stateDiagramLayout(ORDER_STATES, ORDER_MOVES, 'draft')
		const x = new Map(layout.nodes.map(node => [node.id, node.x]))
		// draft → paid、cancelled（一步）→ shipped（兩步）→ done（三步）。
		expect(x.get('paid')).toBe(x.get('cancelled'))
		expect(x.get('draft')!).toBeLessThan(x.get('paid')!)
		expect(x.get('paid')!).toBeLessThan(x.get('shipped')!)
		expect(x.get('shipped')!).toBeLessThan(x.get('done')!)
	})

	it('keeps states apart and inside the drawing', () => {
		const layout = stateDiagramLayout(ORDER_STATES, ORDER_MOVES, 'draft')
		for (const [index, a] of layout.nodes.entries()) {
			expect(a.x - STATE_NODE_WIDTH / 2).toBeGreaterThanOrEqual(0)
			expect(a.x + STATE_NODE_WIDTH / 2).toBeLessThanOrEqual(layout.width)
			expect(a.y - STATE_NODE_HEIGHT / 2).toBeGreaterThanOrEqual(0)
			expect(a.y + STATE_NODE_HEIGHT / 2).toBeLessThanOrEqual(layout.height)
			for (const b of layout.nodes.slice(index + 1)) expect(overlaps(a, b), `${a.id} / ${b.id}`).toBe(false)
		}
	})

	it('shows every declared transition on a line: one line per ordered pair, events in declared order without repeats', () => {
		const layout = stateDiagramLayout(ORDER_STATES, [...ORDER_MOVES, move('paid', 'refund', 'cancelled')], 'draft')
		const lines = layout.edges.map(edge => [edge.source, edge.target, edge.labels])
		expect(lines).toEqual([
			['draft', 'paid', ['pay']],
			['draft', 'cancelled', ['cancel']],
			['paid', 'shipped', ['ship']],
			['paid', 'cancelled', ['refund', 'void']],
			['shipped', 'done', ['receive']],
			['shipped', 'paid', ['return']],
			['paid', 'paid', ['note']],
		])
		for (const transition of ORDER_MOVES) expect(layout.edges.some(edge => edge.source === transition.source && edge.target === transition.target && edge.labels.includes(transition.label)), transition.label).toBe(true)
		expect(new Set(layout.edges.map(edge => edge.key)).size).toBe(layout.edges.length)
		// 自己到自己的轉換是一個圈；其他的是一條曲線。
		expect(layout.edges.filter(edge => edge.self).map(edge => edge.labels)).toEqual([['note']])
		expect(layout.edges.find(edge => edge.self)!.path).toMatch(/^M [\d.-]+ [\d.-]+ C /u)
		for (const edge of layout.edges.filter(item => !item.self)) expect(edge.path).toMatch(/^M [\d.-]+ [\d.-]+ Q [\d.-]+ [\d.-]+ [\d.-]+ [\d.-]+$/u)
	})

	it('does not draw the two directions between the same states on top of each other', () => {
		const layout = stateDiagramLayout([state('closed'), state('opened')], [move('closed', 'open', 'opened'), move('opened', 'close', 'closed')], 'closed')
		const [there, back] = layout.edges
		expect(there!.path).not.toBe(back!.path)
		// 兩條線各往自己行進方向的左邊彎：一條在上、一條在下，標籤也分開。
		expect(there!.labelY).toBeLessThan(back!.labelY)
		expect(Math.abs(there!.labelY - back!.labelY)).toBeGreaterThan(20)
	})

	it('still draws states the initial state cannot reach, in the last column', () => {
		const layout = stateDiagramLayout([state('a'), state('b'), state('island')], [move('a', 'go', 'b')], 'a')
		const x = new Map(layout.nodes.map(node => [node.id, node.x]))
		expect(x.get('island')!).toBeGreaterThan(x.get('b')!)
		expect(layout.nodes.find(node => node.id === 'island')).toMatchObject({ initial: false, final: false })
	})

	it('ignores transitions to states it was not given, repeated state IDs, and a missing or unknown initial state', () => {
		const layout = stateDiagramLayout([state('a'), state('b'), { id: 'a', label: 'again' }], [move('a', 'go', 'b'), move('a', 'lost', 'nowhere'), move('ghost', 'x', 'a')], 'nowhere')
		expect(layout.nodes.map(node => [node.id, node.label, node.initial])).toEqual([['a', 'a', false], ['b', 'b', false]])
		expect(layout.edges.map(edge => edge.labels)).toEqual([['go']])
		expect(layout).not.toHaveProperty('start')
		expect(stateDiagramLayout([state('a')], [])).not.toHaveProperty('start')
	})

	it('gives an empty drawing for no states and the same result for the same input', () => {
		expect(stateDiagramLayout([], [move('a', 'x', 'b')], 'a')).toMatchObject({ nodes: [], edges: [] })
		expect(stateDiagramLayout(ORDER_STATES, ORDER_MOVES, 'draft')).toEqual(stateDiagramLayout(ORDER_STATES, ORDER_MOVES, 'draft'))
	})
})
