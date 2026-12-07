// F-B6（D322）：uiux dogfood 規格（spec-tool 格式，Rule 和 Clause 分開的模型）的結構統計和 Git 歷史裡的互轉次數。
//
// 用法（在 repo 根目錄；需要 uiux 的歷史，也就是這個 repo 本身，D17）：
//   SPECDESK_YAML=<yaml 套件的路徑> node docs/research/2026-12-08-rule-clause-comparison/uiux-dogfood.mjs > docs/research/2026-12-08-rule-clause-comparison/out/uiux-dogfood.json
// SPECDESK_YAML 預設是 <cwd>/node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/index.js（和 2026-12-02 spike-rules 的 extract-uiux.mjs 相同）。
// 讀的是 Git 物件，不需要 .reference/：快照是 uiux 1e82b6db（D188），歷史是 first-parent 上所有改到 .spec 的 commit。
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const yamlPath = process.env.SPECDESK_YAML ?? join(process.cwd(), 'node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/index.js')
const YAML = createRequire(import.meta.url)(yamlPath)
const SNAPSHOT = '1e82b6db'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 })

/** 用一個 `git cat-file --batch` 讀很多 blob。 */
function readBlobs(specs) {
	if (specs.length === 0) return new Map()
	const out = execFileSync('git', ['cat-file', '--batch'], { input: specs.join('\n') + '\n', maxBuffer: 1 << 30 })
	const result = new Map()
	let offset = 0
	for (const spec of specs) {
		const nl = out.indexOf(10, offset)
		const header = out.subarray(offset, nl).toString('utf8')
		offset = nl + 1
		if (header.endsWith(' missing')) { result.set(spec, null); continue }
		const size = Number(header.split(' ')[2])
		result.set(spec, out.subarray(offset, offset + size).toString('utf8'))
		offset += size + 1
	}
	return result
}

function frontmatter(text) {
	const parts = text.split(/^---$/m)
	return YAML.parse(parts[1])
}

/** 一個 commit 上 features、contracts 的節點表：id → { kind, parent }，加上 Contract 的 constrains、Clause 的覆寫。 */
function parseUnits(files) {
	const units = new Map()
	const features = new Map()
	const contracts = new Map()
	for (const [path, text] of files) {
		if (text === null) continue
		const fm = frontmatter(text)
		if (path.includes('/features/')) {
			features.set(fm.id, { title: fm.title, rules: (fm.rules ?? []).map(r => r.id) })
			for (const r of fm.rules ?? []) units.set(r.id, { kind: 'rule', parent: fm.id, statement: String(r.statement).replace(/\s+/g, ' ') })
		}
		else if (path.includes('/contracts/')) {
			contracts.set(fm.id, { title: fm.title, constrains: fm.constrains ?? [], clauses: (fm.clauses ?? []).map(c => c.id) })
			for (const c of fm.clauses ?? []) units.set(c.id, { kind: 'clause', parent: fm.id, statement: String(c.statement).replace(/\s+/g, ' '), constrains: c.constrains })
		}
	}
	return { units, features, contracts }
}

function treeFiles(commit) {
	const list = git('ls-tree', '-r', '--name-only', commit, '--', '.spec/features', '.spec/contracts').split('\n').filter(Boolean)
	const blobs = readBlobs(list.map(path => `${commit}:${path}`))
	return new Map(list.map(path => [path, blobs.get(`${commit}:${path}`)]))
}

// ---- 快照 ----

