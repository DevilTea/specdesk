import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import type { BareRepository } from './g0'

/**
 * 本機 bare repo 的 hook（P0-20）：用 git 自己的 receive-pack hook 模擬遠端主機的行為，伺服器的程式碼不需要任何測試用的接縫。
 *
 * - `reject`：pre-receive 印出那段訊息並拒絕（像 GitHub 的分支保護 GH006、GitLab 的保護分支），git 照樣回應
 *   `! [remote rejected] … (pre-receive hook declined)`。
 * - `pause: 'pre-receive'`：第一次 push 到這個分支時停在 pre-receive（ref 還沒更新），直到測試呼叫 `release`；`release('reject')`
 *   讓這次 push 被拒絕，`release('accept')` 讓它照常更新 ref。停住的期間別的 push 照常進行（只停第一次），所以測試可以先推一個
 *   外部 commit，製造真的 non-fast-forward（租約過時的拒絕）。
 * - `pause: 'post-receive'`：第一次 push 到這個分支時，ref 已經更新、停在 post-receive；`git push` 要等 post-receive 結束才返回，
 *   所以這段期間遠端已經有這個 commit，送出 push 的程序還不知道結果。
 *
 * 只看 `refs/heads/<branch>`（預設 `main`），變更集備份的 ref 照常接受。停住的迴圈有上限（約 60 秒後自己拒絕並結束），測試出錯時
 * 也不會留下永遠不結束的 hook。每次 hook 開始和結束都記在狀態目錄裡，`quiesce` 用它和程序清單確認 hook、receive-pack 和送出 push 的
 * git（伺服器被 SIGKILL 之後留下的孤兒程序）都結束了，才可以刪掉暫存目錄。
 */
export type RemoteHookOptions = Readonly<{
	branch?: string
	reject?: string
	pause?: 'pre-receive' | 'post-receive'
}>

export type RemoteHook = Readonly<{
	/** 每次 push 到這個分支的新 commit（依序，包括被拒絕的）。 */
	pushes: () => string[]
	/** 等到第一次 push 停在 hook 裡（有上限）。 */
	paused: (timeoutMs?: number) => Promise<void>
	/** 放行停住的 push：`accept` 照常進行，`reject` 拒絕這次 push（只對 pre-receive 有意義）。 */
	release: (outcome: 'accept' | 'reject') => Promise<void>
	/** 等到這個 hook 的每一次執行和提到這個 repo 的程序都結束（見 {@link quiesceRemote}）。 */
	quiesce: () => Promise<void>
	/** 拿掉 hook（還停著的 push 先以 `reject` 放行）。 */
	remove: () => Promise<void>
}>

const HOOK_LOOP_LIMIT = 1200
const POLL_MS = 50
const execFileAsync = promisify(execFile)

