// JSON Schema 能表達到哪裡、哪些要靠 predicate：D196 slug、D213 Partition、D57／D153 檔名和 id
import { createRequire } from 'node:module'
const require = createRequire('/Users/deviltea/Documents/projects/specdesk/node_modules/.pnpm/ajv@6.15.0/node_modules/x.js')
const Ajv = require('ajv'); const ajv = new Ajv({ allErrors: true })
const UUIDV7 = '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
const schemas = {
  slug: { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$', not: { pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' } },
  partitions: { type: 'object', minProperties: 1, propertyNames: { pattern: UUIDV7 }, additionalProperties: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1, maxLength: 100, pattern: '^\\S(.*\\S)?$' } } } },
  featureFile: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: UUIDV7 } } }
}
const v = Object.fromEntries(Object.entries(schemas).map(([k, s]) => [k, ajv.compile(s)]))
// predicate：JSON Schema 寫不出來的部分
const predicates = {
  'D213 名稱不重複（值之間的唯一性）': p => { const n = Object.values(p).map(x => x.name.normalize('NFKC').toLowerCase()); return new Set(n).size === n.length },
  'D57/D153 檔名 = id（跨「路徑」和「內容」）': files => Object.entries(files).every(([path, c]) => path.split('/').pop() === `${c.id}.json`),
  'D57 id 全 Workspace 唯一（跨檔案）': files => { const ids = Object.values(files).map(c => c.id); return new Set(ids).size === ids.length }
}
const id1 = '0195f3a0-0000-7000-8000-000000000001', id2 = '0195f3a0-0000-7000-8000-000000000002'
const dupNames = { [id1]: { name: 'web' }, [id2]: { name: 'Web' } }
const copied = { [`semantic/features/${id1}.json`]: { id: id1 }, [`semantic/features/${id2}.json`]: { id: id1 } } // 手動複製檔案、忘了改 id
console.log('schema slug：', ['my-proj', '-x', id1].map(s => `${s}=${v.slug(s)}`).join('  '))
console.log('schema partitions 對「web／Web」：', v.partitions(dupNames), '→ predicate', predicates['D213 名稱不重複（值之間的唯一性）'](dupNames))
console.log('schema partitions 對 {}：', v.partitions({}), '（minProperties 表達得了「至少一個」）')
console.log('schema featureFile 對複製的檔案：', Object.values(copied).every(c => v.featureFile(c)), '→ predicate 檔名=id', predicates['D57/D153 檔名 = id（跨「路徑」和「內容」）'](copied), '；id 唯一', predicates['D57 id 全 Workspace 唯一（跨檔案）'](copied))