const snap = parseUnits(treeFiles(SNAPSHOT))
const scenarioFiles = git('ls-tree', '-r', '--name-only', SNAPSHOT, '--', '.spec/scenarios').split('\n').filter(Boolean)
const scenarioText = readBlobs(scenarioFiles.map(path => `${SNAPSHOT}:${path}`))
const demonstrates = { rule: 0, clause: 0, feature: 0, contract: 0, other: 0 }
let scenarios = 0
let scenariosTouchingClause = 0
for (const text of scenarioText.values()) {
	for (const block of text.split(/\n(?=\s*@spec:id:)/)) {
		const targets = [...block.matchAll(/@spec:demonstrates:([0-9a-f-]{36})/g)].map(m => m[1])
		if (targets.length === 0) continue
		scenarios++
		let clause = false
		for (const t of targets) {
			const unit = snap.units.get(t)
			if (unit) { demonstrates[unit.kind]++; if (unit.kind === 'clause') clause = true }
			else if (snap.features.has(t)) demonstrates.feature++
			else if (snap.contracts.has(t)) { demonstrates.contract++; clause = true }
			else demonstrates.other++
		}
		if (clause) scenariosTouchingClause++
	}
}

/** Clause 實際約束的 Feature：自己的 constrains（覆寫）或 Contract 的 constrains；指向 Rule 時換成那條 Rule 的 Feature。 */
function scopeFeatures(clause, contract) {
	const targets = clause.constrains ?? contract.constrains
	const set = new Set()
	let ruleTargets = 0
	for (const t of targets) {
		const unit = snap.units.get(t)
		if (unit?.kind === 'rule') { set.add(unit.parent); ruleTargets++ }
		else set.add(t)
	}
	return { features: set, ruleTargets, overridden: clause.constrains !== undefined }
}

const contractRows = []
const breadth = { 1: 0, 2: 0, '3-5': 0, '6+': 0 }
let overridden = 0
let withRuleTargets = 0
for (const [id, contract] of snap.contracts) {
	const row = { id, title: contract.title, clauses: contract.clauses.length, contractConstrains: contract.constrains.length, overridden: 0, ruleTargetClauses: 0, singleFeatureClauses: 0 }
	for (const cid of contract.clauses) {
		const scope = scopeFeatures(snap.units.get(cid), contract)
		const n = scope.features.size
		breadth[n === 1 ? 1 : n === 2 ? 2 : n <= 5 ? '3-5' : '6+']++
		if (scope.overridden) { row.overridden++; overridden++ }
		if (scope.ruleTargets > 0) { row.ruleTargetClauses++; withRuleTargets++ }
		if (n === 1) row.singleFeatureClauses++
	}
	contractRows.push(row)
}

// Rule 的文字提到 Contract（例如 "see the Command-line interface Contract"）或直接寫 Clause 的 UUID：Feature 把內容交給 Contract。
const clauseIds = new Set([...snap.units].filter(([, u]) => u.kind === 'clause').map(([id]) => id))
let rulesCitingContract = 0
let rulesCitingClauseId = 0
let clausesCitingRuleId = 0
for (const unit of snap.units.values()) {
	if (unit.kind === 'rule') {
		if (/\bContract\b/.test(unit.statement)) rulesCitingContract++
		if ([...unit.statement.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g)].some(m => clauseIds.has(m[0]))) rulesCitingClauseId++
	}
	else if ([...unit.statement.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g)].some(m => snap.units.get(m[0])?.kind === 'rule')) clausesCitingRuleId++
}

// ---- 歷史：first-parent 上每一個改到 .spec 的 commit，比較前後的節點表 ----

