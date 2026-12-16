import { describe, expect, it } from 'vitest'
import { DIAGRAM_FIT_WIDTH, EDGE_LABEL_LINE, EDGE_LABEL_MAX, fitStateDiagram, STATE_NODE_HEIGHT, STATE_NODE_WIDTH, stateDiagramLayout, type DiagramEdge, type DiagramState, type DiagramTransition, type StateDiagramLayout, wrapEdgeLabel } from '../app/utils/state-diagram'

// 驗收依據（W-03i2，docs/plan/phase-1.md 的 W-03i2 列和 P1-26；11 §7.5）。狀態圖的排版只算位置，不決定模型的意思：
// (1) 伺服器給的每個狀態都畫出來，初始狀態在最左邊並且標出來，結束狀態標出來；
// (2) 宣告的每個轉換都在某一條線上：同一對狀態、同一個方向收成一條線，事件不重複；來回兩條線不疊在一起；
// (3) 狀態不重疊、都落在圖裡；指到不存在的狀態的轉換不畫（那是診斷的事）；同樣的輸入算出同樣的結果。
// (4) 線和線旁的事件名稱也都落在圖裡：往回走、跨過好幾欄的線彎得多，圖要跟著長大，不能被切掉（review 找到的錯）。
// (5) 線不從別的狀態底下穿過去（狀態的方塊畫在線上面，穿過去的那一段和事件名稱會被蓋住）；同一欄上下兩個狀態之間一來一回的兩條線，
//     事件名稱各往自己那一邊寫，不疊在一起（review 第二輪找到的）。
// (6) 事件名稱整個不碰到狀態（狀態的方塊畫在名稱上面，碰到的那一截會被蓋住；字是置中畫的，上下離狀態不到半行字高就會碰到），
//     也不和自己到自己的圈的名稱疊在一起；圖只長到線和事件名稱需要的大小，不多留一大片空白（review 第三、四輪找到的）。
// (7) 太寬的圖改成由上到下（11 §6〔推得：D435〕，homelab 比對 #213 時看到變更集的狀態圖比閱讀欄寬）：放得下就照舊由左到右；
//     由上到下時一欄變成一列，初始狀態在最上面，自己到自己的圈畫在狀態右邊，有圈的狀態排到同一列最右邊；不縮小圖。

const state = (id: string, final = false): DiagramState => ({ id, label: id, ...(final ? { final } : {}) })
const move = (source: string, label: string, target: string): DiagramTransition => ({ source, target, label })

const ORDER_STATES = [state('draft'), state('paid'), state('shipped'), state('cancelled', true), state('done', true)]
const ORDER_MOVES = [move('draft', 'pay', 'paid'), move('draft', 'cancel', 'cancelled'), move('paid', 'ship', 'shipped'), move('paid', 'refund', 'cancelled'), move('paid', 'void', 'cancelled'), move('shipped', 'receive', 'done'), move('shipped', 'return', 'paid'), move('paid', 'note', 'paid')]

const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => Math.abs(a.x - b.x) < STATE_NODE_WIDTH && Math.abs(a.y - b.y) < STATE_NODE_HEIGHT

/** 線上的點：二次曲線（一般的線）和三次曲線（自己到自己的圈），預設各取 21 個點。 */
function pointsOn(path: string, steps = 20): { x: number; y: number }[] {
	const numbers = [...path.matchAll(/-?\d+(?:\.\d+)?/gu)].map(match => Number(match[0]))
	const points: { x: number; y: number }[] = []
	for (let step = 0; step <= steps; step++) {
		const t = step / steps
		const u = 1 - t
		if (numbers.length === 6) points.push({ x: u * u * numbers[0]! + 2 * u * t * numbers[2]! + t * t * numbers[4]!, y: u * u * numbers[1]! + 2 * u * t * numbers[3]! + t * t * numbers[5]! })
		else points.push({ x: u ** 3 * numbers[0]! + 3 * u * u * t * numbers[2]! + 3 * u * t * t * numbers[4]! + t ** 3 * numbers[6]!, y: u ** 3 * numbers[1]! + 3 * u * u * t * numbers[3]! + 3 * u * t * t * numbers[5]! + t ** 3 * numbers[7]! })
	}
	return points
}

