import { describe, expect, it } from 'vitest'

import enUS from '../app/i18n/locales/en-US.json'
import zhTW from '../app/i18n/locales/zh-TW.json'
import { claimText, reachedText, type Claim, type ClaimCopy } from '../app/utils/spec-claims'
import type { ClaimResultView, Named, OutOfRangeView } from '../src/platform/semantic/claim-evidence'
import { UNLIKE_TEXTS, type Limit } from '../src/platform/semantic/state-model/check-claim'
import type { ReasonCode } from '../src/platform/semantic/state-model/reasons'

// 主張的結果在 Workbench 寫成的句子（17 §5.3、§5.6、§9.4，計畫 4a (3)）。驗收：
// (S1) 伺服器會給的每一個代碼，兩種語言都有自己的句子。
// (S2) 結論、說的是誰、限定、原因寫成看得懂的句子；沒有檢查的和檢查過的分得出來，什麼都沒有檢查到的不寫成成立，不確定有沒有檢查到的另外寫。
// (S3) 走法一步一格：做了什麼、哪些值從什麼變成什麼；不知道、沒有值和空的寫得不一樣。
// (S4) 兩筆不同的原因、限定寫出來也不同：沒有自己那一句的細節附在後面。
// (S5) 檢查時走到不合規定的值時，主張上有提示，走法列得出來。

const sentence = (catalog: unknown, key: string): unknown => key.split('.').reduce<unknown>((at, part) => typeof at === 'object' && at !== null ? (at as Record<string, unknown>)[part] : undefined, catalog)
const copyOf = (catalog: unknown): ClaimCopy => ({
	has: key => typeof sentence(catalog, key) === 'string',
	t: (key, named = {}) => {
		const found = sentence(catalog, key)
		if (typeof found !== 'string') throw new Error(`沒有這一句：${key}`)
		return found.replace(/\{(\w+)\}/gu, (_all, name: string) => {
			if (!(name in named)) throw new Error(`${key} 少了 ${name}`)
			return String(named[name])
		})
	},
})
const named = (key: string, title?: string): Named => ({ id: `id-${key}`, key, ...(title ? { title } : {}) })
const claim = (more: object): Claim => ({ id: 'c', key: 'c', kind: 'invariant', conditions: [], ...more }) as unknown as Claim
const done = (result: ClaimResultView) => claimText(claim({ checked: true, result }), copyOf(zhTW))
const all = <T extends string>(items: Readonly<Record<T, true>>): readonly T[] => Object.keys(items) as T[]

const CODES = all<ReasonCode>({
	spec_invalid: true, effect_missing: true, effect_conflict: true, value_unknown: true, value_out_of_type: true, outcome_undecided: true, external_after_failed_condition: true, unavailable_unhandled: true, exists_unhandled: true, choice_impossible: true,
	subject_not_given: true, subject_unclear: true, construct_not_compared: true, owner_missing: true, start_guessed: true, assume_never_holds: true, subjects_too_few: true, threshold_not_reached: true, fresh_not_exhausted: true, values_not_covered: true,
	not_found_in_range: true, budget: true, replay_mismatch: true,
})
const LIMITS = all<Limit['kind']>({ rows: true, subjects: true, number: true, values: true, setting: true, start: true, names_apart: true, treated_as_endless: true })

describe.each([['en-US', enUS], ['zh-TW', zhTW]])('每一個代碼都有句子（S1）：%s', (_locale, catalog) => {
	it('原因、限定和狀態', () => {
		for (const key of [...[...CODES, 'over_claim_limit'].map(code => `reason.${code}`), ...LIMITS.map(kind => `limit.${kind}`)]) expect(sentence(catalog, `spec.claims.${key}`), key).toEqual(expect.stringMatching(/\S/u))
		const copy = copyOf(catalog)
		for (const state of ['running', 'queued', 'unavailable']) expect(claimText(claim({ checked: false, state }), copy).conclusion).toMatch(/\S/u)
		for (const conclusion of ['holds', 'fails', 'undecided'] as const) {
			for (const vacuous of ['subject', 'premise', 'unsure'] as const) expect(claimText(claim({ checked: true, result: { conclusion, vacuous } }), copy).notes).toHaveLength(1)
		}
	})
})