const commits = git('rev-list', '--reverse', '--first-parent', SNAPSHOT, '--', '.spec').split('\n').filter(Boolean)
const history = { commits: commits.length, conversions: [], moves: { rule: 0, clause: 0 }, contractsCreated: 0, contractsDeleted: 0, overrideAdded: 0, overrideRemoved: 0, contractScopeChanges: 0, clausesCreated: 0, rulesCreated: 0, rulesDeleted: 0, clausesDeleted: 0, recreatedAcrossKinds: [] }
let files = new Map()
let prev = parseUnits(files)
for (const commit of commits) {
	const changed = git('diff-tree', '-r', '--no-commit-id', '--name-status', '--first-parent', '-m', commit, '--', '.spec/features', '.spec/contracts').split('\n').filter(Boolean)
	const seen = new Set()
	const reads = []
	for (const line of changed) {
		const [status, ...paths] = line.split('\t')
		for (const path of paths) {
			if (seen.has(path)) continue
			seen.add(path)
			if (status.startsWith('D') && path === paths[0] && paths.length === 1) files.delete(path)
			else reads.push(path)
		}
		if (status.startsWith('R')) files.delete(paths[0])
	}
	const blobs = readBlobs(reads.map(path => `${commit}:${path}`))
	for (const path of reads) {
		const text = blobs.get(`${commit}:${path}`)
		if (text === null) files.delete(path)
		else files.set(path, text)
	}
	const next = parseUnits(files)
	for (const [id, unit] of next.units) {
		const before = prev.units.get(id)
		if (!before) { if (unit.kind === 'clause') history.clausesCreated++; else history.rulesCreated++; continue }
		if (before.kind !== unit.kind) history.conversions.push({ commit, id, from: before.kind, to: unit.kind, fromParent: (before.kind === 'rule' ? prev.features : prev.contracts).get(before.parent)?.title, toParent: (unit.kind === 'rule' ? next.features : next.contracts).get(unit.parent)?.title, statement: unit.statement.slice(0, 160) })
		else if (before.parent !== unit.parent) history.moves[unit.kind]++
		if (unit.kind === 'clause' && before.kind === 'clause') {
			if (before.constrains === undefined && unit.constrains !== undefined) history.overrideAdded++
			if (before.constrains !== undefined && unit.constrains === undefined) history.overrideRemoved++
		}
	}
	for (const [id, contract] of next.contracts) {
		const before = prev.contracts.get(id)
		if (!before) history.contractsCreated++
		else if (JSON.stringify([...before.constrains].sort()) !== JSON.stringify([...contract.constrains].sort())) history.contractScopeChanges++
	}
	for (const id of prev.contracts.keys()) if (!next.contracts.has(id)) history.contractsDeleted++
	// 換 ID 的互轉：同一個 commit 刪掉一條 Rule、新增一條文字相近的 Clause（或反過來），ID 對不上，只能比文字。
	const removed = [...prev.units].filter(([id]) => !next.units.has(id))
	const added = [...next.units].filter(([id]) => !prev.units.has(id))
	for (const [, gone] of removed) {
		if (gone.kind === 'rule') history.rulesDeleted++
		else history.clausesDeleted++
		const match = added.find(([, unit]) => unit.kind !== gone.kind && similarity(unit.statement, gone.statement) >= 0.6)
		if (match) history.recreatedAcrossKinds.push({ commit, from: gone.kind, to: match[1].kind, similarity: Number(similarity(match[1].statement, gone.statement).toFixed(2)), before: gone.statement.slice(0, 160), after: match[1].statement.slice(0, 160) })
	}
	prev = next
}
history.finalMatchesSnapshot = prev.units.size === snap.units.size && [...prev.units].every(([id, unit]) => snap.units.get(id)?.kind === unit.kind && snap.units.get(id)?.parent === unit.parent)

/** 兩段文字的詞集合 Jaccard 相似度（小寫、只留英數字）。 */
function similarity(a, b) {
	const words = text => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
	const x = words(a)
	const y = words(b)
	let both = 0
	for (const w of x) if (y.has(w)) both++
	return both / (x.size + y.size - both || 1)
}

const totals = { features: snap.features.size, rules: [...snap.units.values()].filter(u => u.kind === 'rule').length, contracts: snap.contracts.size, clauses: clauseIds.size, scenarios }
console.log(JSON.stringify({
	snapshot: SNAPSHOT,
	totals,
	contracts: contractRows.sort((a, b) => b.clauses - a.clauses),
	clauseScopeBreadth: breadth,
	clausesWithOverride: overridden,
	clausesTargetingRules: withRuleTargets,
	rulesCitingContract,
	rulesCitingClauseId,
	clausesCitingRuleId,
	demonstrates,
	scenariosTouchingClause,
	history: { ...history, conversionCount: history.conversions.length },
}, null, '\t'))