/** 事件名稱佔的寬度的一半：畫面最多畫 `EDGE_LABEL_MAX` 個字，字級 11；全形字算一個字 11，大寫字母算 8.5，其他算 6.5。 */
function labelHalfWidth(edge: DiagramEdge): number {
	const measure = (chars: readonly string[]) => chars.reduce((sum, char) => sum + (char.codePointAt(0)! >= 0x2E80 ? 11 : /[A-Z]/u.test(char) ? 8.5 : 6.5), 0)
	return (edge.lines.length > 0 ? Math.max(...edge.lines.map(line => measure([...line]))) : measure([...edge.labels.join(', ')].slice(0, EDGE_LABEL_MAX))) / 2
}

/** 事件名稱上下各佔多高：一行是半行字高；分行寫的是整段的一半。 */
const labelHalfHeight = (edge: DiagramEdge): number => edge.lines.length > 1 ? (edge.lines.length * EDGE_LABEL_LINE) / 2 : LABEL_HALF_LINE

/** 事件名稱左右佔到哪裡：照 `labelAnchor`，置中的兩邊各一半，其餘的從 `labelX` 往一邊寫。 */
function labelSpan(edge: DiagramEdge): { from: number; to: number } {
	const half = labelHalfWidth(edge)
	if (edge.labelAnchor === 'start') return { from: edge.labelX, to: edge.labelX + 2 * half }
	if (edge.labelAnchor === 'end') return { from: edge.labelX - 2 * half, to: edge.labelX }
	return { from: edge.labelX - half, to: edge.labelX + half }
}

/** 字級 11 的字置中畫，上下各佔大約這麼多。 */
const LABEL_HALF_LINE = 7

/** 哪些線穿過了別的狀態（兩端的狀態不算），哪些事件名稱佔的範圍碰到狀態（左右照估的字寬，上下留半行字高；自己兩端的狀態也算）。 */
function crossings(layout: StateDiagramLayout): string[] {
	const found: string[] = []
	for (const edge of layout.edges.filter(item => !item.self)) {
		const points = pointsOn(edge.path, 200)
		for (const node of layout.nodes) {
			const inside = (point: { x: number; y: number }): boolean => Math.abs(point.x - node.x) < STATE_NODE_WIDTH / 2 && Math.abs(point.y - node.y) < STATE_NODE_HEIGHT / 2
			if (node.id !== edge.source && node.id !== edge.target && points.some(inside)) found.push(`${edge.source} -> ${edge.target} crosses ${node.id}`)
			const span = labelSpan(edge)
			if (span.from < node.x + STATE_NODE_WIDTH / 2 && node.x - STATE_NODE_WIDTH / 2 < span.to && Math.abs(edge.labelY - node.y) < STATE_NODE_HEIGHT / 2 + labelHalfHeight(edge)) found.push(`label of ${edge.source} -> ${edge.target} on ${node.id}`)
		}
	}
	return found
}

