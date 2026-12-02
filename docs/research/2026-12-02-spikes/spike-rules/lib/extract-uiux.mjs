// 從 uiux 的 .spec 抽出所有 Rule（features）和 Clause（contracts）
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(new URL('../../../../../node_modules/.pnpm/yaml@2.9.1/node_modules/x.js', import.meta.url))
const YAML = require('yaml')
const root = new URL('../../../../../.reference/uiux-1e82b6db/.spec', import.meta.url).pathname
const out = []
for (const [dir, key, kind] of [['features', 'rules', 'rule'], ['contracts', 'clauses', 'clause']]) {
  for (const f of readdirSync(join(root, dir)).sort()) {
    const txt = readFileSync(join(root, dir, f), 'utf8')
    const fm = YAML.parse(txt.split(/^---$/m)[1])
    for (const r of fm[key] ?? []) out.push({ kind, parentId: fm.id, parentTitle: fm.title, id: r.id, statement: r.statement.replace(/\s+/g, ' ') })
  }
}
writeFileSync(process.argv[2], JSON.stringify(out, null, 1))
const by = {}; for (const o of out) { by[o.kind] = (by[o.kind] ?? 0) + 1 }
console.log(by, 'parents:', new Set(out.map(o => o.parentId)).size)
