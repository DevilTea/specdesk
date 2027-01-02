import { execFileSync } from 'node:child_process'
import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { ValidationDiagnostic } from '../src/platform/derived-index/index'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { ChangeSetGitError, containedCommits, containsCommit } from '../src/platform/git/change-sets'
import { withGitSession } from '../src/platform/git/isolated-git'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { newKnownContradictions, type MergeValidation } from '../src/platform/derived-index/merge-check'
import { validateDerivedIndex, blocksMerge } from '../src/platform/derived-index/validate'
import { bindDecision, knownContradictionsIn, waiverEvaluator } from '../src/platform/handoff/waivers'
import { NON_CONTENT_DIAGNOSTIC_RULES, RETIRED_WRITE_DIAGNOSTICS } from '../src/platform/rejections/counts'
import { localExpressionIssues, ruleCompositionFindings } from '../src/platform/semantic/expression-compile'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { dataInconsistencies } from '../src/platform/semantic/grades'
import { clearNameCache } from '../src/platform/semantic/names'
import { validateSemanticData } from '../src/platform/semantic/schema'
import { applySettingsChange, blockingCoverageGapsOf, COVERAGE_GAP_KINDS, initialWorkspaceSettings, validateWorkspaceSettings, WorkspaceSettingsError } from '../src/platform/workspace/settings'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { preExistingIn } from '../src/platform/derived-index/new-contradictions'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { annotateDiagnostics, waivedContradictions, workspaceValidationDiagnostics } from '../src/server/projects/workspace-validation'
import { expressionWorkspace, indexOf, refusalOf, revisionOf, stored, validate, write } from './support/expressions'
import { git, makeDirectoryOutsideGit } from './support/git'
import { elementsOf } from './support/lifecycle-elements'

// 驗收依據：21 §4「問題的分級」〔共識：D472〕、設計 docs/rfc/research/modeling-extension.md §13（〔草案〕，以 D472 為準）、phase-1「建模擴充」第 0 步。
// (A) 寫入只拒絕 A 級；(B) 資料不一致寫得進去，validate 報 error（擋 merge、G2），實際上已刪除的資源只警告（D257）；(C) merge 擋這次新造成的已知矛盾
// （merge 結果有、目標分支 merge 前沒有，用診斷碼、節點和位置比對，D459），可以豁免，抽樣的反例只擋 G2；(D) FSM 沒用到的事件是未完成；
// (E) 覆蓋缺口每一種都可以由 Workspace 設定改成擋 G2，預設不擋。

const cleanup: string[] = []

afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const contradiction = (extra: Partial<ValidationDiagnostic> = {}): ValidationDiagnostic => ({ level: 'advisory', kind: 'knownContradiction', code: 'example.mismatch', file: 'semantic/scenarios/s.json', node: 's', path: '/examples/rows/0/expect/c', message: 'm', ...extra })

