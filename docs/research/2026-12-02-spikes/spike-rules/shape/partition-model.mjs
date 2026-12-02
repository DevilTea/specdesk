// P3 D213 的不變量（至少一個 Partition、名稱不重複），用 model-based property 跑 repo 的 applySettingsChange：
// 隨機的 add／rename／remove 序列之後，每一步要嘛被拒絕（WorkspaceSettingsError），要嘛結果仍滿足不變量
import fc from 'fast-check'
import { createJiti } from '/Users/deviltea/Documents/projects/specdesk/node_modules/.pnpm/jiti@2.7.0/node_modules/jiti/lib/jiti.mjs'
const jiti = createJiti(import.meta.url)
const S = await jiti.import('/Users/deviltea/Documents/projects/specdesk/src/platform/workspace/settings.ts')
const { generateUuidV7 } = await jiti.import('/Users/deviltea/Documents/projects/specdesk/src/domain/uuid-v7.ts')
// 不變量直接照 RFC 文字寫：「至少要有一個 Partition；名稱在 Workspace 內不重複」。「不重複」先用最字面的讀法：字串完全相同
const inv = s => { const names = Object.values(s.partitions).map(p => p.name); return names.length >= 1 && new Set(names).size === names.length }
const name = fc.constantFrom('default', 'Default', 'ＤＥＦＡＵＬＴ', 'web', 'web ', ' web', 'admin', 'A', 'a', 'ａ')
const op = fc.oneof(
  name.map(n => ({ op: 'add_partition', name: n })),
  fc.tuple(fc.nat(5), name).map(([i, n]) => ({ op: 'rename_partition', i, name: n })),
  fc.nat(5).map(i => ({ op: 'remove_partition', i })))
let refusals = {}, applied = 0
const prop = fc.property(fc.array(op, { maxLength: 12 }), ops => {
  let s = S.initialWorkspaceSettings({ schemaVersion: 1, defaultBranch: 'main', generateId: generateUuidV7 })
  for (const o of ops) {
    const ids = Object.keys(s.partitions); const change = o.op === 'add_partition' ? o : { ...o, partitionId: ids[o.i % ids.length] }
    try { s = S.applySettingsChange(s, change, generateUuidV7).settings; applied++ } catch (e) { if (!(e instanceof S.WorkspaceSettingsError)) throw e; refusals[e.code] = (refusals[e.code] ?? 0) + 1 }
    if (!inv(s) || !S.validateWorkspaceSettings(s).ok) return false
  }
  return true
})
const out = fc.check(prop, { seed: 20261202, numRuns: 500 })
console.log(`${out.failed ? 'FAIL' : 'ok  '} P3 D213 不變量在 add／rename／remove 之後一直成立（${out.numRuns} 個序列，套用 ${applied} 次）`, out.failed ? JSON.stringify(out.counterexample) : '')
console.log('拒絕的原因和次數：', refusals)
console.log('實作的「不重複」比字面讀法嚴格：partitionNameKey("ＤＥＦＡＵＬＴ") == partitionNameKey("default") 是', S.partitionNameKey('ＤＥＦＡＵＬＴ') === S.partitionNameKey('default'))
