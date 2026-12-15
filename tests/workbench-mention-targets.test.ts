import { describe, expect, it } from 'vitest'
import { REVIEW_MENTION_MAX } from '../src/platform/reviews/mentions'
import { filterMentionCandidates, MENTION_TARGET_MAX, mentionCandidates, mentionsField, mentionSelectionFull, pruneMentionSelection, toggleMention, type MentionCandidate } from '../app/utils/mention-targets'

// 驗收依據：27 §5（mention 成員或職責；寫在訊息旁的結構化欄位 `mentions: [{accountId} | {roleId}]`，不解析內文；對象不是目前的成員
// 或職責時整則拒絕；一則最多 50 個不同的對象）、D150、D293；docs/plan/phase-1.md P1-27（寫訊息時挑要提及的對象）。這裡只是
// Workbench 挑選和送出的規則，伺服器照樣每個請求重新檢查。

const member = (id: string, change: Partial<{ username: string; displayName: string; active: boolean }> = {}) => ({ accountId: id, username: `user-${id}`, displayName: `Person ${id}`, active: true, ...change })
const role = (id: string, name = `Role ${id}`) => ({ id, name })
const account = (id: string): MentionCandidate => ({ kind: 'account', id, name: `Person ${id}`, username: `user-${id}` })
const roleTarget = (id: string, name = `Role ${id}`): MentionCandidate => ({ kind: 'role', id, name })

describe('mention candidates (27 §5)', () => {
	it('offers active members by display name and username, then every role by name', () => {
		expect(mentionCandidates([member('a'), member('b', { active: false }), member('c', { displayName: 'Chen' })], [role('r1', 'Approvers')])).toEqual([
			{ kind: 'account', id: 'a', name: 'Person a', username: 'user-a' },
			{ kind: 'account', id: 'c', name: 'Chen', username: 'user-c' },
			{ kind: 'role', id: 'r1', name: 'Approvers' },
		])
	})

	it('filters by name or username, ignoring case', () => {
		const candidates = [account('a'), { ...account('b'), name: 'Mei Lin', username: 'mlin' }, roleTarget('r', 'Topic approver')]
		expect(filterMentionCandidates(candidates, '  LIN ').map(item => item.id)).toEqual(['b'])
		expect(filterMentionCandidates(candidates, 'user-a').map(item => item.id)).toEqual(['a'])
		expect(filterMentionCandidates(candidates, 'approver').map(item => item.id)).toEqual(['r'])
		expect(filterMentionCandidates(candidates, '')).toBe(candidates)
	})
})

describe('choosing who to mention (27 §5, D293)', () => {
	it('adds and removes a target, keeping members and roles with the same ID apart', () => {
		const one = toggleMention([], account('x'))
		const two = toggleMention(one, roleTarget('x'))
		expect(two).toEqual([account('x'), roleTarget('x')])
		expect(toggleMention(two, account('x'))).toEqual([roleTarget('x')])
	})

	it('stops at the server limit of distinct targets and still lets one be removed', () => {
		expect(MENTION_TARGET_MAX).toBe(REVIEW_MENTION_MAX)
		let selection: readonly MentionCandidate[] = []
		for (let index = 0; index < MENTION_TARGET_MAX; index++) selection = toggleMention(selection, account(`m${index}`))
		expect(selection).toHaveLength(MENTION_TARGET_MAX)
		expect(mentionSelectionFull(selection)).toBe(true)
		expect(toggleMention(selection, roleTarget('extra'))).toBe(selection)
		const less = toggleMention(selection, account('m0'))
		expect(less).toHaveLength(MENTION_TARGET_MAX - 1)
		expect(mentionSelectionFull(less)).toBe(false)
		expect(toggleMention(less, roleTarget('extra'))).toHaveLength(MENTION_TARGET_MAX)
	})

	it('sends the structured field only when something is chosen, without duplicates', () => {
		expect(mentionsField([])).toEqual({})
		expect('mentions' in mentionsField([])).toBe(false)
		expect(mentionsField([account('a'), roleTarget('r'), account('a')])).toEqual({ mentions: [{ accountId: 'a' }, { roleId: 'r' }] })
	})
})

describe('after the candidates are read again (27 §5: a target that is no longer a member or role rejects the message)', () => {
	it('drops targets that are no longer candidates and says which, keeping the rest with their current names', () => {
		const selection = [account('gone'), roleTarget('r', 'Old name'), account('stays')]
		const { kept, dropped } = pruneMentionSelection(selection, [roleTarget('r', 'New name'), account('stays')])
		expect(kept).toEqual([roleTarget('r', 'New name'), account('stays')])
		expect(dropped).toEqual([account('gone')])
	})

	it('drops a member who is no longer active, since they are no longer a candidate', () => {
		const candidates = mentionCandidates([member('a', { active: false })], [])
		expect(pruneMentionSelection([account('a')], candidates)).toEqual({ kept: [], dropped: [account('a')] })
	})
})