describe('the levels of a check (A and B, 21 §4, D472)', () => {
	it('keeps the same diagnostic for both levels of one problem, and B is what the full check adds to the storage check, counted as a multiset', () => {
		const a = { code: 'x', path: '/a', message: 'm' }
		const b = { code: 'y', path: '/b', message: 'n' }
		expect(dataInconsistencies([a, b, b], [a, b])).toEqual([b])
		expect(dataInconsistencies([a], [a])).toEqual([])
	})

	it('reports constrains naming the Rule itself only when it checks consistency and knows the Rule\'s ID (B)', () => {
		const parent = '019a0000-0000-7000-8000-000000000001'
		const id = '019a0000-0000-7000-8000-000000000002'
		const data = { parent, rank: 'a0', statement: [{ text: 'R' }], constrains: [id] }
		expect(validateSemanticData('rule', data, { id, scope: 'storage' })).toEqual([])
		expect(validateSemanticData('rule', data, { id }).map(item => [item.code, item.path])).toEqual([['semantic.constrains_self', '/constrains/0']])
	})

	it('writes a noun whose type contradicts itself; validate blocks the merge, and only warns once the noun is deleted (B, D257)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const written = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'quantity', title: '數量', definition: 'd', type: { type: 'integer', min: '5', max: '1' } } }])
		const id = written.aliases['tmp:n']!
		const mine = async () => (await validate(engine)).filter(item => item.node === id).map(item => [item.level, item.code, item.path])
		expect(await mine()).toEqual([['error', 'semantic.noun_type_invalid', '/type']])
		await write(engine, [{ op: 'delete', id }], { [id]: await revisionOf(engine, 'noun', id) })
		expect(await mine()).toEqual([['warning', 'semantic.noun_type_invalid', '/type']])
		// 形狀錯照樣是 A 級，寫入拒絕。
		expect((await refusalOf(write(engine, [{ op: 'create', kind: 'noun', data: { key: 'other', title: 'o', definition: 'd', type: { type: 'integer', precision: 2 } } }]))).map(item => item.code)).toEqual(['semantic.noun_type_invalid'])
	})

	it('writes an example row that leaves an input column out and a decision table value outside its output type; validate reports both as errors (B)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const written = await write(engine, [
			{ op: 'create', kind: 'noun', data: { key: 'total', title: '總額', definition: 'd', type: { type: 'integer', min: '0' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '總額小於 10 時折扣是 -1。', decisionTable: { key: 'discount', inputs: ['total'], outputs: [{ key: 'off', type: { type: 'integer', min: '0' } }], hitPolicy: 'unique', rules: [{ key: 'small', when: { total: { lt: '10' } }, then: { off: '-1' } }, { key: 'large', when: { total: { gte: '10' } }, then: { off: '1' } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '結帳', when: ['結帳'], then: ['看到折扣'], demonstrates: ['tmp:r'], examples: { inputs: ['total'], expects: [], rows: [{ source: 'requirement', values: {}, expect: {} }] } } },
		])
		const found = await validate(engine)
		const of = (alias: string) => found.filter(item => item.node === written.aliases[alias] && item.level === 'error').map(item => item.code)
		expect(of('tmp:r')).toContain('semantic.decision_table_invalid')
		expect(of('tmp:s')).toContain('semantic.examples_invalid')
		expect(blocksMerge(found).length).toBeGreaterThan(0)
	})
})

describe('a compile that runs out of work is an incomplete check, not a refusal (D, §13.4, D472)', () => {
	it('writes a Rule whose own formula goes over the compile limit, and validate reports expression.limit as advisory', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const written = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '三。', expression: { formulas: { three: { type: { type: 'integer' }, expression: { op: 'add', args: [{ literal: { type: 'integer', value: '1' } }, { literal: { type: 'integer', value: '2' } }] } } } } } },
		])
		const id = written.aliases['tmp:r']!
		const data = await stored(engine, 'rule', id)
		const limits = { maxNodes: 1 }
		expect(localExpressionIssues(id, data, limits)).toEqual([])
		const found = ruleCompositionFindings(new ExpressionWorld([{ kind: 'rule', id, deleted: false, data }]), id, limits)
		expect(found.map(item => [item.level, item.kind, item.code])).toEqual([['advisory', 'checkIncomplete', 'expression.limit']])
		expect(ruleCompositionFindings(new ExpressionWorld([{ kind: 'rule', id, deleted: false, data }]), id)).toEqual([])
	})
})

describe('an FSM event nothing uses is unfinished (D, §13.4, D349 revised by D472)', () => {
	it('is written, and validate lists it as advisory unfinished at the event', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const doc = elementsOf({ subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } })
		const machine = Object.entries(doc.machines).find(([, item]) => item.kind === 'fsm')!
		const unused = '019a0000-0000-7000-8000-0000000000ee'
		;(machine[1] as unknown as { events: Record<string, unknown> }).events[unused] = { key: 'jam' }
		const created = await engine.collection('lifecycle').create(doc as never)
		const found = (await validate(engine)).filter(item => item.node === created.id && item.code === 'lifecycle.unused_event')
		expect(found.map(item => [item.level, item.kind, item.path])).toEqual([['advisory', 'unfinished', `/machines/${machine[0]}/events/${unused}`]])
	})
})

