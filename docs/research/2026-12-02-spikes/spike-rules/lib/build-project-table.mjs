// 把 slice-b 的「專案狀態 × 操作」格子（01-cells.json 的 final 欄）改寫成決策表。
// 每一格 yes/no 是一條規則；「?」不產生規則，交給檢查器找出來。條件欄的 domain 直接取 Lifecycle 的成員狀態。
import { readFileSync, writeFileSync } from 'node:fs'
const [cellsPath, out] = process.argv.slice(2)
const cells = JSON.parse(readFileSync(cellsPath, 'utf8'))
const src = { 'setup=configuring': '29 §6、§8（D181）', 'setup=uninitialized': '29 §8（D181）', 'setup=normal': '29 §8「正常：全部」（D181）', 'cred=failed': '29 §8（D119、D181、D202）', 'arch=archived': '29 §7（D136）' }
const ops = Object.keys(cells.operations)
const rules = []
for (const op of ops) for (const [cell, v] of Object.entries(cells.operations[op])) {
  const [member, state] = cell.split('='); const final = v[1]
  if (final === '?') continue
  rules.push({ id: `${op}@${state}`, when: { op, [member]: state }, then: { allowed: final }, source: v[2] ? `${src[cell]}；${v[2]}` : src[cell] })
}
// 封存本身也當成一個操作（D136、D185、D197）
ops.push('archive')
rules.push({ id: 'archive@active', when: { op: 'archive', arch: 'active' }, then: { allowed: 'yes' }, source: '29 §7（D136）；設定中也可以（D197）；認證失效時歸檔 merge 失敗也照常完成（D185）' })
rules.push({ id: 'archive@archived', when: { op: 'archive', arch: 'archived' }, then: { allowed: 'no' }, source: '已經封存（推論：沒有意義）' })
const m = cells.members
const table = {
  $comment: '來源：spike-lifecycle/slice-b/01-cells.json 的 final 欄（main c936989a 的 29 §7、§8 加上 D197 等）。arch 不含 deleted（端點消失，沒有操作）。',
  id: 'project-state-ops', title: '專案狀態 × 操作（29 §8、D197）',
  hitPolicy: 'unique', denyOutput: 'allowed', denyValues: ['no'], groupGapsBy: 'op',
  conditions: [
    { name: 'op', domain: ops },
    { name: 'setup', domain: m.setup.states, lifecycle: { id: 'project', member: 'setup' } },
    { name: 'cred', domain: m.cred.states, lifecycle: { id: 'project', member: 'cred' } },
    { name: 'arch', domain: m.arch.states.filter(s => s !== 'deleted'), lifecycle: { id: 'project', member: 'arch' } }
  ],
  outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
  infeasible: [{ when: { setup: 'configuring', cred: 'failed' }, why: 'Lifecycle project：credentialsFailed 只在 setup ∈ {uninitialized, normal} 發生（還沒 clone 就不會 fetch／push）', derivedFrom: 'lifecycle' }],
  rules
}
writeFileSync(out, JSON.stringify(table, null, '\t'))
console.log('rules', rules.length, 'ops', ops.length)
