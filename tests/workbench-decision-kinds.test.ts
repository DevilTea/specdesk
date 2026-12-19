import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { contradictionKey, DECISION_REFUSAL_KEYS, decisionField, decisionKindsFor, decisionRefusalReason, findingRow, waivableContradictions } from '../app/utils/decision-kinds'
import { bindDecision, type KnownContradiction, type WaiverEvaluator } from '../src/platform/handoff/waivers'
import type { DecisionBind } from '../src/platform/reviews/decision-binding'

// 驗收依據：Issue #264（owner 2026-12-17 選定的 B2 a：「解決留言串的表單加種類選擇：純文字、接受為驗證依據、豁免（挑要豁免的矛盾）；伺服器的
// 拒絕照 11 §7.4 顯示。」）；11 §7.4（豁免、記錄時的拒絕）〔共識：D265、D278、D329〕〔推得：D353、D357〕；27 §4 第 4 點。這裡是
// Workbench 決定給哪些選項、送什麼、怎麼說明拒絕的依據；伺服器照樣每個請求重新檢查。

const RULE = '01900000-0000-7000-8000-000000000001'
const SCENARIO = '01900000-0000-7000-8000-000000000002'
const ROW = '01900000-0000-7000-8000-000000000003'
const OTHER_ROW = '01900000-0000-7000-8000-000000000004'

describe('the kinds of Decision a thread can be resolved with (Issue #264; 11 §7.4, D278)', () => {
	it('offers plain text, accepting evidence and waiving on a thread about a Rule', () => {
		expect(decisionKindsFor({ kind: 'review', anchor: { node: RULE }, anchorKind: 'rule' })).toEqual(['plain', 'accept_as_evidence', 'waive'])
	})

	it('offers no accepted evidence on other nodes or on an example row: verification evidence belongs to Rules (11 §6, §7.4)', () => {
		expect(decisionKindsFor({ kind: 'review', anchor: { node: SCENARIO }, anchorKind: 'scenario' })).toEqual(['plain', 'waive'])
		expect(decisionKindsFor({ kind: 'review', anchor: { node: SCENARIO, row: ROW }, anchorKind: 'scenario' })).toEqual(['plain', 'waive'])
		expect(decisionKindsFor({ kind: 'review', anchor: { node: 'n' }, anchorKind: 'noun' })).toEqual(['plain', 'waive'])
	})

	it('offers only plain text on a thread not anchored on a semantic node, and on an impact confirmation thread (11 §7.4)', () => {
		expect(decisionKindsFor({ kind: 'review', anchor: { changeSetId: 'cs' }, anchorKind: 'change-set' })).toEqual(['plain'])
		expect(decisionKindsFor({ kind: 'review', anchor: { topicId: 't' }, anchorKind: 'topic' })).toEqual(['plain'])
		expect(decisionKindsFor({ kind: 'review', anchor: { resourceId: 'r' }, anchorKind: 'fixture' })).toEqual(['plain'])
		expect(decisionKindsFor({ kind: 'impact', anchor: { changeSetId: 'cs' }, anchorKind: 'change-set' })).toEqual(['plain'])
	})
})

describe('which known contradiction a waiver may name (11 §7.4)', () => {
	const found = [
		{ code: 'example.mismatch', path: `/examples/rows/${ROW}/expect/a`, message: 'm1', row: ROW },
		{ code: 'example.mismatch', path: `/examples/rows/${OTHER_ROW}/expect/a`, message: 'm2', row: OTHER_ROW },
		{ code: 'event_path.blocked', path: '/eventPath/events/1', message: 'm3' },
	]
	it('lists every one on the node for a thread about the whole node, and only that row\'s for a thread about one row', () => {
		expect(waivableContradictions(found, undefined)).toEqual(found)
		expect(waivableContradictions(found, ROW)).toEqual([found[0]])
		expect(waivableContradictions(undefined, undefined)).toEqual([])
	})
})

describe('the decision a resolve request sends (11 §7.4; reviews.ts transition)', () => {
	it('sends plain text as the text itself, and nothing when it is empty', () => {
		expect(decisionField({ kind: 'plain', text: '  ok  ', node: RULE })).toBe('ok')
		expect(decisionField({ kind: 'plain', text: '  ', node: RULE })).toBeUndefined()
	})

	it('sends accepted evidence without a finding, and waives with the code, the anchored node and the position', () => {
		expect(decisionField({ kind: 'accept_as_evidence', text: 'Checked by hand.', node: RULE })).toEqual({ body: 'Checked by hand.', kind: 'accept_as_evidence' })
		const finding = { code: 'example.mismatch', path: `/examples/rows/${ROW}/expect/a` }
		expect(decisionField({ kind: 'waive', text: 'Known.', node: SCENARIO, finding })).toEqual({ body: 'Known.', kind: 'waive', finding: { code: 'example.mismatch', node: SCENARIO, path: finding.path } })
		expect(contradictionKey(finding)).not.toBe(contradictionKey({ ...finding, code: 'example.infeasible' }))
	})

	it('sends nothing for a kind without its explanation, or a waiver without a chosen contradiction (the server requires both)', () => {
		expect(decisionField({ kind: 'accept_as_evidence', text: ' ', node: RULE })).toBeUndefined()
		expect(decisionField({ kind: 'waive', text: 'Known.', node: SCENARIO })).toBeUndefined()
		expect(decisionField({ kind: 'waive', text: '', node: SCENARIO, finding: { code: 'c', path: '' } })).toBeUndefined()
	})
})

