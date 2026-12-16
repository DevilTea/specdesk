/**
 * 狀態圖的排版（P1-26、W-03i2；11 §7.5）：把狀態和轉換排成一張由左到右的圖；太寬時可以改成由上到下（`direction: 'down'`，
 * 一欄變成一列，自己到自己的圈畫在狀態右邊，見 `fitStateDiagram`）。這裡只算位置，不決定模型的意思：哪些狀態、哪些轉換、
 * 哪個是初始狀態都照伺服器給的。圖是給眼睛看的輔助；同樣的內容畫面另外用表格完整列出（鍵盤和讀屏用表格）。
 *
 * 排法：從初始狀態出發，照「最少幾步走得到」分欄（第 0 欄是初始狀態），同一欄由上到下照第一次走到的順序；走不到的狀態放在最後一欄
 * （模型的檢查會另外報不可達，圖照樣畫出來）。同一對狀態之間、同一個方向的轉換畫成一條線，事件名稱寫在線旁；線一律往行進方向的左邊
 * 彎，所以一來一回的兩條線不會疊在一起；跨過別的狀態的線彎得比較多，彎到不從別的狀態底下穿過去、事件名稱也不碰到狀態為止（狀態的
 * 方塊畫在線和名稱上面，碰到的那一段會被蓋住）；試到上限還是繞不開，就用試過的裡面最好的那一個。上下走的線，事件名稱寫在線外側、往外寫，所以同一欄一來一回的兩條線的名稱
 * 不會疊在一起；兩條線的事件名稱會疊在一起時，後面那一條把名稱沿著線挪開，或多彎一點錯開。線或線旁的事件名稱超出狀態排出來的範圍時，圖往那一邊長大，不會被切掉。同樣的輸入算出同樣的位置。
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
	/** 事件名稱從 `labelX` 怎麼寫：置中，或往右（`start`）、往左（`end`）寫。 */
	labelAnchor: 'start' | 'middle' | 'end'
	/**
	 * 由上到下排時事件名稱分行寫：圈旁一個事件一行，其他線的名稱太長時折成兩行，每行不超過 `EDGE_LABEL_LINE_WIDTH`，超出的截短。`labelY`
	 * 是整段的中線。由左到右排時是空的，名稱照舊用「, 」接成一行。
	 */
	lines: readonly string[]
	self: boolean
}>
export type DiagramStart = Readonly<{ x1: number; y1: number; x2: number; y2: number }>
export type StateDiagramLayout = Readonly<{ width: number; height: number; nodes: readonly DiagramNode[]; edges: readonly DiagramEdge[]; start?: DiagramStart }>
/** 圖往哪個方向長：`right` 由左到右分欄（預設），`down` 由上到下分列。 */
export type DiagramDirection = 'right' | 'down'

export const STATE_NODE_WIDTH = 132
export const STATE_NODE_HEIGHT = 36
const GAP_X = 104
const GAP_Y = 52
/** 由上到下排時，相鄰兩列之間留多高（直的線旁要寫事件名稱）。 */
const GAP_Y_DOWN = 76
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
/** 分行寫的事件名稱，一行多高、最寬多寬；一個名稱最多折成幾行。 */
export const EDGE_LABEL_LINE = 14
const EDGE_LABEL_LINE_WIDTH = 154
const EDGE_LABEL_LINES_EACH = 2
/** 事件名稱左右離狀態至少多遠。 */
const LABEL_SIDE_GAP = 4
/** 兩個事件名稱之間左右至少留多寬：太近時中間露出的一小段線看起來像名稱的一部分（homelab 比對 #218）。 */
const LABEL_GAP = 16
/** 線離別的狀態至少多遠；繞不開時每次多彎多少、最多試幾次。 */
const NODE_CLEARANCE = 6
const BEND_STEP = 24
const BEND_TRIES = 14
/** 行進方向多接近上下，事件名稱就改成往外側寫（法向量的 x 分量）。 */
const VERTICAL_ENOUGH = 0.9
/** 事件名稱寫在線上的哪裡（0 是起點、1 是終點），照順序試。 */
const LABEL_SPOTS = [0.5, 0.38, 0.62, 0.28, 0.72, 0.18, 0.82]
/** 量一條線佔多大範圍時，線上取幾段。 */
const EXTENT_STEPS = 32

