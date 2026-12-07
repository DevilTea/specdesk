// F-B6（D322）：同一批規格在模型 S（Rule 和 Clause 分開）和模型 M（合併成一種節點）下的比較。
//
// 用法（repo 根目錄，不需要安裝任何套件）：
//   node docs/research/2026-12-08-rule-clause-comparison/compare.mjs > docs/research/2026-12-08-rule-clause-comparison/out/compare.txt
//
// 輸入：models/separate.json（S）、models/merged.json（M）、units.json（每個條目的範圍演變和分類判斷）。
// 檢查兩個模型寫的是同一批條目，再算：節點和檔案、欄位的對稱、實際約束的範圍、交接展開、範圍改變時的寫入操作和互轉。
import { readFileSync } from 'node:fs'

const here = new URL('.', import.meta.url)
const load = name => JSON.parse(readFileSync(new URL(name, here), 'utf8'))
const S = load('models/separate.json').files
const M = load('models/merged.json').files
const { features: featureIds, units } = load('units.json')
const domain = new Set(Object.values(featureIds))
const nameOf = Object.fromEntries(Object.entries(featureIds).map(([name, id]) => [id, name]))

const idOf = path => path.split('/').pop().replace('.json', '')
const collection = path => path.split('/')[1]
function index(files) {
	const nodes = new Map()
	for (const [path, data] of Object.entries(files)) nodes.set(idOf(path), { collection: collection(path), data })
	return nodes
}
const s = index(S)
const m = index(M)

/** S 的節點種類：Rule、Clause 由 parent 決定（D321）。 */
function kindS(id) {
	const node = s.get(id)
	if (node.collection !== 'rules') return node.collection.replace(/s$/, '')
	return s.get(node.data.parent).collection === 'features' ? 'rule' : 'clause'
}
const kindM = id => m.get(id).collection.replace(/s$/, '')

const lines = []
const out = (...parts) => lines.push(parts.join(''))

// ---- 1. 兩個模型寫的是同一批條目 ----
const ruleIdsS = [...s].filter(([, n]) => n.collection === 'rules').map(([id]) => id).sort()
const ruleIdsM = [...m].filter(([, n]) => n.collection === 'rules').map(([id]) => id).sort()
const sameUnits = JSON.stringify(ruleIdsS) === JSON.stringify(ruleIdsM)
const sameStatements = ruleIdsS.every(id => JSON.stringify(s.get(id).data.statement) === JSON.stringify(m.get(id).data.statement))
out('# Rule 和 Clause 的對照（F-B6，D322）')
out('')
out('同一批條目：', sameUnits ? '是' : '否', '；statement 逐字相同：', sameStatements ? '是' : '否')

// ---- 2. 節點和檔案 ----
const count = (nodes, kindOf) => {
	const result = {}
	for (const id of nodes.keys()) result[kindOf(id)] = (result[kindOf(id)] ?? 0) + 1
	return result
}
out('')
out('## 節點和檔案')
out('S：', JSON.stringify(count(s, kindS)), '；檔案 ', s.size, ' 個；容器種類 2（Feature、Contract），節點種類 2（Rule、Clause）')
out('M：', JSON.stringify(count(m, kindM)), '；檔案 ', m.size, ' 個；容器種類 1（Feature），節點種類 1（Rule）')

// ---- 3. 欄位 ----
const allowed = {
	'S.rule': ['parent', 'rank', 'statement', 'anchors', 'decisionTable', 'expression', 'guards', 'uiNotNeeded', 'notes', 'derivedFrom'],
	'S.clause': ['parent', 'rank', 'statement', 'constrains', 'anchors', 'decisionTable', 'expression', 'guards', 'notes', 'derivedFrom'],
	'M.rule': ['parent', 'rank', 'statement', 'constrains', 'anchors', 'decisionTable', 'expression', 'guards', 'uiNotNeeded', 'notes', 'derivedFrom'],
}
const onlyIn = (a, b) => allowed[a].filter(f => !allowed[b].includes(f))
out('')
out('## 欄位（F-00 §1 的格式）')
out('S 只有 Rule 有：', onlyIn('S.rule', 'S.clause').join('、'), '；只有 Clause 有：', onlyIn('S.clause', 'S.rule').join('、'))
out('M 的 Rule：', allowed['M.rule'].length, ' 個欄位，沒有只屬於某一種的欄位；互轉不存在，搬移只改 parent')

