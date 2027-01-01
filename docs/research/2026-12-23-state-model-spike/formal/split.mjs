// 把一串 組:從:到 平均切成幾份：每 8 號一塊輪流發，交不交範圍的兩半才會一樣多。
export function split(list, count) {
	const out = Array.from({ length: count }, () => [])
	let k = 0
	for (const part of list.split(',')) { const [set, a, z] = part.split(':').map((x, i) => i ? +x : x); for (let s = a; s <= z;) { const end = Math.min(z, Math.floor(s / 8) * 8 + 7); out[k++ % count].push(`${set}:${s}:${end}`); s = end + 1 } }
	return out.map(o => o.join())
}