describe('句子（S2）', () => {
	it('結論分得出證明、限定、不成立、沒有查完和沒有檢查', () => {
		const conclusions = [
			done({ conclusion: 'holds', level: 'proved' }), done({ conclusion: 'holds', level: 'bounded' }), done({ conclusion: 'holds', level: 'proved', vacuous: 'premise' }), done({ conclusion: 'fails' }), done({ conclusion: 'undecided' }),
			claimText(claim({ checked: false }), copyOf(zhTW)), claimText(claim({ checked: false, result: { conclusion: 'undecided', reasons: [{ code: 'over_claim_limit', limit: 500 }] } }), copyOf(zhTW)),
		]
		expect(conclusions.map(item => [item.conclusion, item.tone])).toEqual([
			['成立（證明）', 'success'], ['成立，只在下面列的範圍裡', 'success'], ['什麼都沒有檢查到', 'warning'], ['不成立', 'error'], ['沒有查完', 'warning'], ['還沒檢查', 'neutral'], ['沒有檢查', 'warning'],
		])
		expect(conclusions.at(-1)!.reasons).toEqual(['主張的數量超過上限 500，這一條沒有檢查'])
	})

	it('不確定有沒有檢查到的不寫成什麼都沒有檢查到，也不寫成成立', () => {
		for (const level of ['proved', 'bounded'] as const) expect([done({ conclusion: 'holds', level, vacuous: 'unsure' })].map(item => [item.conclusion, item.tone])).toEqual([['不確定有沒有檢查到東西', 'warning']])
	})

	it('走不到的是哪一組', () => {
		const result: ClaimResultView = { conclusion: 'fails', given: [{ noun: named('kind', '種類'), value: 'bb' }] }
		expect(done(result).notes).toEqual(['種類 是 bb 時走不到，可能還有別的值也走不到。'])
		expect(claimText(claim({ checked: true, result }), copyOf(enUS)).notes).toEqual(['It cannot be reached for 種類 is bb. Other values may be unreachable too.'])
	})

	it('沒有寫層級時不當成證明', () => {
		expect(done({ conclusion: 'holds' }).conclusion).toBe('成立，只在下面列的範圍裡')
	})

	it('說的是誰、每一份屬於誰', () => {
		const change = { kind: 'noun', ...named('cs', '變更集') } as const
		expect(done({ conclusion: 'holds', level: 'proved', about: [change], owned: [{ subject: change, nouns: [named('n', '核准數'), named('d', '有沒有改動')] }, { nouns: [named('o', '開過幾個')] }] }).scope)
			.toEqual(['說的是每一個「變更集」。', '每一個「變更集」各有一份：「核准數」、「有沒有改動」。', '整個系統共用一份：「開過幾個」。'])
		expect(done({ conclusion: 'holds', level: 'proved', about: [] }).scope).toEqual(['說的是整個系統。'])
	})

	it('限定和原因帶位置；認不得的照寫代碼', () => {
		expect(done({ conclusion: 'holds', level: 'bounded', limits: [{ kind: 'setting', noun: named('most', '最多試幾次'), value: '3' }, { kind: 'names_apart', nouns: [named('a', '訂單編號'), named('b', '票號')] }, { kind: 'rows', noun: { ...named('l', '清單'), fields: [named('f', '欄位')] }, most: 3 }, { kind: 'later', noun: named('x') }], excluded: [[{ noun: named('a', '訂單編號'), value: 'ab' }]] }))
			.toMatchObject({ limits: ['照現在的設定：「最多試幾次」是 3', '不同的編號之間當成不會重複：「訂單編號」、「票號」', '「清單 的 欄位」最多看到 3 筆', '其他限定（later）「x」'], notes: ['沒有問永遠不會存在的：訂單編號 是 ab。'] })
		expect(done({ conclusion: 'undecided', reasons: [{ code: 'effect_missing', operation: named('add', '加一'), outcome: named('done', '完成'), nouns: [named('a', '數量')] }, { code: 'budget', detail: 'cpu' }, { code: 'budget', detail: 'later' }, { code: 'value_unknown', detail: UNLIKE_TEXTS, operation: named('add', '加一'), nouns: [named('a', '數量')] }, { code: 'newer' }, { code: 'spec_invalid', node: named('add', '加一'), errors: ['effect.missing'] }] }).reasons)
			.toEqual(['寫了會改，但沒有寫改成什麼：「加一」的結果「完成」、「數量」', '檢查的時間用完了', '檢查的上限用完了（later）', '兩邊的文字型別寫法不同，比不出相不相等；把兩邊的型別寫成一樣：「加一」、「數量」', '其他原因（newer）', '和它有關的 Spec 有錯，改好才能往下查：「加一」、effect.missing'])
	})

	it('只差在細節的原因和限定寫出來也不同（S4）', () => {
		const reasons = (code: string, ...items: readonly object[]) => done({ conclusion: 'undecided', reasons: items.map(item => ({ code, ...item })) }).reasons
		expect(reasons('construct_not_compared', { detail: 'choices.fresh' }, { detail: 'for' })).toEqual(['用到這個版本還不檢查的寫法（choices.fresh）', '用到這個版本還不檢查的寫法（for）'])
		expect(reasons('value_unknown', { detail: 'assert' }, { comparison: 'assert:1' }, { comparison: 'assert:2', nouns: [named('a', '數量')] })).toEqual(['值不知道（assert）', '值不知道（比較 assert:1）', '值不知道（比較 assert:2）：「數量」'])
		expect(reasons('outcome_undecided', { rule: 'r1' }, { rule: 'r2' }, { table: { id: 't1', key: 'gate' } }, { table: { id: 't2', key: 'price' }, rule: 'r1' })).toEqual(['看不出會不會發生，或會是哪個結果（規則 r1）', '看不出會不會發生，或會是哪個結果（規則 r2）', '看不出會不會發生，或會是哪個結果（決策表 gate）', '看不出會不會發生，或會是哪個結果（規則 r1、決策表 price）'])
		expect(reasons('effect_conflict', { effects: ['e1', 'e2'] }, { effects: ['e1', 'e3'] })).toEqual(['同一個結果有好幾個效果，改成什麼對不起來（效果在規則 e1、e2）', '同一個結果有好幾個效果，改成什麼對不起來（效果在規則 e1、e3）'])
		// 有自己那一句的不重複寫細節。
		expect(reasons('value_out_of_type', { detail: 'other_subject' })).toEqual(['做完之後的值可能超出它的型別（別的對象做的）'])
		expect(reasons('budget', { detail: 'cpu' })).toEqual(['檢查的時間用完了'])
		const limits = done({ conclusion: 'holds', level: 'bounded', limits: [{ kind: 'later', subject: { kind: 'lifecycle', ...named('job', '工作') }, operation: named('add', '加一'), most: 3, value: '7' }, { kind: 'later' }] }).limits
		expect(limits).toEqual(['其他限定（later）「工作」、「加一」、最多 3、值是 7', '其他限定（later）'])
	})
})