describe('a merge blocks the known contradictions it brings (C, 21 §4, D459, D472)', () => {
	it('counts the contradictions the target branch does not have, matched by code, node and place, as many times as they appear; a sampled counterexample like a proved one (D505)', () => {
		const one = contradiction()
		const other = contradiction({ path: '/examples/rows/1/expect/c' })
		// base 有同一個：不是新的。訊息不同也算同一個（D459 不比訊息）。
		expect(newKnownContradictions([one], [{ ...one, message: 'changed' }])).toEqual([])
		expect(newKnownContradictions([one, other], [one])).toEqual([other])
		// 同一個鍵在結果裡兩筆、base 一筆：多出來的那筆是新的。
		expect(newKnownContradictions([one, one], [one])).toEqual([one])
		// 抽樣找到的反例和證明找到的一樣算。沒有節點的、不是已知矛盾的不算。
		const sampled = contradiction({ sampling: { found: 'sample' } as never })
		expect(newKnownContradictions([sampled], [])).toEqual([sampled])
		expect(newKnownContradictions([sampled], [sampled])).toEqual([])
		const proved = contradiction({ sampling: { found: 'proof' } as never })
		expect(newKnownContradictions([proved], [])).toEqual([proved])
		expect(newKnownContradictions([contradiction({ node: undefined })], [])).toEqual([])
		expect(newKnownContradictions([contradiction({ kind: 'unfinished' })], [])).toEqual([])
	})

	// D483 (3)：任一邊有預算用完而沒查完的例子表，那張表上的矛盾不算這次造成的（只擋 G2）；表以外的位置、別的節點照樣算。
	it('does not count a contradiction on an examples table either side ran out of budget on, but does on one over a per-row limit (D483 (3))', () => {
		const onTable = contradiction()
		const elsewhere = contradiction({ path: '/decisionTable/rules/0' })
		const otherNode = contradiction({ node: 'other' })
		const incomplete: ValidationDiagnostic = { level: 'advisory', kind: 'checkIncomplete', code: 'example.evaluation_incomplete', path: '/examples/rows/3', node: onTable.node!, message: 'budget', example: { budgetExhausted: true } }
		expect(newKnownContradictions([onTable, elsewhere, otherNode], [incomplete])).toEqual([elsewhere, otherNode])
		expect(newKnownContradictions([onTable, incomplete], [])).toEqual([])
		expect(newKnownContradictions([onTable], [])).toEqual([onTable])
		// 同一個診斷碼來自每一列決定性的上限（沒有 `budgetExhausted`）：兩邊相同，不排除。
		const limit: ValidationDiagnostic = { ...incomplete, path: '/examples/rows/0/expect/c', message: 'maxListItems', example: {} }
		expect(newKnownContradictions([limit, onTable], [limit])).toEqual([onTable])
	})

	// D505：另一邊在同一個位置超過上限、沒有檢查時，矛盾照樣算；是不是本來就有由重放分（`new-contradictions.test.ts`）。
	it('counts a contradiction at a position the other side did not check because of the limit (D505)', () => {
		const conflict = contradiction({ code: 'effect.conflict', path: '/outcomes/0' })
		const elsewhere = contradiction({ code: 'effect.conflict', path: '/outcomes/1' })
		const skipped: ValidationDiagnostic = { level: 'advisory', kind: 'checkIncomplete', code: 'effect.conflict_check_incomplete', path: '/outcomes/0', node: conflict.node!, message: 'budget', sampling: { claim: 'effect', budgetExhausted: true } }
		expect(newKnownContradictions([conflict, elsewhere], [skipped])).toEqual([conflict, elsewhere])
		expect(newKnownContradictions([conflict, skipped], [])).toEqual([conflict])
	})

	// D483 (2)：比對時例子表的列索引換成列 ID。在不符的列前面插一列通過的列，同一筆不符不算新的（merge 和 validate_change_set 的 `preExisting`）；
	// 新插的不符列照樣是新的。診斷本身的 path 不變。
	it('matches example rows by row ID, so a passing row inserted before a mismatch does not make it new (D483 (2))', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const written = await write(engine, [
			{ op: 'create', kind: 'noun', data: { key: 'quantity', title: '數量', definition: 'd', type: { type: 'integer', min: '0' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '兩倍。', expression: { formulas: { double: { type: { type: 'integer' }, expression: { op: 'mul', args: [{ noun: 'quantity' }, { literal: { type: 'integer', value: '2' } }] } } } } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '兩倍', when: ['算'], then: ['看到'], demonstrates: ['tmp:r'], examples: { inputs: ['quantity'], expects: ['double'], rows: [{ title: 'wrong', source: 'requirement', values: { quantity: '1' }, expect: { double: '3' } }] } } },
		])
		const s = written.aliases['tmp:s']!
		const baseIndex = await indexOf(engine)
		const base = await validateDerivedIndex(baseIndex)
		const rows = async (list: readonly JsonObject[]) => {
			await write(engine, [{ op: 'update', id: s, data: { title: '兩倍', when: ['算'], then: ['看到'], demonstrates: [written.aliases['tmp:r']!], examples: { inputs: ['quantity'], expects: ['double'], rows: list as JsonObject[] } } }], { [s]: await revisionOf(engine, 'scenario', s) })
			clearDerivedIndexCache()
			const index = await indexOf(engine)
			return { index, diagnostics: await validateDerivedIndex(index) }
		}
		const wrong = { title: 'wrong', source: 'requirement', values: { quantity: '1' }, expect: { double: '3' } }
		const inserted = await rows([{ title: 'right', source: 'requirement', values: { quantity: '2' }, expect: { double: '4' } }, wrong])
		const mismatches = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code === 'example.mismatch' && item.node === s)
		const rowOf = (item: ValidationDiagnostic) => item.path.split('/').slice(0, 4).join('/')
		expect(mismatches(base).map(rowOf)).toEqual(['/examples/rows/0'])
		expect(mismatches(inserted.diagnostics).map(rowOf)).toEqual(['/examples/rows/1'])
		expect(newKnownContradictions(inserted.diagnostics, base, { result: inserted.index, base: baseIndex })).toEqual([])
		// 沒有索引時照位置比：同一筆不符被當成新的（改這一條之前的行為）。
		expect(mismatches(newKnownContradictions(inserted.diagnostics, base))).toHaveLength(1)
		const annotated = await annotateDiagnostics(inserted.index, inserted.diagnostics, await preExistingIn({ index: baseIndex, diagnostics: base }, inserted, claimGate('wait')))
		expect(annotated.filter(item => item.code === 'example.mismatch' && item.node === s).map(item => [rowOf(item), item.preExisting === true])).toEqual([['/examples/rows/1', true]])
		// 前面插的是另一筆不符的列：它是新的，原本那筆不是。
		const another = await rows([{ title: 'also wrong', source: 'requirement', values: { quantity: '2' }, expect: { double: '5' } }, wrong])
		expect(newKnownContradictions(another.diagnostics, base, { result: another.index, base: baseIndex }).map(rowOf)).toEqual(['/examples/rows/0'])
	})

	it('refuses with the operation\'s own code and lists the open contradictions, and lets the waived ones through', async () => {
		const one = contradiction()
		const other = contradiction({ node: 't', file: 'semantic/scenarios/t.json' })
		const merge: MergeValidation = { diagnostics: [one, other], contradictions: [one, other], result: undefined as never, open: [] }
		const run = (waived: readonly ValidationDiagnostic[]) => workspaceValidationDiagnostics({ code: 'merge.invalid_result', config: PRODUCT_WORKSPACE_INDEX, read: async () => merge, contradictions: { code: 'merge.new_contradiction', waived: async () => new Set(waived) } })
		const open = await run([])
		expect(open.blocking.map(item => [item.code, item.path])).toEqual([['merge.new_contradiction', '/'], [one.code, one.path], [other.code, other.path]])
		expect(open.blocking[0]!.message).toContain('2 known contradiction(s)')
		const partly = await run([one])
		expect(partly.blocking.map(item => item.code)).toEqual(['merge.new_contradiction', other.code])
		expect((await run([one, other])).blocking).toEqual([])
		// B 級（error）不能豁免：豁免涵蓋的集合裡有它也照樣擋（21 §4 的表）。
		const error: ValidationDiagnostic = { level: 'error', code: 'validation.target_kind', file: 'semantic/rules/r.json', node: 'r', path: '/derivedFrom/0', message: 'kind' }
		const withError: MergeValidation = { diagnostics: [error, one], contradictions: [one], result: undefined as never, open: [] }
		const blocked = await workspaceValidationDiagnostics({ code: 'merge.invalid_result', config: PRODUCT_WORKSPACE_INDEX, read: async () => withError, contradictions: { code: 'merge.new_contradiction', waived: async () => new Set([error, one]) } })
		expect(blocked.blocking.map(item => item.code)).toEqual(['merge.invalid_result', 'validation.target_kind'])
		// 驗證結果只是診斷（沒有比對 base）時照舊只看 error。
		expect((await workspaceValidationDiagnostics({ code: 'merge.invalid_result', config: PRODUCT_WORKSPACE_INDEX, read: async () => [one], contradictions: { code: 'merge.new_contradiction' } })).blocking).toEqual([])
	})

	it('takes a waive Decision bound to the contradiction on the merge result as a waiver, and not once the node changed', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const ops = (expected: string) => [
			{ op: 'create' as const, kind: 'noun' as const, data: { key: 'quantity', title: '數量', definition: 'd', type: { type: 'integer', min: '0' } } },
			{ op: 'create' as const, kind: 'feature' as const, alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:r', data: { parent: 'tmp:f', statement: '兩倍。', expression: { formulas: { double: { type: { type: 'integer' }, expression: { op: 'mul', args: [{ noun: 'quantity' }, { literal: { type: 'integer', value: '2' } }] } } } } } },
			{ op: 'create' as const, kind: 'scenario' as const, alias: 'tmp:s', data: { title: '兩倍', when: ['算'], then: ['看到'], demonstrates: ['tmp:r'], examples: { inputs: ['quantity'], expects: ['double'], rows: [{ source: 'requirement', values: { quantity: '1' }, expect: { double: expected } }] } } },
		]
		const written = await write(engine, ops('3'))
		const scenario = written.aliases['tmp:s']!
		const index = await indexOf(engine)
		const diagnostics = await validateDerivedIndex(index)
		const contradictions = diagnostics.filter(item => item.kind === 'knownContradiction' && item.node === scenario)
		expect(contradictions.map(item => item.code)).toEqual(['example.mismatch'])
		const merge: MergeValidation = { diagnostics, contradictions, result: index, open: [] }
		const evaluator = waiverEvaluator(index, PRODUCT_IMPACT_POLICY)
		const bound = bindDecision(evaluator, knownContradictionsIn(diagnostics), { node: scenario, kind: 'scenario' }, { kind: 'waive', finding: { code: contradictions[0]!.code, node: scenario, path: contradictions[0]!.path } })
		if (!bound.ok) throw new Error(bound.message)
		expect([...waivedContradictions(merge, [bound.binding], PRODUCT_IMPACT_POLICY)]).toEqual(contradictions)
		// 不是豁免的 Decision 不算。
		expect([...waivedContradictions(merge, [{ ...bound.binding, kind: 'accept_as_evidence' }], PRODUCT_IMPACT_POLICY)]).toEqual([])
		// 改了 Rule（digest 不同）之後，舊的豁免不再涵蓋。
		const rule = written.aliases['tmp:r']!
		await write(engine, [{ op: 'update', id: rule, data: { parent: written.aliases['tmp:f']!, statement: '三倍。', expression: { formulas: { double: { type: { type: 'integer' }, expression: { op: 'mul', args: [{ noun: 'quantity' }, { literal: { type: 'integer', value: '3' } }] } } } } } }], { [rule]: await revisionOf(engine, 'rule', rule) })
		clearDerivedIndexCache()
		const changed = await indexOf(engine)
		const after = (await validateDerivedIndex(changed)).filter(item => item.kind === 'knownContradiction' && item.node === scenario)
		expect([...waivedContradictions({ diagnostics: after, contradictions: after, result: changed, open: [] }, [bound.binding], PRODUCT_IMPACT_POLICY)]).toEqual([])
	})
})

