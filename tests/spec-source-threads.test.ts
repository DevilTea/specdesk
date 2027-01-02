import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { generateUuidV7 } from '../src/domain/uuid-v7'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createSpecSourceReader, type SpecSourceOptions } from '../src/server/projects/spec-source'
import { git, makeDirectoryOutsideGit } from './support/git'

// 驗收依據：D394（來源包含那次 merge 的留言串才算；git 答不出來時不猜）。規則怎麼用在交接裡，在 platform-projects-handoff.test.ts。
const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

it('marks which merged change sets are in any of the source commits, and refuses instead of guessing when git cannot answer (D394)', async () => {
	const dataDirectory = await makeDirectoryOutsideGit('specdesk-spec-source-')
	cleanup.push(dataDirectory)
	const projectId = generateUuidV7()
	const { clone } = projectDataLayout(dataDirectory, projectId)
	await mkdir(join(clone), { recursive: true })
	git(clone, 'init', '-q', '-b', 'main')
	const commit = (message: string) => {
		git(clone, 'commit', '-q', '--allow-empty', '-m', message)
		return git(clone, 'rev-parse', 'HEAD').trim()
	}
	const root = commit('root')
	const onMain = commit('merged into main')
	git(clone, 'checkout', '-q', '-b', 'dev', root)
	const onDev = commit('merged into dev')

	const merged = new Map([[generateUuidV7(), onMain], [generateUuidV7(), onDev], [generateUuidV7(), '0'.repeat(40)]])
	const threads = [...merged.keys()].map((changeSetId, index) => ({ id: `t${index}`, kind: 'review', anchor: { node: 'n' }, state: 'open', blocking: true, changeSetId }))
	const reader = createSpecSourceReader({
		dataDirectory,
		gitLock: createProjectGitLock(),
		reviews: () => ({ anchoredThreads: async () => threads }),
		changeSets: async () => ({ get: async (_project: string, id: string) => ({ state: 'merged', mergedCommit: merged.get(id) }) }),
	} as unknown as SpecSourceOptions, {
		purpose: 'a test',
		fail: (failure, message) => Object.assign(new Error(message), { failure }),
		invalidAt: '',
		changeSetNotOpen: () => '',
		notLongLived: () => '',
	})
	const inSource = async (...sources: string[]) => (await reader.threadsOf(projectId, ['n'], sources)).map(thread => thread.mergeInSource)

	expect(await inSource(onMain)).toEqual([true, false, false])
	expect(await inSource(onDev)).toEqual([false, true, false])
	expect(await inSource(onMain, onDev)).toEqual([true, true, false])
	await expect(inSource('1'.repeat(40))).rejects.toMatchObject({ failure: 'source_unavailable' })

	// 同一個來源已經答過的不再問 git；沒有答過的來源照樣不猜。
	await rm(clone, { recursive: true })
	expect(await inSource(onMain)).toEqual([true, false, false])
	await expect(inSource(root)).rejects.toMatchObject({ failure: 'source_unavailable' })
})