/** 哪些線的事件名稱疊在一起（左右佔的範圍有重疊，上下差不到一行字）。 */
/** 事件名稱兩兩疊在一起的（`gap` 給了時，左右靠得比這更近也算）。 */
function labelOverlaps(layout: StateDiagramLayout, gap = 0): string[] {
	const found: string[] = []
	for (const [index, a] of layout.edges.entries()) {
		for (const b of layout.edges.slice(index + 1)) {
			const [first, second] = [labelSpan(a), labelSpan(b)]
			if (first.from < second.to + gap && second.from < first.to + gap && Math.abs(a.labelY - b.labelY) < labelHalfHeight(a) + labelHalfHeight(b)) found.push(`${a.labels.join(',')} / ${b.labels.join(',')}`)
		}
	}
	return found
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
		const span = labelSpan(edge)
		expect(span.from, `${name} label`).toBeGreaterThanOrEqual(0)
		expect(span.to, `${name} label`).toBeLessThanOrEqual(layout.width)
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
		// 圖只長到這條線和它的事件名稱需要的大小：畫出來最低的地方離下緣不到 8（照曲線的控制點量的話，會多出半個彎那麼高的空白）。
		const lowest = Math.max(...loop.edges.flatMap(edge => [...pointsOn(edge.path, 200).map(point => point.y), edge.labelY + LABEL_HALF_LINE]))
		expect(loop.height - lowest).toBeGreaterThanOrEqual(0)
		expect(loop.height - lowest).toBeLessThanOrEqual(20)
		// a 同時到 b 和 f：照最少幾步分欄，f 和 b 排在同一欄（往前的線不會跨欄），a 到 f 的線往右下走。
		expectEdgesInside(stateDiagramLayout(chain.map(id => state(id)), [...chain.slice(1).map((id, index) => move(chain[index]!, 'next', id)), move('a', 'skip', 'f')], 'a'))
		// 沒有初始狀態時全部排在同一欄，上下兩個狀態之間的線往左右彎；事件名稱很長也要整個在圖裡。
		const long = '事件名稱很長很長很長很長很長很長很長很長很長很長很長很長很長很長'
		expectEdgesInside(stateDiagramLayout([state('up'), state('down')], [move('up', long, 'down'), move('down', long, 'up'), move('up', long, 'up')]))
	})

	it('does not run a line under another state', () => {
		expect(crossings(stateDiagramLayout(ORDER_STATES, ORDER_MOVES, 'draft'))).toEqual([])
		// 沒有初始狀態：全部排在同一欄，跳過中間狀態的線要繞開。
		const column = ['a', 'b', 'c', 'd'].map(id => state(id))
		for (const moves of [[move('a', 'jump', 'c')], [move('c', 'back', 'a')], [move('a', 'x', 'b'), move('b', 'y', 'c'), move('c', 'z', 'd'), move('a', 'jump', 'd'), move('d', 'back', 'a')]]) {
			const layout = stateDiagramLayout(column, moves)
			expect(crossings(layout), JSON.stringify(moves)).toEqual([])
			expectEdgesInside(layout)
		}
		// 往回走又換了列的線：e 在第三欄下面，回到第一欄中間的 a，直直彎過去會壓到第二欄的 c。
		const back = stateDiagramLayout(['a', 'b', 'c', 'd', 'e'].map(id => state(id)), [move('a', 'x', 'b'), move('a', 'y', 'c'), move('b', 'z', 'd'), move('c', 'w', 'e'), move('e', 'reset', 'a'), move('d', 'undo', 'a')], 'a')
		expect(crossings(back)).toEqual([])
		expectEdgesInside(back)
		// 兩條往回的線彎到差不多的地方：事件名稱不能疊在一起。
		expect(labelOverlaps(back)).toEqual([])
		expect(labelOverlaps(stateDiagramLayout(ORDER_STATES, ORDER_MOVES, 'draft'))).toEqual([])
		// 往回的線的事件名稱照中點寫會貼著旁邊的狀態（b 回 a 的名稱離 c 的上緣不到半行字高）：往線的兩頭挪開。
		const near = stateDiagramLayout(['a', 'b', 'c', 'd', 'e'].map(id => state(id)), [move('a', 'x', 'e'), move('b', 'y', 'a'), move('a', 'z', 'c')], 'a')
		expect(crossings(near)).toEqual([])
		expectEdgesInside(near)
		// 名稱很長：起點沒有碰到狀態，尾巴卻伸到旁邊的狀態底下（c 回 a 的兩個事件寫成一行，照中點寫會有一截被 c 蓋住）。
		const wide = stateDiagramLayout(['a', 'b', 'c'].map(id => state(id)), [move('c', 'return-to-start', 'a'), move('c', 'submit-order', 'a')], 'a')
		expect(crossings(wide)).toEqual([])
		expectEdgesInside(wide)
		// 自己到自己的圈宣告在後面：前面那條線的名稱也要避開圈的名稱。
		const looped = stateDiagramLayout(['a', 'b', 'c'].map(id => state(id)), [move('b', 'go', 'c'), move('c', 'cancel_order', 'c')], 'a')
		expect(labelOverlaps(looped)).toEqual([])
		expect(crossings(looped)).toEqual([])
		expectEdgesInside(looped)
		// 往前跨一欄、中間剛好有一個狀態：繞得開。
		const skip = stateDiagramLayout(['a', 'b', 'c'].map(id => state(id)), [move('a', 'x', 'b'), move('b', 'y', 'c'), move('a', 'skip', 'c'), move('c', 'reset', 'a')], 'a')
		expect(crossings(skip)).toEqual([])
		expectEdgesInside(skip)
	})

	it('writes the events of the two directions between states in one column on opposite sides', () => {
		const long = 'a rather long event name'
		const layout = stateDiagramLayout([state('up'), state('down')], [move('up', long, 'down'), move('down', long, 'up')])
		const [down, up] = layout.edges
		expect([down!.labelAnchor, up!.labelAnchor].sort()).toEqual(['end', 'start'])
		const [first, second] = [labelSpan(down!), labelSpan(up!)].sort((a, b) => a.from - b.from)
		expect(first!.to).toBeLessThanOrEqual(second!.from)
		expectEdgesInside(layout)
		// 左右走的線，事件名稱照舊置中寫在線的上下。
		for (const edge of stateDiagramLayout([state('closed'), state('opened')], [move('closed', 'open', 'opened'), move('opened', 'close', 'closed')], 'closed').edges) expect(edge.labelAnchor).toBe('middle')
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

	describe('fitting a wide diagram (D435)', () => {
		// 變更集的狀態機（specdesk-spec），事件名稱照閱讀模式寫成事件標題：由左到右排比閱讀欄寬很多。
		const CHANGE_SET = ['draft', 'ready', 'pushing', 'resultUnknown', 'abandonedPending', 'merged', 'abandoned'].map(id => state(id, id === 'merged' || id === 'abandoned'))
		const CHANGE_SET_MOVES = [
			move('draft', '標成可以審查', 'ready'), move('draft', '寫入內容', 'draft'), move('draft', '合併前限制沒有通過（退回）', 'draft'), move('draft', '放棄', 'abandoned'),
			move('ready', '寫入內容', 'ready'), move('ready', '合併前限制都通過，開始 push', 'pushing'), move('ready', '放棄', 'abandoned'),
			move('pushing', 'push 成功', 'merged'), move('pushing', 'push 被拒絕', 'ready'), move('pushing', 'push 結果不明', 'resultUnknown'),
			move('resultUnknown', '結果不明時重按 merge', 'resultUnknown'), move('resultUnknown', 'fetch 確認已經落地', 'merged'), move('resultUnknown', 'fetch 確認沒有落地', 'ready'), move('resultUnknown', '放棄', 'abandonedPending'),
			move('abandonedPending', 'fetch 確認已經落地', 'merged'), move('abandonedPending', 'fetch 確認沒有落地', 'abandoned'),
		]

		it('lays the states out top to bottom when asked', () => {
			const layout = stateDiagramLayout(CHANGE_SET, CHANGE_SET_MOVES, 'draft', 'down')
			const at = new Map(layout.nodes.map(node => [node.id, node]))
			// 照最少幾步分列：draft 在最上面，ready 和 abandoned 同一列，pushing 下一列，再來 merged 和 resultUnknown，abandonedPending 最下面。
			expect(at.get('draft')!.y).toBeLessThan(at.get('ready')!.y)
			expect(at.get('ready')!.y).toBe(at.get('abandoned')!.y)
			expect(at.get('pushing')!.y).toBeGreaterThan(at.get('ready')!.y)
			expect(at.get('merged')!.y).toBe(at.get('resultUnknown')!.y)
			expect(at.get('abandonedPending')!.y).toBeGreaterThan(at.get('merged')!.y)
			// 有圈的 ready 排到那一列的右邊，圈和名稱在狀態右邊。
			expect(at.get('ready')!.x).toBeGreaterThan(at.get('abandoned')!.x)
			const loop = layout.edges.find(edge => edge.self && edge.source === 'ready')!
			expect(loop.labelAnchor).toBe('start')
			expect(loop.labelX).toBeGreaterThan(at.get('ready')!.x + STATE_NODE_WIDTH / 2)
			for (const point of pointsOn(loop.path)) expect(point.x).toBeGreaterThanOrEqual(at.get('ready')!.x + STATE_NODE_WIDTH / 2 - 0.5)
			expect(crossings(layout)).toEqual([])
			expectEdgesInside(layout)
			for (const [index, a] of layout.nodes.entries()) for (const b of layout.nodes.slice(index + 1)) expect(overlaps(a, b), `${a.id} / ${b.id}`).toBe(false)
			// 指向初始狀態的箭頭照舊從左邊來。
			expect(layout.start).toEqual({ x1: at.get('draft')!.x - STATE_NODE_WIDTH / 2 - 26, y1: at.get('draft')!.y, x2: at.get('draft')!.x - STATE_NODE_WIDTH / 2, y2: at.get('draft')!.y })
			expect(stateDiagramLayout(CHANGE_SET, CHANGE_SET_MOVES, 'draft', 'down')).toEqual(layout)
		})

		it('writes event names on several lines when top to bottom, so the change set fits the reading column (homelab #216, #217)', () => {
			// 變更集 status 的轉換，事件名稱是 specdesk-spec 0015f80 的事件標題（閱讀模式畫的就是這些）。
			const moves = [
				move('draft', '標成可以審查', 'ready'),
				move('draft', '寫入內容', 'draft'),
				move('draft', '解完全部衝突', 'draft'),
				move('draft', '同步到目標分支時出現衝突', 'draft'),
				move('draft', '合併前限制沒有通過（退回）', 'draft'),
				move('draft', '放棄', 'abandoned'),
				move('ready', '寫入內容', 'ready'),
				move('ready', '解完全部衝突', 'ready'),
				move('ready', '同步到目標分支時出現衝突', 'ready'),
				move('ready', '合併前限制都通過，開始 push', 'pushing'),
				move('ready', '合併前限制沒有通過（退回）', 'ready'),
				move('ready', '放棄', 'abandoned'),
				move('pushing', 'push 成功', 'merged'),
				move('pushing', 'push 被拒絕（重試用完，或權限、分支保護拒絕）', 'ready'),
				move('pushing', 'push 結果不明', 'resultUnknown'),
				move('resultUnknown', '結果不明時重按 merge（再推同一個 commit）', 'resultUnknown'),
				move('resultUnknown', 'fetch 確認已經落地', 'merged'),
				move('resultUnknown', 'fetch 確認沒有落地', 'ready'),
				move('resultUnknown', '放棄', 'abandonedPending'),
				move('abandonedPending', 'fetch 確認已經落地', 'merged'),
				move('abandonedPending', 'fetch 確認沒有落地', 'abandoned'),
			]
			const layout = fitStateDiagram(CHANGE_SET, moves, 'draft')
			expect(layout.direction).toBe('down')
			expect(layout.width).toBeLessThanOrEqual(DIAGRAM_FIT_WIDTH)
			// 圈旁一個事件一行；太長的名稱在標點折成兩行。
			expect(layout.edges.find(edge => edge.self && edge.source === 'draft')!.lines).toEqual(['寫入內容', '解完全部衝突', '同步到目標分支時出現衝突', '合併前限制沒有通過（退回）'])
			expect(layout.edges.find(edge => edge.self && edge.source === 'resultUnknown')!.lines).toEqual(['結果不明時重按 merge', '（再推同一個 commit）'])
			expect(layout.edges.find(edge => edge.source === 'pushing' && edge.target === 'ready')!.lines).toEqual(['push 被拒絕（重試用完，', '或權限、分支保護拒絕）'])
			expect(crossings(layout)).toEqual([])
			// 名稱之間左右至少留 16px，中間露出的線不會看起來像名稱的一部分。
			expect(labelOverlaps(layout, 15)).toEqual([])
			expectEdgesInside(layout)
			// 由左到右排時不分行。
			for (const edge of stateDiagramLayout(CHANGE_SET, moves, 'draft').edges) expect(edge.lines).toEqual([])
		})

		it('wraps a long event name at punctuation, at most two lines, and cuts the rest', () => {
			expect(wrapEdgeLabel('放棄')).toEqual(['放棄'])
			expect(wrapEdgeLabel('push 被拒絕（重試用完，或權限、分支保護拒絕）')).toEqual(['push 被拒絕（重試用完，', '或權限、分支保護拒絕）'])
			const long = wrapEdgeLabel('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十')
			expect(long).toHaveLength(2)
			expect(long[1]!.endsWith('…')).toBe(true)
			expect(wrapEdgeLabel('一二三四五六七八九十一二三四五六七八九十')).toEqual(['一二三四五六七八九十一二三四', '五六七八九十'])
		})

		it('keeps a diagram that fits left to right, and turns a too wide one top to bottom', () => {
			// 一欄很高、只有兩欄的圖：由左到右放得下，不改，和直接排出來的一樣。
			const fan = [state('root'), ...['p', 'q', 'r', 's', 't', 'u'].map(id => state(id))]
			const fanMoves = fan.slice(1).map(item => move('root', 'go', item.id))
			const kept = fitStateDiagram(fan, fanMoves, 'root')
			expect(kept.width).toBeLessThanOrEqual(DIAGRAM_FIT_WIDTH)
			expect(kept.direction).toBe('right')
			expect(kept).toEqual({ ...stateDiagramLayout(fan, fanMoves, 'root'), direction: 'right' })
			const wide = stateDiagramLayout(CHANGE_SET, CHANGE_SET_MOVES, 'draft')
			expect(wide.width).toBeGreaterThan(DIAGRAM_FIT_WIDTH)
			const fitted = fitStateDiagram(CHANGE_SET, CHANGE_SET_MOVES, 'draft')
			expect(fitted.direction).toBe('down')
			expect(fitted.width).toBeLessThan(wide.width)
			// 一排很長、每一欄只有一個狀態的鏈：由上到下比較窄。
			const chain = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(id => state(id))
			const moves = chain.slice(1).map((item, index) => move(chain[index]!.id, 'next', item.id))
			expect(fitStateDiagram(chain, moves, 'a').direction).toBe('down')
		})
	})
})