/** 一個只回答 `bindDecision` 用到的問題的 evaluator。 */
function evaluator(involved: (node: string, path: string) => readonly DecisionBind[] | undefined, covers = false): WaiverEvaluator {
	return { stablePath: (_node, path) => path, involved, holds: () => true, covers: () => covers, inEffect: () => true }
}
const digest = `sha256:${'0'.repeat(64)}`
const refusalOf = (result: ReturnType<typeof bindDecision>): string => {
	if (result.ok) throw new Error('expected a refusal')
	return result.message
}

describe('the reasons the server refuses to record a Decision, in the UI language (11 §7.4)', () => {
	it('recognizes each refusal bindDecision sends', () => {
		const mismatch: KnownContradiction = { code: 'example.mismatch', node: SCENARIO, path: `/examples/rows/${ROW}/expect/a` }
		const involved = () => [{ node: SCENARIO, digest }, { node: SCENARIO, row: ROW, digest }]
		const cases: [ReturnType<typeof bindDecision>, string][] = [
			[bindDecision(evaluator(involved), [], { node: RULE, kind: 'rule' }, { kind: 'accept_as_evidence', finding: { code: 'c', node: RULE, path: '' } }), 'evidenceWithFinding'],
			[bindDecision(evaluator(involved), [], { node: SCENARIO, kind: 'scenario' }, { kind: 'accept_as_evidence' }), 'evidenceNotOnRule'],
			[bindDecision(evaluator(() => undefined), [], { node: RULE, kind: 'rule' }, { kind: 'accept_as_evidence' }), 'anchorMissing'],
			[bindDecision(evaluator(involved), [mismatch], { node: SCENARIO, kind: 'scenario' }, { kind: 'waive', finding: { ...mismatch, node: RULE } }), 'findingNotOnAnchor'],
			[bindDecision(evaluator(involved), [mismatch], { node: SCENARIO, row: OTHER_ROW, kind: 'scenario' }, { kind: 'waive', finding: mismatch }), 'findingNotOnRow'],
			[bindDecision(evaluator(involved), [], { node: SCENARIO, kind: 'scenario' }, { kind: 'waive', finding: mismatch }), 'noSuchContradiction'],
			[bindDecision(evaluator(() => [{ node: RULE, digest }]), [mismatch], { node: SCENARIO, kind: 'scenario' }, { kind: 'waive', finding: mismatch }), 'anchorNotInvolved'],
			[bindDecision(evaluator(() => Array.from({ length: 501 }, (_, index) => ({ node: index === 0 ? SCENARIO : `n${String(index).padStart(4, '0')}`, digest }))), [mismatch], { node: SCENARIO, kind: 'scenario' }, { kind: 'waive', finding: mismatch }), 'tooManyNodes'],
			[bindDecision(evaluator(() => undefined), [], { node: SCENARIO, kind: 'scenario' }, { kind: 'waive' }), 'anchorMissing'],
			[bindDecision(evaluator(involved), [], { node: SCENARIO, kind: 'scenario' }, { kind: 'waive' }), 'nothingToWaive'],
			[bindDecision(evaluator(involved, false), [mismatch], { node: SCENARIO, kind: 'scenario' }, { kind: 'waive' }), 'involvesOtherNodes'],
		]
		for (const [result, reason] of cases) expect(decisionRefusalReason(refusalOf(result)), refusalOf(result)).toBe(reason)
	})

	it('recognizes the refusals reviews.ts sends before binding, and they are still in the server code', async () => {
		const source = await readFile(new URL('../src/server/projects/reviews.ts', import.meta.url), 'utf8')
		// 和 transition 裡的樣板字串同樣的寫法（種類、刪除與否是插進去的值）。
		const notOnNode = (kind: string) => `A ${kind} Decision is recorded on a thread anchored on a semantic node or on a row of an examples table: it binds the digest of that node (11 §7.4).`
		const missing = (state: string, kind: string) => `The anchor of this thread is ${state} in the version given by at, so a ${kind} Decision cannot bind its digest (11 §7.4).`
		expect(source).toContain('Decision is recorded on a thread anchored on a semantic node or on a row of an examples table: it binds the digest of that node (11 §7.4).')
		expect(source).toContain('in the version given by at, so a ${decision.request.kind} Decision cannot bind its digest (11 §7.4).')
		expect(decisionRefusalReason(notOnNode('waive'))).toBe('notOnNode')
		expect(decisionRefusalReason(notOnNode('accept_as_evidence'))).toBe('notOnNode')
		expect(decisionRefusalReason(missing('deleted', 'waive'))).toBe('anchorDeleted')
		expect(decisionRefusalReason(missing('not', 'accept_as_evidence'))).toBe('anchorMissing')
	})

	it('leaves any other message to the general sentence', () => {
		expect(decisionRefusalReason('body is the message text; it cannot be empty.')).toBeUndefined()
		expect(decisionRefusalReason(undefined)).toBeUndefined()
	})

	it('has a sentence for every reason in both UI languages', async () => {
		for (const locale of ['en-US', 'zh-TW']) {
			const catalog = JSON.parse(await readFile(new URL(`../app/i18n/locales/${locale}.json`, import.meta.url), 'utf8')) as { changeSet: { threads: { decision: { refusal: Record<string, string> } } } }
			for (const key of DECISION_REFUSAL_KEYS) expect(catalog.changeSet.threads.decision.refusal[key], `${locale} ${key}`).toBeTruthy()
		}
	})
})

describe('where a recorded waiver is (11 §7.4: the position is the row ID on an example row, D357)', () => {
	it('reads the row of a position on an example row, and nothing elsewhere', () => {
		expect(findingRow(`/examples/rows/${ROW}/expect/a`)).toBe(ROW)
		expect(findingRow(`/examples/rows/${ROW}`)).toBe(ROW)
		expect(findingRow('/eventPath/events/1')).toBeUndefined()
		expect(findingRow('/anchors/sha256:aa')).toBeUndefined()
	})
})
