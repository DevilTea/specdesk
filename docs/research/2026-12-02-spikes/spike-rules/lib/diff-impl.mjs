// 把 RFC 推出的決策表（deny-overrides）和程式碼 src/platform/projects/state.ts 的 projectAllows 逐格比對
// state.ts 沒有 import，Node 24 的 type stripping 可以直接載入（唯讀，不修改 repo）
import { check, loadTable } from './dt-check.mjs'
const { projectAllows } = await import('/Users/deviltea/Documents/projects/specdesk/src/platform/projects/state.ts')
const t = loadTable(process.argv[2]); const r = check(t, 'deny-overrides')
const opMap = { read: 'content.read', writeContent: 'content.write', writeWorkspaceConfig: 'config.write', comment: 'content.comment', approve: 'changeset.approve', finalizeThread: 'thread.finalize', mergeChangeSet: 'changeset.merge', branchMerge: 'branch.merge', createBranch: 'branch.create', createReleaseTag: 'release.tag', grantAccess: 'project.admin', reduceAccess: 'project.access_reduce', changeG0Settings: 'project.setup', periodicFetch: 'project.fetch', archive: 'project.archive' }
const phase = { configuring: 'setup', uninitialized: 'uninitialized', normal: 'ready' }
const code = c => opMap[c.op] ? (projectAllows({ phase: phase[c.setup], archived: c.arch === 'archived', credentialsFailed: c.cred === 'failed', deleted: false }, opMap[c.op]) ? 'yes' : 'no') : 'n/a'
const rows = { agree: 0, codeFillsGap: [], disagree: [], notImplemented: 0 }
for (const d of r.decided) { const v = code(d.combo); if (v === 'n/a') { rows.notImplemented++; continue } if (v === d.then.allowed) rows.agree++; else rows.disagree.push(`${d.combo.op} ${d.combo.setup}/${d.combo.cred}/${d.combo.arch}: RFC 表(deny-overrides)=${d.then.allowed} by ${d.by.join('+')}；程式碼=${v}`) }
for (const g of r.gaps) { const v = code(g); if (v === 'n/a') { rows.notImplemented++; continue } rows.codeFillsGap.push(`${g.op} ${g.setup}/${g.cred}/${g.arch} → 程式碼=${v}`) }
console.log(`一致 ${rows.agree}；尚未實作的操作（handoff）${rows.notImplemented} 格`)
console.log(`RFC 沒有答案、程式碼給了答案 ${rows.codeFillsGap.length}：`); rows.codeFillsGap.forEach(x => console.log('  ' + x))
console.log(`和 RFC 表的推論結果不同 ${rows.disagree.length}：`); rows.disagree.forEach(x => console.log('  ' + x))