type Point = Readonly<{ x: number; y: number }>
const round = (value: number): number => Math.round(value * 10) / 10

/** 一個字大約多寬（字級 11）：全形字算 11，大寫字母算 8.5，其他算 6.5。這是估計。 */
const charWidth = (char: string): number => char.codePointAt(0)! >= 0x2E80 ? 11 : /[A-Z]/u.test(char) ? 8.5 : 6.5
const textWidth = (text: string): number => [...text].reduce((sum, char) => sum + charWidth(char), 0)

/**
 * 事件名稱大約佔的寬度的一半：一行寫的只算畫得出來的前 `EDGE_LABEL_MAX` 個字；分行寫的算最寬的那一行。
 */
function labelHalfWidth(labels: readonly string[], lines: readonly string[] = []): number {
	return (lines.length > 0 ? Math.max(...lines.map(textWidth)) : textWidth([...labels.join(', ')].slice(0, EDGE_LABEL_MAX).join(''))) / 2
}

/** 能斷行的地方：全形左括號之前，全形逗號、頓號、分號、半形空格之後。 */
const BREAK_BEFORE = new Set(['（'])
const BREAK_AFTER = new Set(['，', '、', '；', ' '])

/**
 * 把一個事件名稱折成最多 `EDGE_LABEL_LINES_EACH` 行，每行不超過 `EDGE_LABEL_LINE_WIDTH`。能斷在標點就斷在標點（不讓一行短過一半），
 * 不行就照寬度斷；還有剩的，最後一行的最後一個字換成「…」。
 */
export function wrapEdgeLabel(text: string): readonly string[] {
	let rest = [...text.trim()]
	const lines: string[] = []
	while (rest.length > 0 && lines.length < EDGE_LABEL_LINES_EACH) {
		let width = 0
		let cut = rest.length
		for (const [index, char] of rest.entries()) {
			width += charWidth(char)
			if (width > EDGE_LABEL_LINE_WIDTH) {
				cut = index
				break
			}
		}
		if (cut < rest.length) {
			for (let at = cut; at > cut / 2; at--) {
				if (BREAK_BEFORE.has(rest[at]!) || BREAK_AFTER.has(rest[at - 1]!)) {
					cut = at
					break
				}
			}
		}
		lines.push(rest.slice(0, cut).join('').trimEnd())
		rest = [...rest.slice(cut).join('').trimStart()]
	}
	if (rest.length > 0) {
		const last = [...lines.at(-1)!]
		while (last.length > 1 && textWidth(last.join('')) + charWidth('…') > EDGE_LABEL_LINE_WIDTH) last.pop()
		lines[lines.length - 1] = `${last.join('')}…`
	}
	return lines
}

/** 從矩形中心往 `toward` 走，離開矩形的那一點。 */
function leave(center: Point, toward: Point): Point {
	const dx = toward.x - center.x
	const dy = toward.y - center.y
	if (dx === 0 && dy === 0) return center
	const scale = Math.min(dx === 0 ? Infinity : (STATE_NODE_WIDTH / 2) / Math.abs(dx), dy === 0 ? Infinity : (STATE_NODE_HEIGHT / 2) / Math.abs(dy))
	return { x: center.x + dx * scale, y: center.y + dy * scale }
}

