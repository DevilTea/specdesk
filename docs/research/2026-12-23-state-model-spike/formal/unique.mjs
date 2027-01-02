// 一批種子裡換完之後完全相同的規格有幾份：unique.mjs <種子檔> [把留下來的編號寫到這個檔]。每一份的主張種類也算在規格裡。
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { make } from '../compare/gen-subjects.mjs'
import { KINDS, makeCompares, makeMissed, makeSets, makeWrong } from './gen-formal.mjs'
import { to4a } from './spec.mjs'
const seen = new Map(), by = {}
for (const part of readFileSync(process.argv[2], 'utf8').trim().split('\n').at(-1).split(',')) { const [set, a, z] = part.split(':'); for (let s = +a; s <= +z; s++) { const { batch } = set === 'g' ? make(s, KINDS[s % 4]) : ({ s: makeSets, d: makeCompares, x: makeWrong, m: makeMissed })[set](s), h = createHash('sha1').update(JSON.stringify(to4a(batch))).digest('hex'), g = set === 'g' ? `g${Math.floor(s / 1000)}` : set; by[g] ??= [0, 0]; by[g][0]++; if (!seen.has(h)) { seen.set(h, set + s); by[g][1]++ } } }
console.log(`${Object.values(by).reduce((t, [n]) => t + n, 0)} 份，不重複的 ${seen.size} 份`)
console.log(Object.entries(by).map(([g, [n, u]]) => `${g} ${u}/${n}`).join('，'))
if (process.argv[3]) writeFileSync(process.argv[3], [...seen.values()].join('\n'))
process.exit(0)
