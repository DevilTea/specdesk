import { join } from 'node:path'

import { expect } from 'vitest'

import type { JsonObject } from '../../src/domain/validation'
import type { FileNativePersistence } from '../../src/persistence'
import { clearFocusedCache, validateResources } from '../../src/platform/derived-index/focused'
import { buildDerivedIndex, type DerivedIndex, type ValidationDiagnostic, type WorkspaceIndexConfig } from '../../src/platform/derived-index/index'
import { engineSnapshot } from '../../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../../src/platform/derived-index/validate'
import { applySemanticBatch, type SemanticOperation } from '../../src/platform/semantic/batch'
import { SEMANTIC_COLLECTIONS, semanticCollections } from '../../src/platform/semantic/collections'
import { SEMANTIC_INDEX_CONTRIBUTORS, semanticIndexContributors } from '../../src/platform/semantic/index-contributors'
import { readSemanticNodeById } from '../../src/platform/semantic/reads'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../../src/product/workspace-index'
import { keyViewOf } from './lifecycle-elements'
import { expressionWorkspace, refusalOf, revisionOf, validate, write } from './expressions'
import { makeStorageProject } from './storage-project'

// 狀態模型（17 章、D553–D563）的測試共用的小工具：短的寫法和一個暫時的 Workspace。

export type Json = Readonly<Record<string, unknown>>

export const TEXT = { type: 'text' }
export const field = (key: string, type: unknown): Json => ({ key, type })
const create = (kind: string, alias: string, data: Json): SemanticOperation => ({ op: 'create', kind, alias, data } as unknown as SemanticOperation)
export const noun = (key: string, type: unknown, extra: Json = {}): SemanticOperation => create('noun', `tmp:${key}`, { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(type === undefined ? {} : { type }), ...extra })
export const outcome = (key: string, extra: Json = {}): Json => ({ key, code: key.toUpperCase(), title: key, kind: 'success', ...extra })
export const failure = (key: string, extra: Json = {}): Json => outcome(key, { kind: 'failure', ...extra })
export const operation = (key: string, outcomes: readonly unknown[], params: readonly unknown[] = []): SemanticOperation => create('operation', `tmp:${key}`, { key, title: key, ...(params.length === 0 ? {} : { params }), outcomes })
export const FEATURE = create('feature', 'tmp:f', { title: 'F', summary: 'S' })
export const rule = (alias: string, data: Json): SemanticOperation => create('rule', alias, { parent: 'tmp:f', statement: `${alias}。`, ...data })
/** 一份 Lifecycle；`model` 是 `bedrock/lifecycle` 的寫法。 */
export const lifecycle = (key: string, model: Json, extra: Json = {}): SemanticOperation => create('lifecycle', `tmp:${key}`, { ...keyViewOf({ subject: { title: key, summary: `${key} 的狀態` }, model } as never), ...extra })
/** 只有兩個狀態的 Lifecycle。 */
export const lamp = (key = 'lamp', extra: Json = {}): SemanticOperation => create('lifecycle', `tmp:${key}`, { ...keyViewOf({ subject: { title: key, summary: `${key} 的狀態` }, model: { kind: 'fsm', id: key, initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never), ...extra })

/** 兩個 `lamp` 合成的 Lifecycle；`flipLeft` 只動左邊，`flipBoth` 兩邊都動。 */
export const pair = (key: string, extra: Json = {}): SemanticOperation => create('lifecycle', `tmp:${key}`, { ...keyViewOf({ subject: { title: key, summary: `${key} 的狀態` }, model: {
	kind: 'composition', id: key, defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } },
	members: { left: 'toggle', right: 'toggle' }, events: { flipLeft: [{ member: 'left', event: 'flip' }], flipBoth: [{ member: 'left', event: 'flip' }, { member: 'right', event: 'flip' }] },
} } as never), ...extra })

export const lit = (type: string, value: unknown): Json => ({ literal: { type, value } })
export const int = (value: number): Json => lit('integer', String(value))
export const yes = (node: unknown): Json => ({ op: 'eq', args: [node, lit('boolean', true)] })
export const cmp = (op: string, left: unknown, right: unknown): Json => ({ op, args: [left, right] })
export const effect = (alias: string, operationId: string, key: string, set: Json, expression: Json = {}): SemanticOperation => rule(alias, { anchors: [{ operationId, kind: 'effect', outcome: key }], expression: { ...expression, effects: [{ outcome: key, set }] } })
export const predicated = (kind: string, alias: string, operationId: string, key: string, predicate: unknown): SemanticOperation => rule(alias, { anchors: [{ operationId, kind, outcome: key, predicate: alias.slice(4) }], expression: { predicates: { [alias.slice(4)]: { predicate } } } })

