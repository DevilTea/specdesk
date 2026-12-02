// 第二輪盲測：從 180 項用另一個 seed 抽 30 項，只輸出敘述，不含第一輪的分類
import { readFileSync, writeFileSync } from 'node:fs'
const D = new URL('..', import.meta.url).pathname
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
const rand = mulberry32(777)
const items = JSON.parse(readFileSync(D + 'out/sample.json', 'utf8')).items
const idx = items.map((_, i) => i); for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1));[idx[i], idx[j]] = [idx[j], idx[i]] }
const pick = idx.slice(0, 30).sort((a, b) => a - b).map(i => items[i])
writeFileSync(D + 'blind/items.json', JSON.stringify(pick.map(o => ({ n: o.n, context: o.parentTitle ? `uiux ${o.kind} in "${o.parentTitle}"` : `specdesk RFC ch.${o.chapter} §${o.section}`, statement: o.statement })), null, 1))
console.log(pick.map(o => o.n).join(','))
