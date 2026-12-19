import { setResponseStatus, type H3Event } from 'h3'
import { z } from 'zod'

import { projectPayload, routeParam, runProjectRoute } from './projects-http'
import type { BranchMergeService } from './projects/branch-merges'
import { getServerRuntime } from './runtime'

/**
 * 分支模型的 HTTP 介面（P0-14；23 §5.1，22 §1.1、§2、§3）。改變狀態的兩個（分支合併、建立長期分支）只接受 Workbench 的 session
 * 和帶對應權限的個人 token（Agent token 一律拒絕；MCP 不提供這些工具，22 §2）；唯讀的 `GET /branches` 接受這個專案的任何
 * token（包括 Agent token）。流程見 `projects/branch-merges.ts`。
 *
 * - `POST /api/projects/:slug/branch-merges`：`{ source, target, expectedSourceCommit? }` 分支合併（`branch.merge`）。沒有衝突、
 *   沒有外部 commit 時直接推 merge commit，回應 200 `{ kind: 'merged', commit, sourceCommit, recovered }`；有的話開合併變更集，回應
 *   201 `{ kind: 'change_set', changeSet, externalCommits, conflicts }`（之後照變更集的流程核准、merge）。限制沒有通過時 409
 *   `branch_merge.restrictions`，`diagnostics` 列出每一項；同一組有開啟中的合併變更集時 409 `branch_merge.merge_change_set_open`，
 *   帶 `changeSetId`。被拒時記進計數表的分支合併一組（D480，`rejection-counts.ts`）。
 * - `GET /api/projects/:slug/branches`：Workbench 的分支頁要的資料（P0-18，`BranchOverview`）：遠端的分支、哪些是長期分支、結果還不明的
 *   分支合併。只讀；專案的成員（session 或這個專案的 token），不需要 `branch.merge`。
 * - `POST /api/projects/:slug/branches`：`{ name, from: { branch } | { tag } }` 建立長期分支（`branch.create`），回應 201
 *   `{ branch, commit }`。
 */

export type HttpBranchMergeServices = Readonly<{ branchMerges: () => BranchMergeService }>

const defaults: HttpBranchMergeServices = { branchMerges: () => getServerRuntime().branchMerges }

const mergeSchema = z.object({ source: z.string().max(1000), target: z.string().max(1000), expectedSourceCommit: z.string().max(200).optional() }).strict()
const createSchema = z.object({ name: z.string().max(1000), from: z.union([z.object({ branch: z.string().max(1000) }).strict(), z.object({ tag: z.string().max(1000) }).strict()]) }).strict()

export async function mergeBranchesForHttp(event: H3Event, services: HttpBranchMergeServices = defaults) {
	const body = await projectPayload(event, mergeSchema)
	if (!body.ok) return body.response
	let status = 200
	const response = await runProjectRoute(event, async (actor) => {
		const result = await services.branchMerges().merge(routeParam(event, 'slug'), body.data, actor)
		if (result.kind === 'change_set') status = 201
		return result
	}, 200, { countRejections: 'branch_merge' })
	if (status === 201) setResponseStatus(event, 201)
	return response
}

export function branchOverviewForHttp(event: H3Event, services: HttpBranchMergeServices = defaults) {
	return runProjectRoute(event, async actor => services.branchMerges().overview(routeParam(event, 'slug'), actor))
}

export async function createBranchForHttp(event: H3Event, services: HttpBranchMergeServices = defaults) {
	const body = await projectPayload(event, createSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => services.branchMerges().createBranch(routeParam(event, 'slug'), body.data, actor), 201)
}
