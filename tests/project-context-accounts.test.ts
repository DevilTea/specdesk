import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { AccountChange, AccountService } from '../src/platform/accounts/service'
import { openProjectContext } from '../src/server/projects/context'
import { commitAll, initGit, makeDirectoryOutsideGit } from './support/git'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據：P0-05 的審查（專案 context 關閉後不能再被平台帳號的變更喚起，也不能留下訂閱）和 P0-08 的
// unload 屏障（關閉的 context 一律不再讀寫）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** 只記錄訂閱的假帳號服務：測的是 context 有沒有訂閱、有沒有取消。 */
function fakeAccounts() {
	const listeners = new Set<(change: AccountChange) => void>()
	const service = {
		onChange: (listener: (change: AccountChange) => void) => {
			listeners.add(listener)
			return () => { listeners.delete(listener) }
		},
		sessionActive: () => false,
		refreshSessions: async () => {},
		credentialStates: async () => new Map(),
	} as unknown as AccountService
	return { service, listeners }
}

async function project(name: string) {
	const base = await makeDirectoryOutsideGit('specdesk-context-accounts-')
	cleanup.push(base)
	const repo = join(base, name)
	await mkdir(repo, { recursive: true })
	initGit(repo)
	await writeCurrentWorkspace(join(repo, '.specdesk'))
	commitAll(repo, 'init')
	return { record: { id: name, mainWorktree: { root: repo, workspacePath: '.specdesk' } }, dataDirectory: join(base, 'home') }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

describe('a project context and the platform account service (P0-05)', () => {
	it('subscribes once its roster opens, and unsubscribes when the context closes', async () => {
		const { record, dataDirectory } = await project('subscribed')
		const accounts = fakeAccounts()
		const opened = await openProjectContext(record, { dataDirectory, serverInstanceId: 'test', accounts: async () => accounts.service }, [])
		await opened.context.access()
		await settle()
		expect(accounts.listeners.size).toBe(1)
		await opened.close()
		expect(accounts.listeners.size).toBe(0)
		// Opening and closing again leaves no listener behind.
		const again = await openProjectContext(record, { dataDirectory, serverInstanceId: 'test', accounts: async () => accounts.service }, [])
		await again.context.access()
		await settle()
		await again.close()
		expect(accounts.listeners.size).toBe(0)
	})

	it('does not subscribe when the context closed before the account service arrived', async () => {
		const { record, dataDirectory } = await project('late')
		const accounts = fakeAccounts()
		let release!: () => void
		const gate = new Promise<void>((resolve) => { release = resolve })
		const opened = await openProjectContext(record, { dataDirectory, serverInstanceId: 'test', accounts: async () => { await gate; return accounts.service } }, [])
		await opened.context.access()
		await opened.close()
		release()
		await settle()
		expect(accounts.listeners.size).toBe(0)
	})
})