describe('which merged change sets count for the waivers of a merge (D394, D482 (4))', () => {
	it('counts a commit in the history of one of the tips; not one only on another branch, unknown, or not a commit ID', async () => {
		const repo = await makeDirectoryOutsideGit('specdesk-contains-')
		cleanup.push(repo)
		git(repo, 'init', '-q', '-b', 'main')
		const commitOn = (message: string) => {
			git(repo, 'commit', '-q', '--allow-empty', '-m', message)
			return git(repo, 'rev-parse', 'HEAD').trim()
		}
		const root = commitOn('root')
		const merged = commitOn('a change set merged into main')
		const main = commitOn('main moves on')
		git(repo, 'checkout', '-q', '-b', 'dev', root)
		const dev = commitOn('a change set merged into dev')
		const contains = (commit: string, tips: readonly string[]) => withGitSession({ kind: 'none' }, session => containsCommit(session, repo, commit, tips))
		expect(await contains(merged, [main])).toBe(true)
		expect(await contains(merged, [dev, main])).toBe(true)
		expect(await contains(dev, [main])).toBe(false)
		expect(await contains(main, [dev])).toBe(false)
		expect(await contains('0'.repeat(40), [main])).toBe(false)
		expect(await contains('main', [main])).toBe(false)

		// 一次問一批（讀規格時判斷留言串的 merge）：答案和逐個問相同，不管有幾個都只跑一次 git。
		const missing = '0'.repeat(40)
		const all = [root, merged, main, dev, missing, 'main', merged]
		for (const tips of [[main], [dev], [root], [dev, main]]) {
			const { answer, runs } = await withGitSession({ kind: 'none' }, async (session) => {
				let runs = 0
				const counted = { ...session, run: (...args: Parameters<typeof session.run>) => {
					runs += 1
					return session.run(...args)
				} }
				return { answer: await containedCommits(counted, repo, all, tips), runs }
			})
			const expected = new Set<string>()
			for (const commit of all) if (await contains(commit, tips)) expected.add(commit)
			expect(answer).toEqual(expected)
			expect(runs).toBe(1)
		}
		// 來源讀不到：丟出錯誤，不當成沒有包含（D394）。
		await expect(withGitSession({ kind: 'none' }, session => containedCommits(session, repo, [merged], [missing]))).rejects.toBeInstanceOf(ChangeSetGitError)

		// 伺服器的時鐘快了一小時又校正回來：之後的 commit 時間比較早，照樣算有包含。
		const at = (time: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, env: { ...process.env, GIT_AUTHOR_DATE: time, GIT_COMMITTER_DATE: time } })
		git(repo, 'checkout', '-q', '-b', 'skewed', root)
		at('2030-01-01T13:00:00Z', 'commit', '-q', '--allow-empty', '-m', 'merged while the clock was fast')
		const fast = git(repo, 'rev-parse', 'HEAD').trim()
		for (let minute = 10; minute < 20; minute++) at(`2030-01-01T12:${minute}:00Z`, 'commit', '-q', '--allow-empty', '-m', `later ${minute}`)
		// 目標分支要直接接在 root 後面：離共同祖先遠一點，排除式的 `rev-list` 不會提早停，這一段就抓不到它的錯。
		git(repo, 'checkout', '-q', '-b', 'target', root)
		at('2030-01-01T12:01:00Z', 'commit', '-q', '--allow-empty', '-m', 'target')
		at('2030-01-01T12:30:00Z', 'merge', '-q', '--no-ff', '-m', 'dev into main', 'skewed')
		const tip = git(repo, 'rev-parse', 'HEAD').trim()
		expect(await contains(fast, [tip])).toBe(true)
		expect(await withGitSession({ kind: 'none' }, session => containedCommits(session, repo, [fast], [tip]))).toEqual(new Set([fast]))
	})
})

