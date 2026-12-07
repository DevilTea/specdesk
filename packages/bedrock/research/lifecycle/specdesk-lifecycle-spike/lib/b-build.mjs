// 用法：node lib/b-build.mjs <cells.json> <pre|final> <unspecified=enabled|disabled> <輸出 model.json> [--gate-archive]
// 從「操作 × 成員狀態」的格子表產生 merifold 合成模型：每個成員一個 FSM，
// 每個操作是一個公開事件，目的地是各成員上的自我迴圈（merifold 沒有 guard，用「所有目的地都要可用」代替）。
import { readFileSync, writeFileSync } from 'node:fs'
const [file, which, unspecified, out] = process.argv.slice(2)
const gateArchive = process.argv.includes('--gate-archive')
const cells = JSON.parse(readFileSync(file, 'utf8'))
const col = which === 'pre' ? 0 : 1
const defs = {}
for (const [m, d] of Object.entries(cells.members)) defs[m] = { kind: 'fsm', id: m, initial: d.initial, states: Object.fromEntries(d.states.map(s => [s, (d.final ?? []).includes(s) ? { type: 'final' } : { on: {} }])) }
const events = {}
const addLoop = (m, states, name) => { for (const s of states) if (defs[m].states[s].on) defs[m].states[s].on[name] = s }
for (const [e, t] of Object.entries(cells.transitions)) {
	events[e] = []
	for (const [m, [from, to]] of Object.entries(t.moves)) { defs[m].states[from].on[e] = to; events[e].push({ member: m, event: e }) }
	const req = { ...(t.requires ?? {}) }
	if (e === 'archive' && (gateArchive || (which === 'pre' && unspecified === 'disabled'))) req.setup = ['uninitialized', 'normal']
	for (const [m, states] of Object.entries(req)) { addLoop(m, states, `allow_${e}`); events[e].push({ member: m, event: `allow_${e}` }) }
}
const unknown = []
for (const [op, row] of Object.entries(cells.operations)) {
	events[op] = []
	const allowed = { setup: [], cred: ['valid'], arch: ['active'] }
	for (const [cell, v] of Object.entries(row)) {
		const [m, s] = cell.split('=')
		let a = v[col]
		if (a === '?') { unknown.push(`${op} × ${cell}`); a = unspecified === 'enabled' ? 'yes' : 'no' }
		if (a === 'yes') allowed[m].push(s)
	}
	for (const [m, states] of Object.entries(allowed)) { addLoop(m, states, `allow_${op}`); events[op].push({ member: m, event: `allow_${op}` }) }
}
const model = {
	kind: 'composition', id: 'project', title: `專案狀態（${which}；沒寫明的格子當成 ${unspecified}${gateArchive ? '；封存要先完成 G0' : ''}）`,
	defs, members: Object.fromEntries(Object.keys(defs).map(k => [k, k])), events, finalMembers: ['arch'],
	assertions: {
		canAlwaysBeDeleted: { kind: 'recoverability', assert: { kind: 'final' } },
		bothMustBeLifted: { kind: 'invariant', when: { kind: 'any', of: [{ kind: 'state', member: 'cred', is: 'failed' }, { kind: 'state', member: 'arch', is: 'archived' }] }, assert: { kind: 'not', of: { kind: 'any', of: [{ kind: 'enabled', event: 'writeContent' }, { kind: 'enabled', event: 'mergeChangeSet' }] } } },
		canReturnToNormal: { kind: 'recoverability', when: { kind: 'all', of: [{ kind: 'state', member: 'cred', is: 'failed' }, { kind: 'state', member: 'arch', is: 'archived' }] }, assert: { kind: 'all', of: [{ kind: 'state', member: 'cred', is: 'valid' }, { kind: 'state', member: 'arch', is: 'active' }] } },
		archivedIsReadOnly: { kind: 'invariant', when: { kind: 'state', member: 'arch', is: 'archived' }, assert: { kind: 'not', of: { kind: 'any', of: ['writeContent', 'writeWorkspaceConfig', 'comment', 'approve', 'mergeChangeSet', 'branchMerge', 'createBranch', 'createReleaseTag', 'grantAccess', 'changeG0Settings'].map(event => ({ kind: 'enabled', event })) } } },
		accessCanAlwaysBeReduced: { kind: 'invariant', when: { kind: 'all', of: [{ kind: 'not', of: { kind: 'final' } }, { kind: 'state', member: 'setup', is: 'normal' }] }, assert: { kind: 'enabled', event: 'reduceAccess' } },
	},
}
writeFileSync(out, JSON.stringify(model, null, '\t'))
const sidecar = { resourceKind: 'lifecycle', id: 'project', model: out.split('/').pop(), events: Object.fromEntries([...Object.entries(cells.transitions).map(([e, t]) => [e, { actor: t.actor, condition: !!t.condition }]), ...Object.keys(cells.operations).map(o => [o, { actor: 'user', operation: true }])]) }
writeFileSync(out.replace('.model.json', '.resource.json'), JSON.stringify(sidecar, null, '\t'))
const total = Object.values(cells.operations).reduce((n, r) => n + Object.keys(r).length, 0) + 1
console.log(`${which}: 格子 ${total}，沒寫明 ${unknown.length + (which === 'pre' ? 1 : 0)}`)
if (which === 'pre') console.log('  archive × setup=configuring')
for (const u of unknown) console.log('  ' + u)