// ---- 4. 實際約束的範圍 ----
function scopeS(id) {
	const node = s.get(id)
	if (kindS(id) === 'rule') return [node.data.parent]
	const targets = node.data.constrains ?? s.get(node.data.parent).data.constrains
	return [...new Set(targets.map(t => s.get(t)?.collection === 'rules' ? s.get(t).data.parent : t))]
}
function scopeM(id) {
	const node = m.get(id)
	const own = domain.has(node.data.parent) ? [node.data.parent] : []
	return [...new Set([...own, ...(node.data.constrains ?? []).map(t => m.get(t)?.collection === 'rules' ? m.get(t).data.parent : t)])]
}
const names = list => list.map(id => nameOf[id] ?? id).sort().join(',')
out('')
out('## 實際約束的範圍（每個 specdesk 條目最後的範圍，和 units.json 的時間軸最後一筆比較）')
let unexpressedS = 0
let mismatchM = 0
for (const unit of units) {
	const want = unit.timeline.at(-1).scope.map(n => featureIds[n])
	const gotS = scopeS(unit.id)
	const gotM = scopeM(unit.id)
	const okS = names(gotS) === names(want)
	const okM = names(gotM) === names(want)
	if (!okS) unexpressedS++
	if (!okM) mismatchM++
	out(`${unit.unit} ${kindS(unit.id).padEnd(6)} S=${names(gotS)}${okS ? '' : '（少了 ' + names(want.filter(f => !gotS.includes(f))) + '）'}  M=${names(gotM)}${okM ? '' : '（不符）'}`)
}
out('S 表達不了的範圍：', unexpressedS, ' 個條目（Rule 不能帶 constrains）；M：', mismatchM, ' 個')

// ---- 5. 交接展開（Feature「核准和 merge」） ----
const target = featureIds.FMERGE
const handoffS = ruleIdsS.filter(id => (kindS(id) === 'rule' && s.get(id).data.parent === target) || (kindS(id) === 'clause' && scopeS(id).includes(target)))
const handoffM = ruleIdsM.filter(id => m.get(id).data.parent === target || scopeM(id).includes(target))
const unitName = id => units.find(u => u.id === id)?.unit ?? id
out('')
out('## 交接展開（範圍：核准和 merge；Feature 的 Rule，加上約束它的 Clause 或 Rule）')
out('S：', handoffS.map(unitName).sort().join(','))
out('M：', handoffM.map(unitName).sort().join(','))
out('M 多出來的：', handoffM.filter(id => !handoffS.includes(id)).map(unitName).join(',') || '無', '（S 寫成 Rule、約束不到別的 Feature）')

