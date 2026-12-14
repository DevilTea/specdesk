import { describe, expect, it } from 'vitest'
import { EDGE_LABEL_MAX, STATE_NODE_HEIGHT, STATE_NODE_WIDTH, stateDiagramLayout, type DiagramState, type DiagramTransition, type StateDiagramLayout } from '../app/utils/state-diagram'

// 驗收依據（W-03i2，docs/plan/phase-1.md 的 W-03i2 列和 P1-26；11 §7.5）。狀態圖的排版只算位置，不決定模型的意思：
// (1) 伺服器給的每個狀態都畫出來，初始狀態在最左邊並且標出來，結束狀態標出來；
// (2) 宣告的每個轉換都在某一條線上：同一對狀態、同一個方向收成一條線，事件不重複；來回兩條線不疊在一起；
// (3) 狀態不重疊、都落在圖裡；指到不存在的狀態的轉換不畫（那是診斷的事）；同樣的輸入算出同樣的結果。
// (4) 線和線旁的事件名稱也都落在圖裡：往回走、跨過好幾欄的線彎得多，圖要跟著長大，不能被切掉（review 找到的錯）。

const state = (id: string, final = false): DiagramState => ({ id, label: id, ...(final ? { final } : {}) })
const move = (source: string, label: string, target: string): DiagramTransition => ({ source, target, label })

const ORDER_STATES = [state('draft'), state('paid'), state('shipped'), state('cancelled', true), state('done', true)]
const ORDER_MOVES = [move('draft', 'pay', 'paid'), move('draft', 'cancel', 'cancelled'), move('paid', 'ship', 'shipped'), move('paid', 'refund', 'cancelled'), move('paid', 'void', 'cancelled'), move('shipped', 'receive', 'done'), move('shipped', 'return', 'paid'), move('paid', 'note', 'paid')]

const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => Math.abs(a.x - b.x) < STATE_NODE_WIDTH && Math.abs(a.y - b.y) < STATE_NODE_HEIGHT

/** 線上的點：二次曲線（一般的線）和三次曲線（自己到自己的圈）各取 21 個點。 */
function pointsOn(path: string): { x: number; y: number }[] {
	const numbers = [...path.matchAll(/-?\d+(?:\.\d+)?/gu)].map(match => Number(match[0]))
	const points: { x: number; y: number }[] = []
	for (let step = 0; step <= 20; step++) {
		const t = step / 20
		const u = 1 - t
		if (numbers.length === 6) points.push({ x: u * u * numbers[0]! + 2 * u * t * numbers[2]! + t * t * numbers[4]!, y: u * u * numbers[1]! + 2 * u * t * numbers[3]! + t * t * numbers[5]! })
		else points.push({ x: u ** 3 * numbers[0]! + 3 * u * u * t * numbers[2]! + 3 * u * t * t * numbers[4]! + t ** 3 * numbers[6]!, y: u ** 3 * numbers[1]! + 3 * u * u * t * numbers[3]! + 3 * u * t * t * numbers[5]! + t ** 3 * numbers[7]! })
	}
	return points
}

/** 事件名稱佔的寬度的一半：畫面最多畫 `EDGE_LABEL_MAX` 個字，字級 11；全形字算一個字 11，其他算 6.5。 */
function labelHalfWidth(labels: readonly string[]): number {
	const shown = [...labels.join(', ')].slice(0, EDGE_LABEL_MAX)
	return shown.reduce((sum, char) => sum + (char.codePointAt(0)! >= 0x2E80 ? 11 : 6.5), 0) / 2
}

function expectEdgesInside(layout: StateDiagramLayout): void {
	for (const edge of layout.edges) {
		const name = `${edge.source} -${edge.labels.join(',')}-> ${edge.target}`
		for (const point of pointsOn(edge.path)) {
			expect(point.x, name).toBeGreaterThanOrEqual(0)
			expect(point.x, name).toBeLessThanOrEqual(layout.width)
			expect(point.y, name).toBeGreaterThanOrEqual(0)
			expect(point.y, name).toBeLessThanOrEqual(layout.height)
		}
		const half = labelHalfWidth(edge.labels)
		expect(edge.labelX - half, `${name} label`).toBeGreaterThanOrEqual(0)
		expect(edge.labelX + half, `${name} label`).toBeLessThanOrEqual(layout.width)
		expect(edge.labelY - 8, `${name} label`).toBeGreaterThanOrEqual(0)
		expect(edge.labelY + 8, `${name} label`).toBeLessThanOrEqual(layout.height)
	}
}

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

	it('keeps every line and its events inside the drawing, also a line that goes back over several columns', () => {
		expectEdgesInside(stateDiagramLayout(ORDER_STATES, ORDER_MOVES, 'draft'))
		// 一排六個狀態，最後一個回到第一個：這條線跨過四欄，往下彎得最多。
		const chain = ['a', 'b', 'c', 'd', 'e', 'f']
		const loop = stateDiagramLayout(chain.map(id => state(id)), [...chain.slice(1).map((id, index) => move(chain[index]!, 'next', id)), move('f', 'reset', 'a')], 'a')
		expectEdgesInside(loop)
		// 狀態本身沒有被擠開：還是同一列、由左到右。
		expect(new Set(loop.nodes.map(node => node.y)).size).toBe(1)
		expect(loop.nodes.map(node => node.id)).toEqual(chain)
		for (const node of loop.nodes) expect(node.y + STATE_NODE_HEIGHT / 2).toBeLessThanOrEqual(loop.height)
		// 往前跨欄的線往上彎：一樣不能超出上緣。
		expectEdgesInside(stateDiagramLayout(chain.map(id => state(id)), [...chain.slice(1).map((id, index) => move(chain[index]!, 'next', id)), move('a', 'skip', 'f')], 'a'))
		// 沒有初始狀態時全部排在同一欄，上下兩個狀態之間的線往左右彎；事件名稱很長也要整個在圖裡。
		const long = '事件名稱很長很長很長很長很長很長很長很長很長很長很長很長很長很長'
		expectEdgesInside(stateDiagramLayout([state('up'), state('down')], [move('up', long, 'down'), move('down', long, 'up'), move('up', long, 'up')]))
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
