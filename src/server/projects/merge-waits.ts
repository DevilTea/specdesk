import { diagnostics as defaultDiagnostics } from '../../logging/diagnostics'
import { isPersistenceBusyError } from '../../persistence/busy'
import { createUuidV7Generator } from '../../domain/uuid-v7'
import { MergeError } from '../../platform/change-sets/merge'
import { activeMergeWait, ChangeSetError, type ChangeSetStore, type MergeWait } from '../../platform/change-sets/store'
import { projectRefusal, ProjectStateError } from '../../platform/projects/state'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import type { TokenService } from '../../platform/projects/tokens'
import { requireTokenAuthorRight, type ChangeSetService, type ChangeSetView } from './change-sets'
import type { MergeResult, MergeService } from './merge'

/**
 * 「算完後 merge」（D506；23 §5、11 §6）：merge 影響到的主張還沒算完時，由伺服器等，算完就 merge，按的人可以關掉頁面。
 *
 * - **按的時候**先照一般的 merge 做一次：已經算完就直接 merge；別的限制沒過、沒有權限，馬上拒絕，不等。只差主張還沒算完時才記下來開始等。
 * - **等的時候**不佔鎖、佇列和寫入閘門。記在資料庫：伺服器重啟之後接著等（{@link MergeWaits.recoverOnStartup}）。
 * - **算完後**從頭做一次 merge，權限、核准和合併前的限制都照那時的。沒有過就停下來，原因留在變更集上給 Workbench 顯示，不再自己試。
 *   和內容無關、過一下可能就好的失敗（{@link TRANSIENT}）先隔一段時間重試幾次（{@link MERGE_WAIT_RETRY_MS}），還是不行才停：按的人可能已經離開。
 * - **內容或目標換了**就取消，要看過再按一次（owner 決定）；目標分支前進只是同步，照樣等。
 *
 * 只有登入 Workbench 的人能開始：token 可能在等的時候撤銷，自動化用 validate 的 `wait` 等到算完再 merge。取消可以透過 token，包括 Agent
 * token（D547 (8)）：照擁有者判斷是不是按的人或建立者，token 自己至少要有一個分類的撰寫權限或 `changeset.merge`（22 §1.2〔推得：D198〕）。
 */
