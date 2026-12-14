/**
 * 狀態圖的排版（P1-26、W-03i2；11 §7.5）：把狀態和轉換排成一張由左到右的圖。這裡只算位置，不決定模型的意思：哪些狀態、哪些轉換、
 * 哪個是初始狀態都照伺服器給的。圖是給眼睛看的輔助；同樣的內容畫面另外用表格完整列出（鍵盤和讀屏用表格）。
 *
 * 排法：從初始狀態出發，照「最少幾步走得到」分欄（第 0 欄是初始狀態），同一欄由上到下照第一次走到的順序；走不到的狀態放在最後一欄
 * （模型的檢查會另外報不可達，圖照樣畫出來）。同一對狀態之間、同一個方向的轉換畫成一條線，事件名稱寫在線旁；線一律往行進方向的左邊
 * 彎，所以一來一回的兩條線不會疊在一起；跨過別的狀態的線彎得比較多。線或線旁的事件名稱超出狀態排出來的範圍時，圖往那一邊長大，
 * 不會被切掉。同樣的輸入算出同樣的位置。
 */

export type DiagramState = Readonly<{ id: string; label: string; final?: boolean }>
export type DiagramTransition = Readonly<{ source: string; target: string; label: string }>

export type DiagramNode = Readonly<{ id: string; label: string; x: number; y: number; final: boolean; initial: boolean }>
export type DiagramEdge = Readonly<{
	key: string
	source: string
	target: string
	/** 這條線上的事件，照宣告的順序，不重複。 */
	labels: readonly string[]
	/** SVG path 的 `d`。 */
	path: string
	labelX: number
	labelY: number
	self: boolean
}>
export type DiagramStart = Readonly<{ x1: number; y1: number; x2: number; y2: number }>
export type StateDiagramLayout = Readonly<{ width: number; height: number; nodes: readonly DiagramNode[]; edges: readonly DiagramEdge[]; start?: DiagramStart }>

export const STATE_NODE_WIDTH = 132
export const STATE_NODE_HEIGHT = 36
const GAP_X = 104
const GAP_Y = 52
const MARGIN_LEFT = 44
const MARGIN_RIGHT = 28
const MARGIN_TOP = 48
const MARGIN_BOTTOM = 28
const BEND = 20
const BEND_PER_SKIP = 30
/** 線旁的事件名稱最多畫幾個字（畫面照這個數字截短）。 */
export const EDGE_LABEL_MAX = 26
/** 線和事件名稱離圖的邊緣至少留多少。 */
const EDGE_PAD = 6
const LABEL_HALF_HEIGHT = 8

type Point = Readonly<{ x: number; y: number }>
const round = (value: number): number => Math.round(value * 10) / 10

/** 事件名稱大約佔的寬度的一半（字級 11）：全形字一個字算 11，其他算 6.5；只算畫得出來的前 `EDGE_LABEL_MAX` 個字。這是估計，寧可寬一點。 */
function labelHalfWidth(labels: readonly string[]): number {
	let width = 0
	for (const char of [...labels.join(', ')].slice(0, EDGE_LABEL_MAX)) width += char.codePointAt(0)! >= 0x2E80 ? 11 : 6.5
	return width / 2
}

/** 從矩形中心往 `toward` 走，離開矩形的那一點。 */
function leave(center: Point, toward: Point): Point {
	const dx = toward.x - center.x
	const dy = toward.y - center.y
	if (dx === 0 && dy === 0) return center
	const scale = Math.min(dx === 0 ? Infinity : (STATE_NODE_WIDTH / 2) / Math.abs(dx), dy === 0 ? Infinity : (STATE_NODE_HEIGHT / 2) / Math.abs(dy))
	return { x: center.x + dx * scale, y: center.y + dy * scale }
}