describe('the Workspace setting that makes coverage gaps block G2 (E, 20 §2, D472)', () => {
	const base = initialWorkspaceSettings({ schemaVersion: 1, defaultBranch: 'main' }) as unknown as JsonObject

	it('accepts a list of known kinds, each once, and nothing else; leaving it out blocks nothing', () => {
		const valid = (settings: unknown) => validateWorkspaceSettings(settings)
		expect(valid(base).ok).toBe(true)
		expect(blockingCoverageGapsOf(base)).toEqual(new Set())
		const all = { ...base, handoff: { blockingCoverageGaps: [...COVERAGE_GAP_KINDS] } }
		expect(valid(all).ok).toBe(true)
		expect(blockingCoverageGapsOf(all)).toEqual(new Set(COVERAGE_GAP_KINDS))
		expect(valid({ ...base, handoff: {} }).ok).toBe(true)
		const issues = (settings: unknown) => {
			const result = valid(settings)
			return result.ok ? [] : result.diagnostics.map(item => [item.code, item.path])
		}
		expect(issues({ ...base, handoff: { blockingCoverageGaps: ['ui'] } })).toEqual([['workspace.invalid_value', '/handoff/blockingCoverageGaps/0']])
		expect(issues({ ...base, handoff: { blockingCoverageGaps: ['testBasis', 'testBasis'] } })).toEqual([['workspace.duplicate_entry', '/handoff/blockingCoverageGaps/1']])
		expect(issues({ ...base, handoff: { blockingCoverageGaps: 'testBasis' } })).toEqual([['workspace.invalid_value', '/handoff/blockingCoverageGaps']])
		expect(issues({ ...base, handoff: { gapsBlock: true } }).map(([code]) => code)).toEqual(['workspace.unknown_field'])
	})

	it('changes only the given handoff fields with update, and checks the result', () => {
		const next = applySettingsChange(base, { op: 'update', handoff: { blockingCoverageGaps: ['exampleTargets'] } })
		expect(next.settings.handoff).toEqual({ blockingCoverageGaps: ['exampleTargets'] })
		expect(next.settings.branches).toEqual(base.branches)
		expect(() => applySettingsChange(base, { op: 'update', handoff: { blockingCoverageGaps: ['nope'] } })).toThrow(WorkspaceSettingsError)
	})
})

describe('the write rejection counts after the grading (26 §3, D480, D472)', () => {
	it('keeps the codes no longer refused at write time as content problems for the old counts', () => {
		for (const code of RETIRED_WRITE_DIAGNOSTICS) expect(NON_CONTENT_DIAGNOSTIC_RULES[code], code).toBeUndefined()
		expect([...RETIRED_WRITE_DIAGNOSTICS].sort()).toEqual(['lifecycle.unused_event', 'semantic.constrains_own_parent', 'semantic.constrains_self', 'semantic.decision_table_guard_unanchored', 'semantic.relation_target_kind'])
	})
})