export type MergeWaits = Readonly<{
	/** `merged` 是已經 merge 了（按的時候就算完）；沒有時是開始等了，或已經有人在等。 */
	start(idOrSlug: string, id: string, seen: Readonly<{ writeSequence: number; targetGeneration: number }>, actor: ProjectActor): Promise<Readonly<{ changeSet: ChangeSetView; merged?: MergeResult }>>
	/** 取消，或收起停下來的原因：按的人、建立者或有 `changeset.merge` 的人，可以透過 token；專案封存時不行，認證失效時可以（D547 (8)）。 */
	cancel(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	/** 伺服器啟動時：重啟之前還在等的接著等。 */
	recoverOnStartup(): Promise<void>
	/** 目前在等的都結束（測試用）。 */
	settled(): Promise<void>
	/** 伺服器關閉：不再接受新的，也不把關閉造成的中斷記成停下來。要在 merge 服務關閉之前呼叫；等的由它叫醒。 */
	close(): void
}>

/** 暫時的失敗：連不上遠端、Git 主機這次沒有收、目標分支一直在動；等不到專案的鎖（`persistence.lock_busy`）也算。 */
const TRANSIENT: ReadonlySet<string> = new Set(['merge.fetch_failed', 'merge.push_failed', 'merge.target_moving'])

/** 暫時的失敗各隔多久再試；用完就停下來（合計約 20 分鐘）。 */
export const MERGE_WAIT_RETRY_MS: readonly number[] = [10_000, 30_000, 60_000, 180_000, 900_000]

export type MergeWaitsOptions = Readonly<{
	projects: () => Promise<ProjectService>
	/** 透過 token 取消時重新計算它的權限；沒有給時 token 都當成不存在。 */
	tokens?: () => Promise<TokenService>
	changeSets: () => Promise<ChangeSetStore>
	changeSetService: () => ChangeSetService
	merges: () => MergeService
	now?: () => number
	/** 測試用：{@link MERGE_WAIT_RETRY_MS}。 */
	retryMs?: readonly number[]
	diagnostics?: Pick<typeof defaultDiagnostics, 'warn'>
}>

export function createMergeWaits(options: MergeWaitsOptions): MergeWaits {
	const log = options.diagnostics ?? defaultDiagnostics
	const now = options.now ?? Date.now
	const newId = createUuidV7Generator()
	/** 正在等的，用這一次的 ID。 */
	const running = new Map<string, Promise<void>>()
	let closing = false
	/** 正在隔一段時間等重試的；關閉時叫醒。 */
	const pauses = new Set<() => void>()
	const pause = (ms: number) => new Promise<void>((resolve) => {
		const end = () => {
			clearTimeout(timer)
			pauses.delete(end)
			resolve()
		}
		const timer = setTimeout(end, ms)
		pauses.add(end)
	})
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')

	/** 登入的人和他在這個專案的權限。 */
	async function member(idOrSlug: string, actor: ProjectActor) {
		const projects = await options.projects()
		const project = await projects.findProject(idOrSlug)
		if (!project || actor.kind !== 'account') throw notFound()
		if (actor.via) throw new MergeError('merge.wait_needs_session', 'Only someone signed in to the Workbench can let the server merge once the checks are done (D506). With a token, wait with validate until the checks are complete, then merge.')
		const membership = await projects.membership(project.id, actor.accountId)
		if (!membership) throw notFound()
		return { projectId: project.id, actor, permissions: membership.permissions }
	}

	/** 取消的人現在的權限（每次重新讀；token 照它自己的，已經失效的當成找不到專案，和變更集服務的其他動作一樣）。 */
	async function canceller(projectId: string, actor: Extract<ProjectActor, { kind: 'account' }>) {
		if (!actor.via) {
			const membership = await (await options.projects()).membership(projectId, actor.accountId)
			if (!membership) throw notFound()
			return { accountId: actor.accountId, via: '', permissions: membership.permissions }
		}
		const checked = actor.via.projectId === projectId ? await (await options.tokens?.())?.recheck(actor.via.tokenId, projectId) : undefined
		if (!checked?.ok) throw notFound()
		return { accountId: checked.identity.account.id, via: `${checked.identity.type}-token:${checked.identity.tokenId}`, permissions: checked.identity.permissions }
	}

	/** HTTP 和 MCP 都檢查：封存時不能取消，認證失效時可以（D547 (8)）。 */
	async function assertCancellable(projectId: string): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, 'changeset.cancel_merge')
		if (refusal) throw new ProjectStateError(refusal)
	}

	/** 每次重試都從頭檢查：等的時候取消了、內容換了，下一次就不 merge。 */
	async function mergeRetrying(projectId: string, id: string, wait: MergeWait): Promise<void> {
		const left = [...options.retryMs ?? MERGE_WAIT_RETRY_MS]
		for (;;) {
			try {
				await options.merges().merge(projectId, id, { kind: 'account', accountId: wait.accountId }, { seen: wait, waitId: wait.id })
				return
			}
			catch (error) {
				const delay = !closing && (error instanceof MergeError && TRANSIENT.has(error.code) || isPersistenceBusyError(error)) ? left.shift() : undefined
				if (delay === undefined) throw error
				await pause(delay)
				if (closing) throw error
			}
		}
	}

	function run(projectId: string, id: string, wait: MergeWait): void {
		if (closing || running.has(wait.id)) return
		const work = (async () => {
			try {
				await mergeRetrying(projectId, id, wait)
			}
			catch (error) {
				// 重啟之後接著等。
				if (closing) return
				const known = error instanceof MergeError || error instanceof ChangeSetError || error instanceof ProjectError
				const code = isPersistenceBusyError(error) ? 'persistence.busy' : known || (error instanceof Error && typeof (error as { code?: unknown }).code === 'string') ? (error as unknown as { code: string }).code : 'merge.failed'
				if (!known) log.warn(`specdesk: merging change set ${id} once its checks were done failed: ${error instanceof Error ? error.message : String(error)}`)
				// 還在等的主張不是停下來的原因：已經有別的限制沒過。
				const diagnostics = error instanceof MergeError ? error.diagnostics.filter(item => item.code !== 'merge.checks_pending').map(item => ({ code: item.code ?? code, message: item.message, path: item.path })) : []
				await (await options.changeSets()).stopMergeWait(projectId, id, wait.id, { code, diagnostics })
			}
		})().catch((error: unknown) => {
			if (!closing) log.warn(`specdesk: could not record why change set ${id} was not merged: ${error instanceof Error ? error.message : String(error)}`)
		}).finally(() => { running.delete(wait.id) })
		running.set(wait.id, work)
	}

	return Object.freeze({
		async start(idOrSlug, id, seen, actor) {
			const who = await member(idOrSlug, actor)
			const store = await options.changeSets()
			const view = () => options.changeSetService().get(who.projectId, id, who.actor)
			// 已經有人在等同一個版本：不另外等一次；它在這個行程裡沒有在跑（之前沒能記下停下來的原因、啟動時沒接上）時接著跑。
			const before = await store.get(who.projectId, id)
			const waiting = before && activeMergeWait(before)
			if (waiting && waiting.writeSequence === seen.writeSequence && waiting.targetGeneration === seen.targetGeneration && who.permissions.includes('changeset.merge')) {
				run(who.projectId, id, waiting)
				return { changeSet: await view() }
			}
			try {
				const merged = await options.merges().merge(who.projectId, id, who.actor, { seen })
				return { changeSet: merged.changeSet, merged }
			}
			catch (error) {
				if (!(error instanceof MergeError) || error.code !== 'merge.checks_pending') throw error
			}
			const wait: MergeWait = {
				id: newId(), accountId: who.actor.accountId, displayName: await store.accountDisplayName(who.actor.accountId) ?? who.actor.accountId,
				writeSequence: seen.writeSequence, targetGeneration: seen.targetGeneration, at: now(),
			}
			const after = await store.startMergeWait(who.projectId, id, wait, who.actor)
			const active = activeMergeWait(after)
			if (!active || after.writeSequence !== seen.writeSequence || after.targetGeneration !== seen.targetGeneration)
				throw new MergeError('merge.changed', 'The content or the target of the change set has changed since the version this merge was asked for, so nothing was merged (D506). Look at the current version and merge again.')
			run(who.projectId, id, active)
			return { changeSet: await view() }
		},
		async cancel(idOrSlug, id, actor) {
			const project = await (await options.projects()).findProject(idOrSlug)
			if (!project || actor.kind !== 'account') throw notFound()
			const projectId = project.id
			await canceller(projectId, actor)
			// 和 merge 用同一把鎖：回應之後不會再 merge；已經在 merge 的等它做完，照結果回應（關閉了就說關閉了）。權限在鎖裡重新讀：等的時候
			// token 可能被撤銷。
			await options.changeSetService().withChangeSetLock(projectId, id, async () => {
				const who = await canceller(projectId, actor)
				await assertCancellable(projectId)
				requireTokenAuthorRight({ identity: who, permissions: who.permissions }, 'Cancelling a merge that waits for the checks', true)
				const store = await options.changeSets()
				const record = await store.get(projectId, id)
				if (!record) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
				if (![record.createdBy.accountId, record.mergeWait?.accountId].includes(who.accountId) && !who.permissions.includes('changeset.merge'))
					throw new ProjectError('auth.scope_denied', 'Only the person who asked for it, the creator of the change set or someone with `changeset.merge` cancels a merge that waits for the checks (D506).', { requiredKeys: ['changeset.merge'] })
				await store.clearMergeWait(projectId, id, actor)
			})
			return options.changeSetService().get(projectId, id, actor)
		},
		async recoverOnStartup() {
			const store = await options.changeSets()
			for (const projectId of await store.projectsWithOpenChangeSets()) {
				for (const record of await store.list(projectId, ['open'])) {
					const wait = activeMergeWait(record)
					if (wait) run(projectId, record.id, wait)
				}
			}
		},
		async settled() { while (running.size > 0) await Promise.all([...running.values()]) },
		close() {
			closing = true
			for (const end of [...pauses]) end()
		},
	} satisfies MergeWaits)
}
