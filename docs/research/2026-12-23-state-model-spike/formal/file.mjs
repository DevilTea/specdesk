// 看一份存成檔的規格兩邊怎麼答：file.mjs <檔案> [主張]
import { readFileSync } from 'node:fs'
import { both } from './both.mjs'
import { to4a } from './spec.mjs'
const b = to4a(JSON.parse(readFileSync(process.argv[2], 'utf8'))), c = b.findLast(x => x.data.expression?.claims).data.expression.claims
for (const x of b) console.log(x.kind, JSON.stringify(x.data))
const { constructs, ...r } = { ...await both(b, { key: process.argv[3] ?? Object.keys(c)[0] }) }
if (r.product) delete r.product.constructs
console.log(JSON.stringify(r, null, 1))
process.exit(0)