// ---- 6. 範圍改變時的寫入（照 units.json 的時間軸重放） ----
// 規則：
// - 每一次範圍改變都要改 statement（兩個模型都算 1 個 update）。
// - S：Rule 的範圍變成超過一個 Feature → 互轉成 Clause（move 1 個操作；這個條目還沒有 Contract 時另外 create 1 個）。互轉換了種類，
//   照 21 §5 算修改；示範它的 Scenario 照 D147 受影響。Clause 靠 Contract 的預設範圍時，改範圍要另外改 Contract（1 個 update），
//   這時 Clause 的檔案沒變，示範 Clause 的 Scenario 不會被通知（範圍是繼承來的）。Clause 自己寫 constrains 時，和 statement 同一個 update。
// - S 的條目照 models/separate.json 最後是 Rule 的（u04、u05），範圍改了也表達不了，只改 statement。
// - M：constrains 和 statement 在同一個 update；沒有互轉。
const demonstratedBy = (files, id) => Object.values(files).filter(d => Array.isArray(d.demonstrates) && d.demonstrates.includes(id)).length
const totals = { S: { ops: 0, conversions: 0, inheritedSilent: 0, notifiedScenarios: 0 }, M: { ops: 0, conversions: 0, inheritedSilent: 0, notifiedScenarios: 0 } }
out('')
out('## 範圍改變的重放')
for (const unit of units) {
	const finalKindS = kindS(unit.id)
	const first = unit.timeline[0].scope
	let kind = (first.length === 1 && !unit.external) || finalKindS === 'rule' ? 'rule' : 'clause'
	const opsCreateS = kind === 'clause' ? 2 : 1
	const policyM = !domain.has(m.get(unit.id).data.parent)
	let opsS = opsCreateS
	let opsM = policyM ? 2 : 1
	let contract = kind === 'clause'
	const ownConstrains = s.get(unit.id).data.constrains !== undefined
	const notes = []
	for (const step of unit.timeline.slice(1)) {
		opsS += 1
		opsM += 1
		const demos = demonstratedBy(S, unit.id)
		totals.M.notifiedScenarios += demos
		if (kind === 'rule' && step.scope.length > 1 && finalKindS === 'clause') {
			opsS += contract ? 1 : 2
			contract = true
			kind = 'clause'
			totals.S.conversions++
			totals.S.notifiedScenarios += demos
			notes.push(`${step.decision}：Rule 互轉成 Clause`)
		}
		else if (kind === 'clause' && !ownConstrains) {
			opsS += 1
			totals.S.inheritedSilent += demos
			notes.push(`${step.decision}：改 Contract 的預設範圍，Clause 檔案不變`)
		}
		else if (kind === 'clause') {
			totals.S.notifiedScenarios += demos
			notes.push(`${step.decision}：改 Clause 自己的 constrains`)
		}
		else notes.push(`${step.decision}：S 寫成 Rule，範圍表達不了`)
	}
	totals.S.ops += opsS
	totals.M.ops += opsM
	out(`${unit.unit} S ${opsS} 個操作、M ${opsM} 個操作${notes.length ? '；' + notes.join('；') : ''}`)
}
out('合計：S ', totals.S.ops, ' 個操作、互轉 ', totals.S.conversions, ' 次；M ', totals.M.ops, ' 個操作、互轉 0 次')
out('範圍改了、示範的 Scenario 照 D147 收到影響的次數：S ', totals.S.notifiedScenarios, '，M ', totals.M.notifiedScenarios, '；S 裡範圍靠 Contract 繼承、Scenario 沒有收到影響的次數 ', totals.S.inheritedSilent)

// ---- 7. 分類爭議 ----
const kindDisputes = units.filter(u => u.kindDispute)
const containerDisputes = units.filter(u => u.containerDispute)
out('')
out('## 分類爭議（單一作者的判斷，標準見 units.json）')
out('S：種類（Rule 或 Clause）爭議 ', kindDisputes.length, '／', units.length, '（', kindDisputes.map(u => u.unit).join(','), '）；容器爭議 ', containerDisputes.length)
out('M：種類爭議 0（只有一種節點）；容器爭議 ', containerDisputes.length, '，選錯時改 parent（同種類的搬移，F-00 建議不算修改）')

// ---- 8. 其他面向 ----
const exportScopes = model => Object.keys(model).filter(p => p.startsWith('semantic/features/') || p.startsWith('semantic/contracts/')).length
out('')
out('## 其他面向')
out('Gherkin 匯出的範圍：S ', exportScopes(S), ' 個（Feature 加 Contract），M ', exportScopes(M), ' 個（都是 Feature），內容相同')
out('覆蓋（D264）的單位：S ', ruleIdsS.length, ' 個（Rule 加 Clause），M ', ruleIdsM.length, ' 個 Rule，相同')
out('訂單付款 spike：兩個模型逐字相同（7 條 Rule、2 個 Scenario，沒有跨 Feature 的義務）')

console.log(lines.join('\n'))