export function stateDiagramLayout(states: readonly DiagramState[], transitions: readonly DiagramTransition[], initial?: string, direction: DiagramDirection = 'right'): StateDiagramLayout {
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
	const down = direction === 'down'
	if (down) {
		// 由上到下時圈畫在狀態右邊：有圈的狀態排到同一列的最右邊，圈和它的名稱才不會蓋到右邊的狀態（其他照原本的順序）。
		const looped = new Set(usable.filter(transition => transition.source === transition.target).map(transition => transition.source))
		for (const [index, column] of columns.entries()) if (column) columns[index] = [...column.filter(id => !looped.has(id)), ...column.filter(id => looped.has(id))]
	}
	const row = new Map<string, number>()
	const center = new Map<string, Point>()
	for (const [index, column] of columns.entries()) {
		if (!column) continue
		for (const [position, id] of column.entries()) {
			row.set(id, position)
			if (down) {
				// 由上到下：一欄變成一列，同一列由左到右，比最寬的那一列窄的置中。
				const offset = ((tallest - column.length) * (STATE_NODE_WIDTH + GAP_X)) / 2
				center.set(id, { x: MARGIN_LEFT + offset + position * (STATE_NODE_WIDTH + GAP_X) + STATE_NODE_WIDTH / 2, y: MARGIN_TOP + index * (STATE_NODE_HEIGHT + GAP_Y_DOWN) + STATE_NODE_HEIGHT / 2 })
				continue
			}
			const offset = ((tallest - column.length) * (STATE_NODE_HEIGHT + GAP_Y)) / 2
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
	type RawEdge = { source: string; target: string; labels: string[]; lines: readonly string[]; self: boolean; points: Point[]; /** 量這條線佔多大範圍用的點。 */ extent: Point[]; label: Point; anchor: DiagramEdge['labelAnchor'] }
	/** 這個點有沒有落在某個狀態上（`except` 的狀態不算），狀態四周多算 `pad`。 */
	const onNode = (point: Point, pad: number, except: readonly string[] = []): boolean => {
		for (const [id, at] of center) {
			if (except.includes(id)) continue
			if (Math.abs(point.x - at.x) < STATE_NODE_WIDTH / 2 + pad && Math.abs(point.y - at.y) < STATE_NODE_HEIGHT / 2 + pad) return true
		}
		return false
	}
	/** 事件名稱佔的範圍（`x` 照寫的方向），和已經放好的名稱有沒有疊在一起。 */
	/** `half` 是上下各佔多高。 */
	type Box = Readonly<{ from: number; to: number; y: number; half: number }>
	const boxOf = (label: Point, anchor: DiagramEdge['labelAnchor'], labels: readonly string[], lines: readonly string[] = []): Box => {
		const half = labelHalfWidth(labels, lines)
		const tall = Math.max(LABEL_HALF_HEIGHT, (lines.length * EDGE_LABEL_LINE) / 2)
		return { from: label.x - (anchor === 'start' ? 0 : anchor === 'end' ? 2 * half : half), to: label.x + (anchor === 'end' ? 0 : anchor === 'start' ? 2 * half : half), y: label.y, half: tall }
	}
	/** 由上到下排時怎麼分行：圈旁一個事件一行（各自再折），其他線把接起來的名稱折成兩行以內。由左到右排時不分行。 */
	const linesOf = (labels: readonly string[], self: boolean): readonly string[] => !down ? [] : self ? labels.flatMap(wrapEdgeLabel) : wrapEdgeLabel(labels.join(', '))
	/** 事件名稱佔的範圍有沒有碰到某個狀態（自己兩端的狀態也算）：上下留半行字高，左右留 `LABEL_SIDE_GAP`。狀態的方塊畫在名稱上面，碰到的那一截會被蓋住。 */
	const boxOnNode = (box: Box): boolean => {
		for (const at of center.values()) {
			if (box.from < at.x + STATE_NODE_WIDTH / 2 + LABEL_SIDE_GAP && at.x - STATE_NODE_WIDTH / 2 - LABEL_SIDE_GAP < box.to && Math.abs(box.y - at.y) < STATE_NODE_HEIGHT / 2 + box.half) return true
		}
		return false
	}
	const placed: Box[] = []
	const overlapsPlaced = (box: Box): boolean => placed.some(other => box.from < other.to + LABEL_GAP && other.from < box.to + LABEL_GAP && Math.abs(box.y - other.y) < box.half + other.half)
	// 自己到自己的圈，事件名稱的位置是固定的：先全部放好，別的線的名稱才避得開。
	// 由左到右時圈畫在狀態上面；由上到下時上面是進來的線，圈改畫在右邊，名稱往右寫。
	const loopAnchor: DiagramEdge['labelAnchor'] = down ? 'start' : 'middle'
	const loopLabel = (id: string): Point => down
		? { x: center.get(id)!.x + STATE_NODE_WIDTH / 2 + 40, y: center.get(id)!.y }
		: { x: center.get(id)!.x, y: center.get(id)!.y - STATE_NODE_HEIGHT / 2 - 30 }
	for (const group of grouped.values()) if (group.source === group.target) placed.push(boxOf(loopLabel(group.source), loopAnchor, group.labels, linesOf(group.labels, true)))
	// 名稱比較長的線先放：長的名稱比較難找到空位，短的讓它。畫的時候照原本的順序。
	const groups = [...grouped.values()]
	const byWidth = groups.map((group, index) => ({ index, width: group.source === group.target ? Infinity : textWidth(group.labels.join(', ')) })).sort((a, b) => b.width - a.width || a.index - b.index)
	const routed = new Map<number, RawEdge>()
	for (const { index } of byWidth) routed.set(index, routeOne(groups[index]!))
	const raw = groups.map((_, index) => routed.get(index)!)
	function routeOne(group: (typeof groups)[number]): RawEdge {
		const from = center.get(group.source)!
		const to = center.get(group.target)!
		if (group.source === group.target) {
			const top = from.y - STATE_NODE_HEIGHT / 2
			const side = from.x + STATE_NODE_WIDTH / 2
			const label = loopLabel(group.source)
			const points = down
				? [{ x: side, y: from.y - 10 }, { x: side + 34, y: from.y - 30 }, { x: side + 34, y: from.y + 30 }, { x: side, y: from.y + 10 }]
				: [{ x: from.x - 16, y: top }, { x: from.x - 38, y: top - 34 }, { x: from.x + 38, y: top - 34 }, { x: from.x + 16, y: top }]
			// 圈很小，拿控制點來量就好（曲線不會超出控制點圍起來的範圍）。
			return { ...group, lines: linesOf(group.labels, true), self: true, points, extent: points, label, anchor: loopAnchor }
		}
		const dx = to.x - from.x
		const dy = to.y - from.y
		const length = Math.hypot(dx, dy)
		// 行進方向左邊的單位法向量（SVG 的 y 向下）。
		const normal = { x: dy / length, y: -dx / length }
		const skipped = Math.max(Math.abs(rank.get(group.target)! - rank.get(group.source)!) - 1, 0) + (rank.get(group.target) === rank.get(group.source) ? Math.max(Math.abs(row.get(group.target)! - row.get(group.source)!) - 1, 0) : 0)
		const lines = linesOf(group.labels, false)
		const anchor: DiagramEdge['labelAnchor'] = normal.x >= VERTICAL_ENOUGH ? 'start' : normal.x <= -VERTICAL_ENOUGH ? 'end' : 'middle'
		const route = (bend: number): Readonly<{ points: Point[]; extent: Point[]; label: Point; score: number }> => {
			const control = { x: (from.x + to.x) / 2 + normal.x * bend, y: (from.y + to.y) / 2 + normal.y * bend }
			const a = leave(from, control)
			const b = leave(to, control)
			const on = (t: number): Point => ({ x: (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * control.x + t * t * b.x, y: (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * control.y + t * t * b.y })
			// 線上取點看有沒有壓到別的狀態。
			let clear = true
			for (let step = 1; clear && step < 48; step++) clear = !onNode(on(step / 48), NODE_CLEARANCE, [group.source, group.target])
			// 事件名稱寫在線上某一點再往外一點：先試中點，不行再往兩頭挪。名稱整個佔的範圍不能碰到任何狀態，也不要和前面放好的名稱疊在一起。
			let free: Point | undefined
			let apart: Point | undefined
			for (const t of LABEL_SPOTS) {
				const point = on(t)
				const spot = { x: point.x + normal.x * 10, y: point.y + normal.y * 10 }
				const box = boxOf(spot, anchor, group.labels, lines)
				if (boxOnNode(box)) continue
				free ??= spot
				if (overlapsPlaced(box)) continue
				apart = spot
				break
			}
			const middle = on(0.5)
			// 好到什麼程度：3 是線沒有壓到狀態、名稱沒有碰到狀態、也沒有和別的名稱疊在一起；2 是名稱和別的名稱疊在一起；1 是名稱碰到狀態；0 是線壓到狀態。
			const score = !clear ? 0 : !free ? 1 : !apart ? 2 : 3
			return { points: [a, control, b], extent: Array.from({ length: EXTENT_STEPS + 1 }, (_, step) => on(step / EXTENT_STEPS)), label: apart ?? free ?? { x: middle.x + normal.x * 10, y: middle.y + normal.y * 10 }, score }
		}
		// 先照原本的彎法；不夠好（見上面的分數）就多彎一點再試，試到上限。用最好的那一個；一樣好的用彎得最少的。
		const base = BEND + BEND_PER_SKIP * skipped
		let chosen = route(base)
		for (let extra = 1; chosen.score < 3 && extra <= BEND_TRIES; extra++) {
			const tried = route(base + BEND_STEP * extra)
			if (tried.score > chosen.score) chosen = tried
		}
		placed.push(boxOf(chosen.label, anchor, group.labels, lines))
		return { ...group, lines, self: false, points: chosen.points, extent: chosen.extent, label: chosen.label, anchor }
	}

	// 圖的大小：先照狀態排出來的範圍，線或事件名稱超出去就往那一邊長大（往左、往上長的時候整張圖跟著平移）。線佔的範圍照線上取的點
	// 來量，不拿控制點量：彎得多的線，控制點離線很遠，照它量圖會多出一大片空白。取點之間差的那一點點由 `EDGE_PAD` 蓋住。
	let left = 0
	let top = 0
	let right = down ? MARGIN_LEFT + tallest * (STATE_NODE_WIDTH + GAP_X) - GAP_X + MARGIN_RIGHT : MARGIN_LEFT + columns.length * (STATE_NODE_WIDTH + GAP_X) - GAP_X + MARGIN_RIGHT
	let bottom = down ? MARGIN_TOP + columns.length * (STATE_NODE_HEIGHT + GAP_Y_DOWN) - GAP_Y_DOWN + MARGIN_BOTTOM : MARGIN_TOP + tallest * (STATE_NODE_HEIGHT + GAP_Y) - GAP_Y + MARGIN_BOTTOM
	for (const edge of raw) {
		const box = boxOf(edge.label, edge.anchor, edge.labels, edge.lines)
		for (const point of edge.extent) {
			left = Math.min(left, point.x - EDGE_PAD)
			right = Math.max(right, point.x + EDGE_PAD)
			top = Math.min(top, point.y - EDGE_PAD)
			bottom = Math.max(bottom, point.y + EDGE_PAD)
		}
		left = Math.min(left, box.from - EDGE_PAD)
		right = Math.max(right, box.to + EDGE_PAD)
		top = Math.min(top, edge.label.y - box.half - EDGE_PAD)
		bottom = Math.max(bottom, edge.label.y + box.half + EDGE_PAD)
	}
	const shift = { x: -left, y: -top }
	const at = (point: Point): string => `${round(point.x + shift.x)} ${round(point.y + shift.y)}`

	const edges = raw.map((edge, index): DiagramEdge => {
		const [p0, p1, p2, p3] = edge.points as [Point, Point, Point, Point | undefined]
		const path = p3 ? `M ${at(p0)} C ${at(p1)}, ${at(p2)}, ${at(p3)}` : `M ${at(p0)} Q ${at(p1)} ${at(p2)}`
		return { key: String(index), source: edge.source, target: edge.target, labels: edge.labels, lines: edge.lines, self: edge.self, path, labelX: round(edge.label.x + shift.x), labelY: round(edge.label.y + shift.y), labelAnchor: edge.anchor }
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

/** 圖最寬多少還放得進閱讀欄（11 §6〔推得：D435〕）；比這寬時改試由上到下。 */
export const DIAGRAM_FIT_WIDTH = 720

/**
 * 先照由左到右排；太寬（超過 `DIAGRAM_FIT_WIDTH`）而由上到下排比較窄時，改用由上到下的。不縮小圖：縮到放得下，字會小到讀不出來。
 * 兩種都放不下時用比較窄的那一種，外框照樣可以左右捲動。同樣的輸入選同樣的方向。
 */
export function fitStateDiagram(states: readonly DiagramState[], transitions: readonly DiagramTransition[], initial?: string): StateDiagramLayout & Readonly<{ direction: DiagramDirection }> {
	const wide = stateDiagramLayout(states, transitions, initial, 'right')
	if (wide.width <= DIAGRAM_FIT_WIDTH) return { ...wide, direction: 'right' }
	const tall = stateDiagramLayout(states, transitions, initial, 'down')
	return tall.width < wide.width ? { ...tall, direction: 'down' } : { ...wide, direction: 'right' }
}