describe('走法（S3）', () => {
	it('一步一格，寫出誰變了、不確定的原因和從哪裡開始看', () => {
		const lamp = named('lamp', '燈')
		const text = done({ conclusion: 'undecided', possiblePath: {
			given: [{ noun: named('cs', '變更集'), value: 'a' }], start: { values: [{ noun: named('n', '數量'), value: null }], states: [{ lifecycle: lamp, state: named('off', '關') }] }, watchedFrom: 1,
			steps: [
				{ kind: 'call', operation: named('add', '加一'), outcome: named('done', '完成'), params: [{ noun: named('p', '多少'), value: '1' }], created: [{ kind: 'noun', ...named('cs', '變更集') }], changes: [{ noun: named('n', '數量'), before: { value: null }, after: { value: null, unknown: [''] } }, { other: true, lifecycle: lamp, from: named('off', '關'), to: named('on', '開') }] },
				{ kind: 'outside', noun: named('w', '天氣'), value: '' },
				{ kind: 'event', lifecycle: lamp, event: named('blow', '燒壞'), doubts: [{ code: 'outcome_undecided' }] },
				{ kind: 'idle' },
			],
		} })
		expect(text.pathTitle).toBe('有一條可能的走法會出錯')
		expect(text.path).toEqual({
			given: '這一次看的是 變更集 是 a', start: ['數量 是 沒有值', '燈 是 關'], startWatched: false, end: '到這裡，主張可能不成立',
			steps: [
				{ title: '加一：完成', details: ['帶入：多少 是 1', '建立了「變更集」', '數量：沒有值 → 不知道', '別的那一個，燈：關 → 開'], doubts: [], watched: true },
				{ title: '外面把 天氣 變成 空的', details: [], doubts: [], watched: false },
				{ title: '燈發生「燒壞」', details: [], doubts: ['看不出會不會發生，或會是哪個結果'], watched: false },
				{ title: '時間過去，沒有做任何事', details: [], doubts: [], watched: false },
			],
		})
	})

	it('清單和欄位裡不知道的那一格也寫出來', () => {
		const text = done({ conclusion: 'fails', path: { start: { values: [{ noun: named('l', '清單'), value: [{ a: null }], unknown: ['/0/a'] }] }, steps: [] } })
		expect(text.path!.start[0]).toContain('不知道')
		expect(text.path!.end).toBe('到這裡，主張不成立')
	})
})

