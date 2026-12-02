// D232 試作：決策表當成條件事件的 condition Rule（可計算的 guard），以及條件欄引用 Lifecycle 狀態時的同步檢查
import { readFileSync } from 'node:fs'
import { check, loadTable } from './dt-check.mjs'
const [gitTablePath, projTablePath, resourcePath, modelPath] = process.argv.slice(2)
const git = loadTable(gitTablePath)
// 1. Lifecycle resource 的條件事件 → condition Rule（這裡是決策表的某個輸出值）
const resource = JSON.parse(readFileSync(resourcePath, 'utf8'))
const conditionEvents = Object.entries(resource.events).filter(([, e]) => e.condition).map(([k]) => k)
console.log('Lifecycle project 的條件事件：', conditionEvents.join(', '))
const links = { credentialsFailed: { table: git.id, output: 'projectEvent', equals: 'credentialsFailed' } }
console.log('有可計算 condition Rule 的：', Object.keys(links).join(', '), '；其餘', conditionEvents.filter(e => !links[e]).length, '個仍是文字 Rule')
const evalTable = (t, input, policy = 'first') => { const hits = t.rules.filter(r => Object.entries(r.when).every(([k, v]) => Array.isArray(v) ? v.includes(input[k]) : v === input[k])); return hits.length ? (policy === 'first' ? hits[0].then : hits.map(h => h.then)) : undefined }
const guard = (event, input) => { const l = links[event]; const out = evalTable(git, input); return out === undefined ? 'UNDEFINED' : out[l.output] === l.equals }
for (const signal of git.conditions[1].domain) console.log(`  guard(credentialsFailed | push, ${signal}) = ${guard('credentialsFailed', { gitOp: 'push', signal })}`)
// 檢查連結本身：連到的輸出值必須在表的 output domain 裡，而且至少有一條規則產生它（否則條件事件永遠不會發生）
for (const [ev, l] of Object.entries(links)) {
  const out = git.outputs.find(o => o.name === l.output)
  console.log(`連結檢查 ${ev}：輸出值存在=${out.domain.includes(l.equals)}；能產生它的規則=${git.rules.filter(r => r.then[l.output] === l.equals).map(r => r.id).join(',')}；也能產生「不發生」的規則=${git.rules.filter(r => r.then[l.output] !== l.equals).length > 0}`)
}
// 2. 條件欄引用 Lifecycle 狀態：模型把 cred 的 failed 改名成 credentialFailed，決策表的 domain 跟著模型重新產生
const proj = loadTable(projTablePath)
const model = JSON.parse(readFileSync(modelPath, 'utf8'))
const modelStates = m => Object.keys(model.defs[m].states)
for (const c of proj.conditions.filter(c => c.lifecycle)) {
  const ms = modelStates(c.lifecycle.member).filter(s => s !== 'deleted')
  console.log(`條件欄 ${c.name} ↔ Lifecycle ${c.lifecycle.id}.${c.lifecycle.member}：domain 相同=${JSON.stringify(ms) === JSON.stringify(c.domain)}`)
}
const renamed = structuredClone(proj); renamed.conditions.find(c => c.name === 'cred').domain = ['valid', 'credentialFailed']
const r = check(renamed, 'deny-overrides')
console.log(`模擬改名 cred.failed → credentialFailed：domain 錯誤 ${r.domainErrors.length} 條，例如 ${r.domainErrors.slice(0, 2).join('；')}`)
