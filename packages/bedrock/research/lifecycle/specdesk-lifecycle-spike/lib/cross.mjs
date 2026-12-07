// 用法：node lib/cross.mjs
// 多主體互動的試驗：把「專案」（Slice B）和「變更集」（Slice A）放進同一個合成，
// 讓變更集的 write／merge／approve 受專案狀態限制（22 §3「專案狀態正常」）。另外量幾個 merifold 的限制。
import { readFileSync, writeFileSync } from 'node:fs'
import { compareBehavior, define, generateTestPlan, getReachableStateCount, verifyAssertions } from '@deviltea/merifold'
const read = f => JSON.parse(readFileSync(f, 'utf8'))
const cs = read('slice-a/07-final.model.json'), pj = read('slice-b/03-final.model.json')
delete cs.assertions; delete pj.assertions
const gate = { write: 'writeContent', resolveConflict: 'writeContent', resolveLastConflict: 'writeContent', markReviewable: 'writeContent', approvalsSatisfied: 'approve', approvalWithdrawn: 'approve', merge: 'mergeChangeSet', retryMerge: 'mergeChangeSet', changeTargetClean: 'writeContent', changeTargetConflict: 'writeContent', abandon: 'writeContent', abandonWhileOutcomeUnknown: 'writeContent', targetAdvancedClean: 'periodicFetch', targetAdvancedConflict: 'periodicFetch' }
const events = {}
for (const e of Object.keys(cs.events)) events[e] = [{ member: 'changeSet', event: e }, ...(gate[e] ? [{ member: 'project', event: gate[e] }] : [])]
for (const e of ['archive', 'unarchive', 'delete', 'credentialsFailed', 'credentialsUpdated', 'g0CompletedWithWorkspace', 'g0CompletedWithoutWorkspace', 'initialChangeSetMerged']) events['project.' + e] = [{ member: 'project', event: e }]
const model = {
	kind: 'composition', id: 'projectWithOneChangeSet', defs: { changeSet: cs, project: pj }, members: { project: 'project', changeSet: 'changeSet' }, events,
	assertions: {
		archivedFreezesChangeSet: { kind: 'transition', when: { kind: 'observable', member: 'project', name: 'archived' }, assert: { kind: 'unchanged', member: 'changeSet' } },
		credFailedBlocksMerge: { kind: 'invariant', when: { kind: 'observable', member: 'project', name: 'credFailed' }, assert: { kind: 'not', of: { kind: 'enabled', event: 'merge' } } },
		credFailedMidMergeStillFinishes: { kind: 'invariant', when: { kind: 'all', of: [{ kind: 'observable', member: 'project', name: 'credFailed' }, { kind: 'observable', member: 'changeSet', name: 'mergeInProgress' }] }, assert: { kind: 'not', of: { kind: 'enabled', event: 'pushAccepted' } } },
	},
}
pj.observables = { archived: { kind: 'state', member: 'arch', is: 'archived' }, credFailed: { kind: 'state', member: 'cred', is: 'failed' } }
writeFileSync('cross/project-with-change-set.model.json', JSON.stringify(model, null, '\t'))
let t = performance.now()
const def = define(model)
console.log(`define: valid=${def.valid} ${Math.round(performance.now() - t)}ms diagnostics=${def.diagnostics.map(d => `${d.severity}:${d.code}@${d.path.join('/')}`).join(' ; ') || '無'}`)
if (def.valid) {
	console.log(`reachable=${getReachableStateCount(def)} work=${def.statistics.work}`)
	t = performance.now(); const va = verifyAssertions(def); console.log(`assertions ${va.status} ${Math.round(performance.now() - t)}ms`)
	for (const r of va.results) console.log(`  ${r.status} ${r.path.join('/')}` + (r.status === 'fail' ? ' witness=' + JSON.stringify(r.witness?.events) + ' → ' + JSON.stringify(r.witness?.snapshot ?? r.witness?.target) : ''))
	t = performance.now(); const p = generateTestPlan(def, { compact: true }); console.log(`testPlan ${p.status} cases=${p.planned.cases} bytes=${JSON.stringify(p).length} ${Math.round(performance.now() - t)}ms`)
}
// C3 用 observables 投影再比一次
const b = read('sync-cost/C3-add-ordering-condition/before.model.json'), a = read('sync-cost/C3-add-ordering-condition/after.model.json')
const r = compareBehavior(define(b), define(a), { projection: 'observables' })
console.log(`C3 compareBehavior(observables): ${r.status} witness=${JSON.stringify(r.witness?.events)} fields=${JSON.stringify(r.witness?.fields)}`)
// 用自我迴圈代替 guard 的數量
let real = 0, loops = 0
for (const d of Object.values(read('slice-a/07-final.model.json').defs)) for (const [s, st] of Object.entries(d.states)) for (const [e, tg] of Object.entries(st.on ?? {})) (tg === s && /^(require|allow|touch)/.test(e)) ? loops++ : real++
console.log(`Slice A 最終模型：真正的轉換 ${real}，只為了代替 guard 的自我迴圈 ${loops}；model JSON ${readFileSync('slice-a/07-final.model.json').length} bytes`)
