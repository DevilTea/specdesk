import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { KeyedQueue } from '../src/server/projects/keyed-queue'
import { createProjectWriteGate } from '../src/server/projects/write-gate'

// 專案層的佇列和讀寫鎖：等到上限就離開，之後也不執行，後面的照常輪到（寫入閘門和 git 鎖是同一個實作）。

const never = () => new Promise<void>(() => {})
const BUSY = { code: 'persistence.lock_busy' }

beforeEach(() => {
	vi.useFakeTimers()
	vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
})

describe('waiting for a project lock', () => {
	it('gives up after the limit, never runs the abandoned work, and still runs what waits behind it', async () => {
		const queue = new KeyedQueue('the lock of', 1000)
		const ran: string[] = []
		let release!: () => void
		const held = queue.run('a', () => new Promise<void>((resolve) => { release = resolve }))
		const abandoned = queue.run('a', async () => { ran.push('abandoned') })
		const refused = expect(abandoned).rejects.toMatchObject(BUSY)
		await vi.advanceTimersByTimeAsync(900)
		const later = queue.run('a', async () => { ran.push('later') })
		await vi.advanceTimersByTimeAsync(200)
		await refused
		expect(await queue.tryRun('a', async () => {})).toEqual({ skipped: true })
		await queue.run('b', async () => { ran.push('another key') })
		release()
		await Promise.all([held, later])
		expect(ran).toEqual(['another key', 'later'])
		expect(await queue.tryRun('a', async () => 1)).toEqual({ skipped: false, value: 1 })
	})

	it('lets waiting reads in when the exclusive section ahead of them gives up', async () => {
		const gate = createProjectWriteGate({ waitMs: 1000 })
		void gate.shared('p', never)
		let archived = false
		const refused = expect(gate.exclusive('p', async () => { archived = true })).rejects.toMatchObject(BUSY)
		await vi.advanceTimersByTimeAsync(500)
		let read = false
		const reading = gate.shared('p', async () => { read = true })
		await vi.advanceTimersByTimeAsync(400)
		expect(read).toBe(false)
		await vi.advanceTimersByTimeAsync(200)
		await Promise.all([refused, reading])
		expect([archived, read]).toEqual([false, true])
	})
})