/** 在 bare repo 裝一個 hook。同一個 repo 同時只裝一個（再裝會取代原本的）。 */
export async function installRemoteHook(remote: BareRepository, options: RemoteHookOptions = {}): Promise<RemoteHook> {
	const state = join(dirname(remote.path), `hook-${randomBytes(4).toString('hex')}`)
	await mkdir(state, { recursive: true })
	const ref = `refs/heads/${options.branch ?? 'main'}`
	const pushes = join(state, 'pushes')
	const starts = join(state, 'starts')
	const exits = join(state, 'exits')
	const entered = join(state, 'entered')
	const release = join(state, 'release')
	await writeFile(pushes, '')
	const kind = options.pause ?? 'pre-receive'
	const pause = options.pause
		? [
				`    if mkdir "${join(state, 'paused')}" 2>/dev/null; then`,
				`      touch "${entered}"`,
				'      i=0',
				`      while [ ! -f "${release}" ] && [ $i -lt ${HOOK_LOOP_LIMIT} ]; do sleep 0.05; i=$((i + 1)); done`,
				`      if [ ! -f "${release}" ] || [ "$(cat "${release}")" = reject ]; then echo "specdesk test: push declined while paused" >&2; status=1; fi`,
				'    fi',
			]
		: []
	const script = [
		'#!/bin/sh',
		`echo $$ >> "${starts}"`,
		`trap 'echo $$ >> "${exits}"' EXIT`,
		'status=0',
		'while read old new ref; do',
		`  if [ "$ref" = "${ref}" ]; then`,
		`    echo "$new" >> "${pushes}"`,
		...(options.reject ? [`    printf '%s\\n' ${shellQuote(options.reject)} >&2`, '    status=1'] : []),
		...pause,
		'  fi',
		'done',
		// post-receive 的結束狀態不影響 push 的結果。
		'exit $status',
		'',
	].join('\n')
	const hooks = join(remote.path, 'hooks')
	for (const name of ['pre-receive', 'post-receive']) await rm(join(hooks, name), { force: true })
	const hook = join(hooks, kind)
	await writeFile(hook, script)
	await chmod(hook, 0o755)
	const lines = (path: string) => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(line => line.trim() !== '') : []
	// 先寫到旁邊的檔案再改名：hook 每 50 毫秒看一次這個檔案在不在，直接寫的話它可能在檔案剛建立、內容還沒寫進去時
	// 讀到空的，把 `reject` 當成放行（CI 上出現過一次同樣的症狀：該被拒絕的 push 落地了）。
	const releaseWith = async (outcome: 'accept' | 'reject') => {
		if (existsSync(release)) return
		const staged = `${release}.${randomBytes(4).toString('hex')}`
		await writeFile(staged, outcome)
		await rename(staged, release)
	}
	return {
		pushes: () => lines(pushes),
		async paused(timeoutMs = 30_000) {
			await waitUntil(() => existsSync(entered), timeoutMs, `a push to pause in ${kind}`)
		},
		release: releaseWith,
		quiesce: () => quiesceRemote(remote, { hookStates: [state] }),
		async remove() {
			await releaseWith('reject')
			await rm(hook, { force: true })
			await quiesceRemote(remote, { hookStates: [state] })
		},
	}
}

/** shell 的單引號字串（裡面的單引號寫成 `'\''`），訊息照原樣印出。 */
function shellQuote(text: string): string {
	return `'${text.replaceAll('\'', `'\\''`)}'`
}

/** 輪詢到 `condition` 成立；超過 `timeoutMs` 就丟出錯誤。 */
export async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		if (await condition()) return
		if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}.`)
		await new Promise(resolve => setTimeout(resolve, POLL_MS))
	}
}

/** 命令列裡含有 `marker` 的程序（不含這次查詢自己）。 */
export async function processesMentioning(marker: string): Promise<readonly Readonly<{ pid: number; command: string }>[]> {
	const { stdout } = await execFileAsync('ps', ['-ww', '-A', '-o', 'pid=', '-o', 'args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
	return stdout.split('\n').flatMap((line) => {
		const match = /^\s*(\d+)\s+(.*)$/u.exec(line)
		if (!match || !match[2]!.includes(marker) || Number(match[1]) === process.pid) return []
		if (/^ps\s/u.test(match[2]!)) return []
		return [{ pid: Number(match[1]), command: match[2]! }]
	})
}

/**
 * 等到這個 bare repo 沒有進行中的 push：裝過的 hook 每一次開始都已經結束，也沒有命令列提到這個 repo 的程序（receive-pack、
 * 伺服器被 SIGKILL 之後留下的 `git push`）。超過上限時強制結束剩下的程序再丟出錯誤，暫存目錄照樣可以清掉。
 */
export async function quiesceRemote(remote: BareRepository, options: Readonly<{ hookStates?: readonly string[]; timeoutMs?: number }> = {}): Promise<void> {
	const states = options.hookStates ?? []
	const settled = async () => {
		for (const state of states) {
			const read = (name: string) => existsSync(join(state, name)) ? readFileSync(join(state, name), 'utf8').split('\n').filter(line => line.trim() !== '').length : 0
			if (read('starts') !== read('exits')) return false
		}
		return (await processesMentioning(remote.path)).length === 0
	}
	try {
		await waitUntil(settled, options.timeoutMs ?? 30_000, `the pushes to ${remote.path} to finish`)
	}
	catch (error) {
		for (const { pid } of await processesMentioning(remote.path)) {
			try { process.kill(pid, 'SIGKILL') }
			catch { /* already gone */ }
		}
		throw error
	}
}
