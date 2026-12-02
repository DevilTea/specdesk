// 固定 seed 的分層隨機抽樣：uiux 的 Rule／Clause 依父節點（Feature／Contract）分層，RFC 依章節分層
import { readFileSync, writeFileSync } from 'node:fs'
const D = new URL('..', import.meta.url).pathname
const SEED = 20261202
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
const rand = mulberry32(SEED)
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1));[a[i], a[j]] = [a[j], a[i]] } return a }
// 依層的大小比例分配（最大餘數法），每層至少 1
function allocate(groups, total) {
  const N = Object.values(groups).reduce((s, g) => s + g.length, 0)
  const keys = Object.keys(groups).sort()
  const q = keys.map(k => ({ k, exact: groups[k].length / N * total }))
  q.forEach(x => { x.n = Math.max(1, Math.floor(x.exact)) })
  let left = total - q.reduce((s, x) => s + x.n, 0)
  for (const x of q.slice().sort((a, b) => (b.exact - Math.floor(b.exact)) - (a.exact - Math.floor(a.exact)) || a.k.localeCompare(b.k))) { if (left <= 0) break; if (x.n < groups[x.k].length) { x.n++; left-- } }
  return Object.fromEntries(q.map(x => [x.k, Math.min(x.n, groups[x.k].length)]))
}
// --- uiux ---
const all = JSON.parse(readFileSync(D + 'out/uiux-all.json', 'utf8'))
const sample = []
for (const [kind, total] of [['rule', 80], ['clause', 40]]) {
  const groups = {}
  for (const o of all.filter(o => o.kind === kind)) (groups[o.parentTitle] ??= []).push(o)
  const alloc = allocate(groups, total)
  for (const k of Object.keys(groups).sort()) sample.push(...shuffle(groups[k]).slice(0, alloc[k]).map(o => ({ src: 'uiux', ...o })))
}
// --- RFC ---
const rfc = '/Users/deviltea/Documents/projects/specdesk/docs/rfc/cross-cutting/'
const chapters = [['20', '20-storage-identity.md', /^## 9\./], ['22', '22-access-approval.md', /^## 4\./], ['25', '25-deployment.md', /^## 3\./], ['29', '29-platform-accounts.md', null]]
const units = {}
for (const [ch, file, stop] of chapters) {
  let sec = ''; let n = 0
  for (const line of readFileSync(rfc + file, 'utf8').split('\n')) {
    if (stop && stop.test(line)) break
    const h = line.match(/^#{2,3} (\S+)/); if (h) { sec = h[1]; continue }
    if (/~~/.test(line.slice(0, 12))) continue // 刪除線開頭的條目已被取代
    let text = null
    if (/^\s*- /.test(line)) text = line.replace(/^\s*- /, '')
    else if (/^\|/.test(line) && !/^\|\s*-{3}/.test(line)) text = line
    if (!text || text.length < 12) continue
    (units[ch] ??= []).push({ src: 'rfc', chapter: ch, section: sec, id: `rfc-${ch}-${String(++n).padStart(3, '0')}`, statement: text.trim() })
  }
}
// 表頭列不是規範敘述：去掉每個表格的第一列（下一列是分隔線的那列）
for (const [ch, file] of chapters) {
  const lines = readFileSync(rfc + file, 'utf8').split('\n')
  const headers = new Set(lines.filter((l, i) => /^\|/.test(l) && /^\|\s*-{3}/.test(lines[i + 1] ?? '')).map(l => l.trim()))
  units[ch] = (units[ch] ?? []).filter(u => !headers.has(u.statement))
}
const rfcAlloc = { '20': 15, '22': 20, '25': 8, '29': 17 }
for (const ch of Object.keys(rfcAlloc)) sample.push(...shuffle(units[ch]).slice(0, rfcAlloc[ch]))
writeFileSync(D + 'out/rfc-units.json', JSON.stringify(units, null, 1))
const sampled = sample.map((o, i) => ({ n: i + 1, ...o }))
writeFileSync(D + 'out/sample.json', JSON.stringify({ seed: SEED, population: { uiuxRule: all.filter(o => o.kind === 'rule').length, uiuxClause: all.filter(o => o.kind === 'clause').length, rfc: Object.fromEntries(Object.entries(units).map(([k, v]) => [k, v.length])) }, items: sampled }, null, 1))
console.log('sample', sampled.length, 'rfc pop', Object.fromEntries(Object.entries(units).map(([k, v]) => [k, v.length])))
