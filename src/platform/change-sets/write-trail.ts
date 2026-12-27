import { firstParentCommits } from '../git/change-sets'
import type { GitSession } from '../git/isolated-git'
import { readCommits } from '../git/merge'
import { parseWriteAuthors, type WriteAuthor } from './trailers'

/** 一次最多往回讀幾個 commit：超過的當成沒有讀到（{@link WriteTrail.complete} 是 false），不讓補齊的時間沒有上限。 */
export const WRITE_TRAIL_MAX_COMMITS = 5000

export type WriteTrail = Readonly<{
	/** commit 裡寫的寫入者和分類，同一個人透過同一種管道的同一個分類只列一次。 */
	authors: readonly WriteAuthor[]
	/** 讀到的 commit，新的在前；`named` 是有沒有寫明寫入者（以前的版本留下的 commit 沒有寫）。 */
	commits: readonly Readonly<{ commit: string; named: boolean }>[]
	/** 超過上限，比較舊的 commit 沒有讀。 */
	truncated: boolean
	/** 每個 commit 都讀到、而且都寫明了寫入者。 */
	complete: boolean
}>

/**
 * 從變更集的 head 沿第一個 parent 往回讀內部 commit 裡的寫入者（D543），到 `known`（資料庫記得的 head、變更集的 base）為止。
 * `head` 只能是服務自己的變更集 ref 指到的 commit：遠端的 ref 有 push 權限的人都能改，不能當成來源。目標分支的 commit 是
 * base 和它的祖先，不會讀到。
 */
export async function readWriteTrail(session: GitSession, clone: string, input: Readonly<{ changeSetId: string; head: string; known: readonly string[]; limit?: number }>): Promise<WriteTrail> {
	const limit = input.limit ?? WRITE_TRAIL_MAX_COMMITS
	const ids = await firstParentCommits(session, clone, input.head, input.known, limit + 1)
	const authors = new Map<string, WriteAuthor>()
	const commits = (await readCommits(session, clone, ids.slice(0, limit))).map(({ commit, message }) => {
		const written = parseWriteAuthors(message, input.changeSetId)
		for (const author of written ?? []) authors.set(`${author.accountId} ${author.via} ${author.category}`, author)
		return { commit, named: written !== undefined }
	})
	const truncated = ids.length > limit
	return { authors: [...authors.values()], commits, truncated, complete: !truncated && commits.every(item => item.named) }
}
