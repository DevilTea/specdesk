import { createHash } from 'node:crypto'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import type { DerivedIndex } from '../derived-index/index'
import { nodeDigests, pinDigests, type ImpactPolicy } from '../impact/semantic-diff'
import type { HandoffExpansion } from './expansion'

/**
 * 交接的 `pinned` 和過期判斷（W-03h1、P1-16；18 §2「輸出」、§2.1「digest 和過期判斷」，D281、D357）。
 *
 * - **`resources`**：範圍內每個節點（{@link HandoffExpansion.nodes}）一筆 `{ ref, kind, revision, digest }`；範圍內 Scenario 的例子表
 *   每一列另外一筆（`holder` 是那個 Scenario，D357：一列一個 digest，Scenario 自己的 digest 不含例子列）；動機 Story（交接帶它的摘要）
 *   和 `fixtures` 列出的範例資料也各一筆。digest 是 {@link pinDigests}（Rule 不含 notes、`derivedFrom`、`rank`、`parent`，D321；
 *   Lifecycle 是行為投影的 digest，D323、D339）。只列參照的節點不 pin（Lifecycle 的內容和定義的遞移展開在 W-03h3，D362）。
 * - **`nodes`**：展開後的節點清單（依 ID），讀取時節點清單不同也算過期（18 §2.1）。
 * - **過期**（D281）：只看 digest 和節點清單；`revision` 是那個檔案在 `gitCommit` 的 revision，只當快速提示，不參與判斷（改了 notes、
 *   `rank` 這些不算進 digest 的欄位，revision 會變、交接不過期）。
 * - **`contextId`**（{@link handoffContextId}）：來源、範圍、節點清單和每筆 digest 的雜湊。不含 `gitCommit` 和 revision，所以和交接
 *   無關的 commit 不改變它；兩次讀到同一個 `contextId` 就是沒有過期。
 */

export type HandoffSource = Readonly<{ branch: string }> | Readonly<{ changeSetId: string }>

export type PinnedResource = Readonly<{ ref: string; kind: string; digest: string; revision?: string; holder?: string }>

export type HandoffPinned = Readonly<{
	gitCommit: string
	nodes: readonly string[]
	resources: readonly PinnedResource[]
}>

export type PinOptions = Readonly<{
	gitCommit: string
	/** 檔案（Workspace 裡的路徑）在這個 commit 的 revision；不給就不帶 `revision`。 */
	revisionOf?: (file: string) => string | undefined
}>

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

export function pinHandoff(index: DerivedIndex, policy: ImpactPolicy, expansion: HandoffExpansion, options: PinOptions): HandoffPinned {
	const states = nodeDigests(index, policy)
	const digests = pinDigests(index, policy)
	const resources = new Map<string, PinnedResource>()
	const pin = (id: string, holder?: string) => {
		const state = states.get(id)
		const digest = digests.get(id)
		if (!state || digest === undefined || resources.has(id)) return
		const revision = holder === undefined ? options.revisionOf?.(state.file) : undefined
		resources.set(id, Object.freeze({ ref: id, kind: state.kind, digest, ...(revision === undefined ? {} : { revision }), ...(holder === undefined ? {} : { holder }) }))
	}
	const expanded = new Set(expansion.nodes.map(node => node.id))
	for (const node of expansion.nodes) pin(node.id)
	// 內嵌在範圍內節點裡、有自己的 digest 的單位（例子表的列，D357）。
	for (const [id, state] of states) if (state.holder !== undefined && expanded.has(state.holder) && !state.deleted) pin(id, state.holder)
	for (const story of expansion.stories) pin(story.id)
	for (const fixture of expansion.fixtures) pin(fixture.id)
	return Object.freeze({
		gitCommit: options.gitCommit,
		nodes: Object.freeze([...expanded].sort(compareCodeUnits)),
		resources: Object.freeze([...resources.values()].sort((a, b) => compareCodeUnits(a.ref, b.ref))),
	})
}

export const HANDOFF_CONTEXT_ID_PREFIX = 'hc1-'

/** 交接的識別：來源、範圍、節點清單和每筆 digest 的雜湊（見檔頭）。 */
export function handoffContextId(source: HandoffSource, scopeId: string, pinned: Pick<HandoffPinned, 'nodes' | 'resources'>): string {
	const content = canonicalJsonStringify({ version: 1, source, scope: scopeId, nodes: pinned.nodes, resources: pinned.resources.map(resource => [resource.ref, resource.digest]) })
	return `${HANDOFF_CONTEXT_ID_PREFIX}${createHash('sha256').update(content).digest('hex').slice(0, 32)}`
}

export type PinnedChange = Readonly<{ ref: string; kind: string; holder?: string }>

/** 兩份 `pinned` 的差別（`before` 是之前讀到的，`after` 是現在的）。 */
export type HandoffPinChanges = Readonly<{
	nodes: Readonly<{ added: readonly string[]; removed: readonly string[] }>
	resources: Readonly<{ changed: readonly PinnedChange[]; added: readonly PinnedChange[]; removed: readonly PinnedChange[] }>
}>

export function compareHandoffPins(before: Pick<HandoffPinned, 'nodes' | 'resources'>, after: Pick<HandoffPinned, 'nodes' | 'resources'>): HandoffPinChanges {
	const beforeNodes = new Set(before.nodes)
	const afterNodes = new Set(after.nodes)
	const beforeResources = new Map(before.resources.map(resource => [resource.ref, resource]))
	const afterResources = new Map(after.resources.map(resource => [resource.ref, resource]))
	const change = (resource: PinnedResource): PinnedChange => Object.freeze({ ref: resource.ref, kind: resource.kind, ...(resource.holder === undefined ? {} : { holder: resource.holder }) })
	return Object.freeze({
		nodes: Object.freeze({
			added: Object.freeze(after.nodes.filter(id => !beforeNodes.has(id))),
			removed: Object.freeze(before.nodes.filter(id => !afterNodes.has(id))),
		}),
		resources: Object.freeze({
			changed: Object.freeze(after.resources.filter(resource => beforeResources.has(resource.ref) && beforeResources.get(resource.ref)!.digest !== resource.digest).map(change)),
			added: Object.freeze(after.resources.filter(resource => !beforeResources.has(resource.ref)).map(change)),
			removed: Object.freeze(before.resources.filter(resource => !afterResources.has(resource.ref)).map(change)),
		}),
	})
}

export function hasPinChanges(changes: HandoffPinChanges): boolean {
	return changes.nodes.added.length > 0 || changes.nodes.removed.length > 0 || changes.resources.changed.length > 0 || changes.resources.added.length > 0 || changes.resources.removed.length > 0
}