describe('走到不合規定的值（S5）', () => {
	const sold: OutOfRangeView = { operation: named('sell', '賣出'), outcome: named('done', '完成'), noun: named('stock', '庫存'), path: { start: { values: [{ noun: named('stock', '庫存'), value: '0' }] }, steps: [{ kind: 'call', operation: named('sell', '賣出'), outcome: named('done', '完成') }] } }

	it.each(['holds', 'fails', 'undecided'] as const)('主張上有提示，走法另外列：%s', (conclusion) => {
		const text = done({ conclusion, outOfRange: [sold] })
		expect(text.notes).toEqual(['檢查時走到了不合規定的值。下面只列確定走得到的，可能還有別的。'])
		expect(text.reached).toEqual([{
			title: '「賣出」的結果「完成」讓「庫存」變成不合規定的值',
			path: { start: ['庫存 是 0'], startWatched: false, steps: [{ title: '賣出：完成', details: [], doubts: [], watched: false }], end: '做完這一步，「庫存」的值不合規定' },
		}])
		expect(done({ conclusion }).reached).toEqual([])
	})

	it('沒有列、但是值可能超出時，寫明沒有列不代表沒有；和別的原因無關時不寫', () => {
		const text = done({ conclusion: 'undecided', reasons: [{ code: 'value_out_of_type' }] })
		expect(text.notes).toEqual(['有值可能不合規定，但看不出是不是真的會走到，所以沒有列出怎麼走。沒有列不代表沒有問題。'])
		expect(text.reached).toEqual([])
		expect(done({ conclusion: 'undecided', reasons: [{ code: 'budget' }] }).notes).toEqual([])
	})

	it('沒有查完的那一條可能的走法和走到不合規定的值是同一條時，只留後者；有別的不同時兩條都留', () => {
		const same = { ...sold.path!, steps: [{ ...sold.path!.steps[0]!, doubts: [{ code: 'value_out_of_type', operation: sold.operation, outcome: sold.outcome, nouns: [sold.noun] }] }] } as never
		const only = done({ conclusion: 'undecided', outOfRange: [sold], possiblePath: same })
		expect([only.path, only.pathTitle, only.reached.length]).toEqual([undefined, undefined, 1])
		for (const possiblePath of [
			{ ...sold.path!, start: {} },
			{ ...sold.path!, steps: [{ ...sold.path!.steps[0]!, doubts: [{ code: 'value_unknown', nouns: [sold.noun] }] }] },
			{ ...sold.path!, steps: [{ ...sold.path!.steps[0]!, doubts: [{ code: 'value_out_of_type', operation: sold.operation, outcome: sold.outcome, nouns: [named('cash', '現金')] }] }] },
		] as never[]) expect(done({ conclusion: 'undecided', outOfRange: [sold], possiblePath }).pathTitle).toBe('有一條可能的走法會出錯')
		// 反例一定留著。
		expect(done({ conclusion: 'fails', outOfRange: [sold], path: sold.path! }).pathTitle).toBe('怎麼走會不成立')
	})

	it('條件的標題是要求的語氣，不成立時不會看成已經成立', () => {
		const titles = (locale: typeof zhTW | typeof enUS) => ['assert', 'assert__reachability', 'assert__recoverability'].map(key => (locale.spec.claims.condition as Record<string, string>)[key])
		expect([titles(zhTW), titles(enUS as never)]).toEqual([['要成立的是', '要走得到的是', '一定還要走得到的是'], ['Must hold', 'Must be reachable', 'Must still be reachable']])
	})

	it('診斷上的用同一份句子；沒有給走法時只寫哪裡', () => {
		const bare: OutOfRangeView = { operation: sold.operation, outcome: sold.outcome, noun: sold.noun }
		expect(reachedText([sold, bare], copyOf(enUS)).map(item => [item.title, item.path?.steps.length])).toEqual([1, undefined].map(steps => ['The outcome “完成” of “賣出” gives “庫存” a value that is not allowed', steps]))
	})
})
