// 確認一批編號沒有用過：unused.mjs <組:從:到,…>。列過的編號從結果檔、README、計畫和研究文件裡找，寧可多當成用過。
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const root = join(import.meta.dirname, '../../../..'), spike = join(import.meta.dirname, '..'), skip = new Set((process.env.SKIP ?? '').split(','))
const files = [...readdirSync(join(spike, 'results')).filter(f => f.endsWith('.txt')).map(f => join(spike, 'results', f)), ...readdirSync(join(spike, 'results/formal')).filter(f => f.endsWith('.txt') && !skip.has(f)).map(f => join(spike, 'results/formal', f)), join(spike, 'README.md'), join(root, 'docs/plan/state-model.md'), join(root, 'docs/rfc/research/state-model.md')]
const seen = { g: [], s: [], d: [], x: [], m: [] }
for (const f of files) { const t = readFileSync(f, 'utf8'); if (f.includes('/formal/')) { for (const [, set, a, z] of t.matchAll(/\b([gsdxm]):(\d+):(\d+)/gu)) seen[set].push([+a, +z]); continue } for (const [, a, how, b] of t.matchAll(/(?<![0-9a-f.])(\d{4,7})(?:([:–-])(\d+))?(?![0-9a-f])/gu)) seen.g.push([+a, how === ':' ? +a + +b - 1 : how ? Math.max(+a, +b) : +a]) }
let bad = 0, total = 0
for (const part of process.argv[2].split(',')) { const [set, a, z] = part.split(':'); total += z - a + 1; for (const [x, y] of seen[set]) if (x <= +z && y >= +a && y - x < 20000) { bad++; console.log(`${part} 碰到用過的 ${x}–${y}`) } }
console.log(`${total} 份，碰到 ${bad} 段`)
