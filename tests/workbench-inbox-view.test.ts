import { describe, expect, it } from 'vitest'
import { inboxLink, inboxReason, unreadBadge } from '../app/utils/inbox-view'

describe('the Workbench inbox (P1-27; 27 §5, D150)', () => {
	it('says why a notification arrived', () => {
		expect(inboxReason({ direct: true, roleIds: [] })).toBe('direct')
		expect(inboxReason({ direct: false, roleIds: ['r1'] })).toBe('role')
		expect(inboxReason({ direct: true, roleIds: ['r1', 'r2'] })).toBe('both')
	})

	it('links a notification to the change set page of its thread, and nowhere when there is no screen for it', () => {
		expect(inboxLink('shop & co', { thread: { changeSetId: 'cs/1' } as never })).toBe('/projects/shop%20%26%20co/change-sets/cs%2F1')
		// 在長期分支的內容上開的留言串還沒有畫面；讀不到的訊息沒有留言串。
		expect(inboxLink('shop', { thread: { changeSetId: null } as never })).toBeUndefined()
		expect(inboxLink('shop', { thread: null })).toBeUndefined()
	})

	it('writes the unread count for the tab: nothing at zero, capped at 99+', () => {
		expect(unreadBadge(undefined)).toBeUndefined()
		expect(unreadBadge(0)).toBeUndefined()
		expect(unreadBadge(1)).toBe('1')
		expect(unreadBadge(99)).toBe('99')
		expect(unreadBadge(100)).toBe('99+')
	})
})