export function stateDiagramLayout(states: readonly DiagramState[], transitions: readonly DiagramTransition[], initial?: string): StateDiagramLayout {
	// 同一個 ID 只算第一次。
	const known = new Map<string, DiagramState>()
	for (const state of states) if (!known.has(state.id)) known.set(state.id, state)
	if (known.size === 0) return { width: MARGIN_LEFT + MARGIN_RIGHT, height: MARGIN_TOP + MARGIN_BOTTOM, nodes: [], edges: [] }
	const usable = transitions.filter(transition => known.has(transition.source) && known.has(transition.target))
	const start = initial !== undefined && known.has(initial) ? initial : undefined

	// 分欄：從初始狀態廣度優先。
	const rank = new Map<string, number>()
	const order: string[] = []
	if (start !== undefined) {
		rank.set(start, 0)
		order.push(start)
		for (let at = 0; at < order.length; at++) {
			const from = order[at]!
			for (const transition of usable) {
				if (transition.source !== from || rank.has(transition.target)) continue
				rank.set(transition.target, rank.get(from)! + 1)
				order.push(transition.target)
			}
		}
	}
	const last = order.length === 0 ? 0 : Math.max(...rank.values()) + 1
	for (const id of known.keys()) {
		if (rank.has(id)) continue
		rank.set(id, last)
		order.push(id)
	}
	const columns: string[][] = []
	for (const id of order) (columns[rank.get(id)!] ??= []).push(id)
	const tallest = Math.max(...columns.map(column => column?.length ?? 0))
	const row = new Map<string, number>()
	const center = new Map<string, Point>()
	for (const [index, column] of columns.entries()) {
		if (!column) continue
		const offset = ((tallest - column.length) * (STATE_NODE_HEIGHT + GAP_Y)) / 2
		for (const [position, id] of column.entries()) {
			row.set(id, position)
			center.set(id, { x: MARGIN_LEFT + index * (STATE_NODE_WIDTH + GAP_X) + STATE_NODE_WIDTH / 2, y: MARGIN_TOP + offset + position * (STATE_NODE_HEIGHT + GAP_Y) + STATE_NODE_HEIGHT / 2 })
		}
	}

	// 同一對、同一個方向的轉換收成一條線。
	const grouped = new Map<string, { source: string; target: string; labels: string[] }>()
	for (const transition of usable) {
		const key = `${transition.source}\u0000${transition.target}`
		const group = grouped.get(key) ?? { source: transition.source, target: transition.target, labels: [] }
		if (!group.labels.includes(transition.label)) group.labels.push(transition.label)
		grouped.set(key, group)
	}
	// 先算每條線的幾何（還沒有平移），再看線和事件名稱會不會超出狀態排出來的範圍。
	type RawEdge = { source: string; target: string; labels: string[]; self: boolean; points: Point[]; label: Point }
	const raw = [...grouped.values()].map((group): RawEdge => {
		const from = center.get(group.source)!
		const to = center.get(group.target)!
		if (group.source === group.target) {
			const top = from.y - STATE_NODE_HEIGHT / 2
			return { ...group, self: true, points: [{ x: from.x - 16, y: top }, { x: from.x - 38, y: top - 34 }, { x: from.x + 38, y: top - 34 }, { x: from.x + 16, y: top }], label: { x: from.x, y: top - 30 } }
		}
		const dx = to.x - from.x
		const dy = to.y - from.y
		const length = Math.hypot(dx, dy)
		// 行進方向左邊的單位法向量（SVG 的 y 向下）。
		const normal = { x: dy / length, y: -dx / length }
		const skipped = Math.max(Math.abs(rank.get(group.target)! - rank.get(group.source)!) - 1, 0) + (rank.get(group.target) === rank.get(group.source) ? Math.max(Math.abs(row.get(group.target)! - row.get(group.source)!) - 1, 0) : 0)
		const bend = BEND + BEND_PER_SKIP * skipped
		const control = { x: (from.x + to.x) / 2 + normal.x * bend, y: (from.y + to.y) / 2 + normal.y * bend }
		const a = leave(from, control)
		const b = leave(to, control)
		// 二次曲線中點，再往外一點放標籤。
		const middle = { x: 0.25 * a.x + 0.5 * control.x + 0.25 * b.x, y: 0.25 * a.y + 0.5 * control.y + 0.25 * b.y }
		return { ...group, self: false, points: [a, control, b], label: { x: middle.x + normal.x * 10, y: middle.y + normal.y * 10 } }
	})

	// 圖的大小：先照狀態排出來的範圍，線或事件名稱超出去就往那一邊長大（往左、往上長的時候整張圖跟著平移）。曲線不會超出它的控制點
	// 圍起來的範圍，所以拿控制點來量是保守的。
	let left = 0
	let top = 0
	let right = MARGIN_LEFT + columns.length * (STATE_NODE_WIDTH + GAP_X) - GAP_X + MARGIN_RIGHT
	let bottom = MARGIN_TOP + tallest * (STATE_NODE_HEIGHT + GAP_Y) - GAP_Y + MARGIN_BOTTOM
	for (const edge of raw) {
		const half = labelHalfWidth(edge.labels)
		for (const point of edge.points) {
			left = Math.min(left, point.x - EDGE_PAD)
			right = Math.max(right, point.x + EDGE_PAD)
			top = Math.min(top, point.y - EDGE_PAD)
			bottom = Math.max(bottom, point.y + EDGE_PAD)
		}
		left = Math.min(left, edge.label.x - half - EDGE_PAD)
		right = Math.max(right, edge.label.x + half + EDGE_PAD)
		top = Math.min(top, edge.label.y - LABEL_HALF_HEIGHT - EDGE_PAD)
		bottom = Math.max(bottom, edge.label.y + LABEL_HALF_HEIGHT + EDGE_PAD)
	}
	const shift = { x: -left, y: -top }
	const at = (point: Point): string => `${round(point.x + shift.x)} ${round(point.y + shift.y)}`

	const edges = raw.map((edge, index): DiagramEdge => {
		const [p0, p1, p2, p3] = edge.points as [Point, Point, Point, Point | undefined]
		const path = p3 ? `M ${at(p0)} C ${at(p1)}, ${at(p2)}, ${at(p3)}` : `M ${at(p0)} Q ${at(p1)} ${at(p2)}`
		return { key: String(index), source: edge.source, target: edge.target, labels: edge.labels, self: edge.self, path, labelX: round(edge.label.x + shift.x), labelY: round(edge.label.y + shift.y) }
	})
	const nodes = order.map((id): DiagramNode => {
		const state = known.get(id)!
		const point = center.get(id)!
		return { id, label: state.label, x: point.x + shift.x, y: point.y + shift.y, final: state.final === true, initial: id === start }
	})
	const first = nodes.find(node => node.initial)
	return {
		width: Math.ceil(right - left),
		height: Math.ceil(bottom - top),
		nodes,
		edges,
		...(first ? { start: { x1: first.x - STATE_NODE_WIDTH / 2 - 26, y1: first.y, x2: first.x - STATE_NODE_WIDTH / 2, y2: first.y } } : {}),
	}
}