export type StateSpace = Readonly<{ engine: FileNativePersistence; root: string; ids: Readonly<Record<string, string>>; claims?: true }>

/** 主張開放之後的索引設定：語意節點的 contributor 換成開放主張的那一份，其他和產品相同（17 §9.1；產品沒有地方打開）。 */
export const CLAIMS_WORKSPACE_INDEX: WorkspaceIndexConfig = Object.freeze({ ...PRODUCT_WORKSPACE_INDEX, contributors: Object.freeze([...semanticIndexContributors({ claims: true }), ...PRODUCT_WORKSPACE_INDEX.contributors.filter(item => !SEMANTIC_INDEX_CONTRIBUTORS.includes(item))]) })

/** 開放主張的 Workspace：儲存引擎、批次寫入和索引都開（只有測試這樣用）。 */
export async function claimsWorkspace(cleanup: string[], operations: readonly SemanticOperation[]): Promise<StateSpace> {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: [...semanticCollections({ claims: true }), ...PRODUCT_RESOURCE_COLLECTIONS.filter(item => !SEMANTIC_COLLECTIONS.includes(item))] })
	return { engine, root: join(project.repo, '.specdesk'), ids: (await applySemanticBatch(engine, { operations, expectedRevisions: {} }, { claims: true })).aliases, claims: true }
}

export async function stateWorkspace(cleanup: string[], operations: readonly SemanticOperation[]): Promise<StateSpace> {
	const { engine, root } = await expressionWorkspace(cleanup)
	return { engine, root, ids: (await write(engine, operations)).aliases }
}

/** 寫入被拒絕的診斷。 */
export async function refusedState(cleanup: string[], operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	return refusalOf(write(engine, operations))
}

/** 這個 Workspace 現在的衍生索引（開放主張的用開放的設定）。 */
export const stateIndex = ({ engine, claims }: StateSpace): Promise<DerivedIndex> => engine.withReadLock(async () => buildDerivedIndex(engineSnapshot(engine), claims ? CLAIMS_WORKSPACE_INDEX : PRODUCT_WORKSPACE_INDEX))

/** 走狀態才有的診斷（17 §9.2 標 4a (3) 的，`state-claim-findings.ts`）。 */
export const STATE_CLAIM_CODES: ReadonlySet<string> = new Set(['claim.counterexample', 'claim.out_of_range_reached', 'claim.check_incomplete', 'claim.vacuous', 'operation.creates_and_changes', 'operation.subject_unclear', 'operation.exists_unhandled', 'noun.initial_missing', 'noun.per_missing'])

/**
 * 整個 Workspace 的診斷，不含走狀態才有的（只看幾個資源的驗證不走狀態，`state-claim-findings.test.ts` 另外測），順便確認每個檔案各自驗證（寫入時的回應）的答案一樣。`whole` 不比各自驗證：只有一個操作觸發事件、那個結果又沒有 Rule 給出時，Lifecycle 的
 * `lifecycle.state_unreachable_under_guards` 本來就只有整個驗證時才報（和狀態模型無關，加上這些欄位之前也是）。
 */
export async function findings(space: StateSpace, options?: Readonly<{ whole: true }>): Promise<readonly ValidationDiagnostic[]> {
	const { engine, claims } = space
	const config = claims ? CLAIMS_WORKSPACE_INDEX : PRODUCT_WORKSPACE_INDEX
	const index = await stateIndex(space)
	const full = (claims ? await validateDerivedIndex(index) : await validate(engine)).filter(item => !STATE_CLAIM_CODES.has(item.code))
	if (options?.whole) return full
	for (const file of new Set(index.resources.map(item => item.file))) {
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), config, [file])), file).toEqual(full.filter(item => item.file === file))
	}
	return full
}

/** `[等級, 代碼, 位置]`，只留 `codes` 開頭的。 */
export const listed = (found: readonly ValidationDiagnostic[], ...codes: readonly string[]) => found.filter(item => codes.some(code => item.code.startsWith(code))).map(item => [item.level, item.code, item.path])

/** MCP 讀回的 `data`。 */
export async function read({ engine }: StateSpace, id: string): Promise<JsonObject> {
	return (await engine.withReadLock(() => readSemanticNodeById(engine, id))).view!.node.data
}

/** 改寫一個資源（MCP 的寫法）。 */
export async function update({ engine, claims }: StateSpace, kind: string, id: string, data: Json): Promise<void> {
	await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: data as JsonObject }], expectedRevisions: { [id]: await revisionOf(engine, kind, id) } }, claims ? { claims } : {})
}
